const fs = require('fs');
const path = require('path');
const axios = require('axios');

const GROQ_BASE_URL = process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1';
const GROQ_API_KEY = process.env.GROQ_API_KEY || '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';
const GROQ_TEXT_MODEL = process.env.GROQ_TEXT_MODEL || 'openai/gpt-oss-120b';
const GROQ_VISION_MODEL = process.env.GROQ_VISION_MODEL || 'qwen/qwen3.8-27b';
// Separate per-model rate-limit bucket, used when the main model is throttled.
const GROQ_FALLBACK_MODEL = process.env.GROQ_FALLBACK_MODEL || 'openai/gpt-oss-20b';
const MEMORY_FILE = path.join(__dirname, '..', 'assistant_memory.json');
const MAX_HISTORY = 12;
const MAX_HISTORY_MESSAGE_CHARS = 700;
const MAX_HISTORY_CHARS = 3000;
const MAX_COMMAND_CATALOG_CHARS = 2500;
const MAX_TOOL_ROUNDS = Math.max(1, Number(process.env.GROQ_ASSISTANT_MAX_TOOL_ROUNDS || 4));

function loadMemory() {
    try {
        if (!fs.existsSync(MEMORY_FILE)) return {};
        const data = JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
        return data && typeof data === 'object' ? data : {};
    } catch (error) {
        console.error('[GROQ_ASSISTANT] Memory load failed:', error.message);
        return {};
    }
}

let memory = loadMemory();

function saveMemory() {
    try {
        fs.writeFileSync(MEMORY_FILE, JSON.stringify(memory, null, 2));
    } catch (error) {
        console.error('[GROQ_ASSISTANT] Memory save failed:', error.message);
    }
}

function getHistory(chatId) {
    const history = Array.isArray(memory[chatId]) ? memory[chatId].slice(-MAX_HISTORY) : [];
    const bounded = [];
    let totalChars = 0;

    for (let index = history.length - 1; index >= 0; index -= 1) {
        const message = history[index];
        if (!message || !message.role) continue;
        const content = String(message.content || '').slice(-MAX_HISTORY_MESSAGE_CHARS);
        if (!content || totalChars + content.length > MAX_HISTORY_CHARS) break;
        bounded.unshift({ role: message.role, content });
        totalChars += content.length;
    }

    return bounded;
}

function addHistory(chatId, message) {
    if (!chatId || !message || !message.role) return;
    if (!Array.isArray(memory[chatId])) memory[chatId] = [];
    memory[chatId].push(message);
    memory[chatId] = memory[chatId].slice(-MAX_HISTORY);
    saveMemory();
}

function getConversationState(chatId) {
    return memory.__assistant_state?.[chatId] || null;
}

function setConversationState(chatId, state) {
    if (!chatId) return;
    if (!memory.__assistant_state || typeof memory.__assistant_state !== 'object') memory.__assistant_state = {};
    memory.__assistant_state[chatId] = state;
    saveMemory();
}

function commandCatalog(commands = []) {
    return commands
        .filter((command) => command && command.pattern && !command.dontAddCommandList)
        .map((command) => ({
            name: String(command.pattern),
            aliases: Array.isArray(command.alias) ? command.alias : [],
            description: command.desc || 'Existing PRINCE-MDX command',
            category: command.category || 'misc',
            usage: command.use || `${command.pattern} <arguments>`
        }));
}

function compactCommandCatalog(commands) {
    const compact = [];
    let size = 2;
    for (const command of commands) {
        const entry = {
            name: command.name,
            aliases: command.aliases.slice(0, 6)
        };
        const entrySize = JSON.stringify(entry).length + 1;
        if (size + entrySize > MAX_COMMAND_CATALOG_CHARS) break;
        compact.push(entry);
        size += entrySize;
    }
    return compact;
}

// Natural-language words users say vs. the command names the bot registered.
const COMMAND_SYNONYMS = {
    remove: ['kick'], ban: ['kick', 'block'], eject: ['kick'],
    song: ['play', 'ytmp3'], music: ['play'], audio: ['play', 'ytmp3'],
    members: ['participants'], member: ['participants'], everyone: ['tagall', 'participants'],
    mention: ['tagall', 'hidetag'], tag: ['tagall'],
    picture: ['image', 'photo'], enhance: ['hd', 'upscale', 'hdvideo'], upscale: ['hd', 'hdvideo'], video: ['hdvideo'],
    sticker: ['sticker'], download: ['dl'], save: ['download'],
    weather: ['weather'], news: ['news'], joke: ['jokes'],
    translate: ['translate'], lyrics: ['lyrics'],
    admin: ['promote'], demote: ['demote'], invite: ['invite', 'join'],
    delete: ['delete'], clear: ['clear'], settings: ['setting', 'group'],
    menu: ['menu'], alive: ['alive'], ping: ['ping'],
    movie: ['movie'], film: ['movie'], series: ['movie'],
    groupinfo: ['ginfo'], info: ['ginfo', 'info'],
    link: ['antilink'], links: ['antilink'], badword: ['antibad'],
    welcome: ['welcome'], goodbye: ['goodbye']
};

function expandSearchTerms(query) {
    const terms = String(query || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const expanded = new Set(terms);
    for (const term of terms) {
        for (const synonym of COMMAND_SYNONYMS[term] || []) expanded.add(synonym);
    }
    return [...expanded];
}

// Commands that change group membership, block people, or alter the bot
// itself must be confirmed by the requesting user before they run.
const CONFIRMATION_COMMANDS = new Set([
    'kick', 'kickall', 'block', 'leave', 'restart', 'resetdb', 'resetdbconfirm',
    'resetmvdb', 'delallnotes', 'delallautoreply', 'clearallwarnings',
    'setenv', 'sudo', 'set_sudo', 'update', 'rename', 'setname', 'setabout'
]);

function requiresConfirmation(commandName) {
    return CONFIRMATION_COMMANDS.has(String(commandName || '').toLowerCase());
}

// The assistant is developers-only and opt-in everywhere. In a group it
// only works when that group has been explicitly enabled (.assistant on or
// the .group settings menu), which stores the group JID in
// ASSISTANT_GROUPS. Private chats are OFF by default too: a developer must
// say "<bot name> on" (or .assistant on) in that chat, which stores the
// chat JID in ASSISTANT_PRIVATE_CHATS, before the assistant answers there.
function isAssistantEnabledForChat({ isGroup, chatId, enabledGroups, enabledPrivateChats, isDev, senderNumber, onlyMeGroups, disabledChats } = {}) {
    if (!isDev) return false;
    // Per-chat off switch ("<bot name> off"): works in private chat and
    // groups, persisted in ASSISTANT_DISABLED_CHATS.
    if (Array.isArray(disabledChats) && disabledChats.includes(chatId)) return false;
    if (!isGroup) return Array.isArray(enabledPrivateChats) && enabledPrivateChats.includes(chatId);
    if (!(Array.isArray(enabledGroups) && enabledGroups.includes(chatId))) return false;
    // Per-group "only reply to me" restriction: when set, only that one
    // developer number gets responses in this group, not other developers.
    const restrictedTo = onlyMeGroups && typeof onlyMeGroups === 'object' ? onlyMeGroups[chatId] : null;
    if (restrictedTo) {
        return String(senderNumber || '').replace(/\D/g, '') === String(restrictedTo).replace(/\D/g, '');
    }
    return true;
}

// Quiet success: when every requested action ran, the bot reacts with a
// done emoji instead of sending another message. Text is only sent for
// chat answers, questions, confirmations, and failures.
function decideAssistantReply(toolResults = []) {
    if (!Array.isArray(toolResults) || toolResults.length === 0) return 'message';
    return toolResults.every((result) => result?.ok) ? 'react' : 'message';
}

function findCommandMatches(commands, query, limit = 12) {
    const terms = expandSearchTerms(query);
    if (!terms.length) return [];
    const phrase = String(query || '').toLowerCase().trim();
    return commands
        .map((command) => {
            const name = String(command.name || '').toLowerCase();
            const aliases = (command.aliases || []).map((alias) => String(alias).toLowerCase());
            const haystack = [name, ...aliases, command.description, command.category, command.usage]
                .join(' ').toLowerCase();
            let score = 0;
            if (phrase && (phrase === name || aliases.includes(phrase))) score += 20;
            for (const term of terms) {
                if (term === name) score += 10;
                else if (aliases.includes(term)) score += 8;
                else if (name.includes(term)) score += 4;
                else if (aliases.some((alias) => alias.includes(term))) score += 3;
                else if (haystack.includes(term)) score += 1;
            }
            return { command, score };
        })
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map(({ command }) => ({
            name: command.name,
            aliases: command.aliases.slice(0, 6),
            description: String(command.description || '').slice(0, 160),
            category: command.category,
            usage: String(command.usage || '').slice(0, 180)
        }));
}

// Kept compact on purpose: the free Groq tier allows only 8,000 tokens
// per minute, so every request must stay small. The long developer ]
// guide below is only included when the message is about ] code.
const BOT_KNOWLEDGE = [
    'PRINCE-MDX (Prince Tech): WhatsApp multi-device bot (Baileys). Prefix commands are registered by plugins; run those, never invented ones. Families: main (menu, alive, ping, pair, owner), download (play audio, video, tiktok, facebook, instagram, apk), convert (sticker, hd, removebg, qrcode), ai (ai, imagine, photoedit, translate, tts), group (kick, promote, tagall, participants, ginfo, welcome), owner (setting, sudo, warnings, vv), games, fun, logo, anime, sports, search, notes, movies.',
    'Permissions: developer > owner/sudo > group admin > member. You are developers-only and opt-in per chat: private chats are off by default until a developer says "<bot name> on" or .assistant on there; in a group only when enabled there (.assistant on / .group menu). "<bot name> off" disables you in that chat and only reacts ✅, no message. Handlers enforce their own permissions.',
    'Group protections (per group): anti-link, anti-bad-word, anti-bot, status-mention block, welcome, goodbye, AI assistant. Anti systems delete the message, then warn (kick at 3), kick, or delete only, per config. Use context group settings; do not guess.',
    'Only-me: "do not reply to anyone else except me" -> run assistant with "onlyme"; undo with "everyone". Per group, persists.',
    'Protection requests: "do not allow links in this group" -> run antilink with "on" (same pattern: antibad, antibot, statusmention, welcome, goodbye; arguments on/off/status, never bare, never open the menu). Anti-link deletes link messages from non-admins; bot must be group admin.',
    'Behaviour: welcome/goodbye, anti-delete, status auto-read/react, anti-call, notes/auto-replies/warnings per bot. Downloads deliver directly: song = audio, video = video at default quality. Never send a quality/format menu or ask unless asked to choose. Number menus: user replies like 1.1; prefer direct results.',
    'Help: .menu list all commands (.allmenu alias), .menu2 categorized menu, .group group settings, .assistant on/off/status/onlyme, .setting bot settings, .setname/.setlogo bot name and logo, .setownername/.setownernumber/.settimezone owner details, .prefix <symbol> changes prefix and .prefix none enables no-prefix mode (bare commands like "play faded"; dot commands do not trigger, bare prefix . changes back), .pair pairing, .repo/.owner info. Troubleshooting: prefix, work type, bot admin, session connected. Never ask for or reveal session IDs, keys, tokens, credentials.',
    'Style: brief, no spam. Success reacts with a done emoji instead of a confirmation message. Text only for answers, clarification, confirmation, or failure.'
].join('\n');

const EVAL_KNOWLEDGE = [
    'Developer ] code: a developer runs JavaScript by starting a message with ] + code, e.g. ]config.PREFIX. Evaluated in the message handler, promises awaited, result/error replied. Know it completely and teach it: if the developer asks how, forgets a variable, or pastes an error, give exact ready-to-copy ] code, explain briefly, point out what they missed. You never run ] code yourself.',
    '] variables: conn (socket), mek, m (react/reply/quoted/download), from, sender, senderNumber, pushname, body, prefix, command, args, q, quoted, quotedText, isGroup, isPrivate, isAdmins, isBotAdmins, isDev, isOwners, isOwner, isMe, groupMetadata, participants, groupAdmins, reply(text), config, dbData, commands, ymd_db, warning_db, fs, path, os, axios, util, process, require.',
    '] examples: ]config.PREFIX ; ]config.ASSISTANT_GROUPS ; ]commands.length ; ]from ; ]participants.length ; ]groupMetadata.subject ; ]groupAdmins ; ]conn.user ; ]process.uptime() ; ]fs.readdirSync("./plugins") ; ]await ymd_db.get(dbData.tableName, "PREFIX") ; ]reply("hello") ; ]m.react("✅") ; ]conn.sendMessage(from, { text: "hello" }) ; ]conn.groupInviteCode(from) ; ]conn.groupParticipantsUpdate(from, ["237600000000@s.whatsapp.net"], "add"|"remove"|"promote"|"demote") ; ]conn.groupUpdateSubject(from, "New name") ; ]conn.groupSettingUpdate(from, "announcement"|"not_announcement"|"locked"|"unlocked") ; ]conn.profilePictureUrl(from, "image") ; ]conn.updateProfileStatus("busy"). ° = .toString() shortcut, e.g. ](123)° replies "123".',
    '] pitfalls: quote strings; full JIDs (number@s.whatsapp.net, id@g.us); await works (]await conn.groupMetadata(from)); multi-statement needs async wrapper: ](async () => { const meta = await conn.groupMetadata(from); return meta.subject; })(); undefined = nothing returned or wrong variable name. Safety: never print whole config/dbData in a group (secrets) — specific keys, private chat. Warn before destructive code (fs.rmSync, process.exit, exec, session deletion, bulk removal).'
].join('\n');

function wantsEvalKnowledge(userText) {
    return /\]|\beval\b|\bcode\b|teach|undefined|conn\.|config\.|groupParticipantsUpdate/i.test(String(userText || ''));
}

function assistantSystemPrompt({ botName, commands, context, userText }) {
    const identity = context?.isDev
        ? 'The current user is a verified developer.'
        : context?.isOwners
            ? 'The current user is a verified owner or privileged user.'
            : context?.isAdmins
                ? 'The current user is a group administrator.'
                : 'The current user is a normal user.';

    return [
        `You are ${botName || 'PRINCE-MDX'}, the assistant inside a WhatsApp bot.`,
        BOT_KNOWLEDGE,
        wantsEvalKnowledge(userText) ? EVAL_KNOWLEDGE : '',
        'Speak naturally and remember recent conversation in this chat.',
        'You know PRINCE-MDX through the registered command catalog below.',
        'When the user asks to perform an existing bot action, use run_existing_command instead of inventing code or pretending it succeeded.',
        'If the command catalog is not enough to identify an action, call search_existing_commands before running anything.',
        'When the user explicitly asks to delete the quoted message, use delete_quoted_message.',
        'Never claim a command worked until the tool result says it ran.',
        'Never execute shell commands, JavaScript, database queries, or arbitrary code.',
        context?.isGroup ? 'To list every group member, use participants or one of its member-list aliases; ginfo only reports group metadata and counts.' : '',
        context?.quotedSummary?.toLowerCase().includes('image') ? 'For a quoted image enhancement or upscale request, run hd with empty args for 2x, or only scale 2 or 4 (hd 2 = 2x, hd 4 = 4x). The quoted image is already supplied to the command; do not use photoedit unless the user asks for a generative edit.' : '',
        context?.quotedSummary?.toLowerCase().includes('video') ? 'For a quoted video enhancement or upscale request, run hdvideo with empty args for 2x, or only scale 2 or 4 (hdvideo 2 = 2x, hdvideo 4 = 4x). The quoted video is already supplied to the command; do not use hd (image only) for a video.' : '',
        context?.isDev ? 'Developer-only discovery: listcmds and getcmd are registered developer commands. The legacy ] prefix is a separate direct developer path and is not an assistant tool; never execute code supplied in natural language.' : '',
        'You can chain several commands in one request when the user asks for multiple actions; run them in a sensible order and report each result.',
        'Tool results include any replies the command already sent to the chat. Do not repeat those replies verbatim; briefly confirm, summarize, or explain a failure.',
        'If a tool result says confirmation is required, ask the user to reply yes to confirm or no to cancel, and do not run anything else for that action.',
        'If a command sends an interactive number menu, tell the user the choices unless their request already clearly selects one.',
        context?.isGroup ? `Assistant enabled in this group: ${Boolean(context.assistantEnabledInGroup)}. Group settings: ${JSON.stringify(context.groupSettings || {})}.` : 'Private chat: the assistant is off by default here and only answers because a developer enabled it in this chat ("<bot name> on").',
        context?.links?.length ? `Links in the user message: ${context.links.join(', ')}` : '',
        'Respect the user permission context. Existing command handlers and the application remain the authority.',
        identity,
        `Current chat: ${context?.isGroup ? 'group' : 'private chat'}.`,
        context?.isGroup ? `Group: ${context.groupName || 'unnamed'}; members: ${context.groupMemberCount ?? 'unknown'}; bot admin: ${Boolean(context.isBotAdmins)}; user admin: ${Boolean(context.isAdmins)}.` : '',
        context?.isGroup ? 'For group actions, use the existing group command. Removing a quoted or mentioned participant uses kick; removing by phone number can use kick with the number. Group handlers enforce admin permissions.' : '',
        context?.quotedSummary ? `Quoted message context: ${context.quotedSummary}` : '',
        'Relevant registered commands (search for more if needed):',
        JSON.stringify((commands || []).slice(0, 18).map((command) => ({ name: command.name, aliases: (command.aliases || []).slice(0, 4), desc: String(command.description || '').slice(0, 90) })))
    ].filter(Boolean).join('\n');
}

function buildTool({ canDeleteQuoted = false, canSearchCommands = false } = {}) {
    const tools = [{
        type: 'function',
        function: {
            name: 'run_existing_command',
            description: 'Run one command already registered by PRINCE-MDX. Do not invent command names.',
            parameters: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    name: { type: 'string', description: 'The registered command pattern or alias, without the prefix.' },
                    args: { type: 'string', description: 'The arguments exactly as the user intends them.' }
                },
                required: ['name']
            }
        }
    }];

    if (canSearchCommands) {
        tools.push({
            type: 'function',
            function: {
                name: 'search_existing_commands',
                description: 'Search all registered PRINCE-MDX commands by what the user wants to do. Use this before running an unclear action.',
                parameters: {
                    type: 'object',
                    additionalProperties: false,
                    properties: { query: { type: 'string', description: 'Plain-language action or feature to search for.' } },
                    required: ['query']
                }
            }
        });
    }

    if (canDeleteQuoted) {
        tools.push({
            type: 'function',
            function: {
                name: 'delete_quoted_message',
                description: 'Delete the single message the user quoted. Use only when the user explicitly asks to delete that quoted message.',
                parameters: { type: 'object', additionalProperties: false, properties: {} }
            }
        });
    }
    return tools;
}

function parseRetryDelayMs(detail) {
    const match = String(detail || '').match(/try again in ([0-9.]+)\s*(ms|s)/i);
    if (!match) return 3000;
    const value = Number(match[1]);
    const ms = match[2].toLowerCase() === 'ms' ? value : value * 1000;
    return Math.min(Math.max(ms + 500, 1000), 20000);
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Serialize Groq calls so parallel chats do not burst through the
// tokens-per-minute limit together.
let groqQueue = Promise.resolve();
function queuedGroqChat(messages, tools, model) {
    const run = () => groqChat(messages, tools, model);
    const result = groqQueue.then(run, run);
    groqQueue = result.catch(() => {});
    return result;
}

async function groqChat(messages, tools, model) {
    const modelsToTry = [model];
    if (model !== GROQ_VISION_MODEL && GROQ_FALLBACK_MODEL && GROQ_FALLBACK_MODEL !== model) {
        modelsToTry.push(GROQ_FALLBACK_MODEL);
    }
    let lastError;
    for (const currentModel of modelsToTry) {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const response = await axios.post(`${GROQ_BASE_URL}/chat/completions`, {
                model: currentModel,
                messages,
                tools,
                tool_choice: 'auto',
                temperature: 0.2,
                max_completion_tokens: currentModel === GROQ_VISION_MODEL ? 500 : 600
            }, {
                timeout: 90000,
                headers: {
                    Authorization: `Bearer ${GROQ_API_KEY}`,
                    'Content-Type': 'application/json'
                },
                validateStatus: () => true
            });

            if (response.status >= 200 && response.status < 300) {
                const message = response.data?.choices?.[0]?.message;
                if (!message) throw new Error('Groq returned no assistant message.');
                return message;
            }

            const detail = response.data?.error?.message || response.data?.message || `HTTP ${response.status}`;
            lastError = new Error(`Groq request failed: ${detail}`);
            const isRateLimit = response.status === 429 || /rate limit/i.test(detail);
            if (!isRateLimit) throw lastError;
            // Wait the time Groq asked for, then retry; after that the
            // fallback model (separate limit bucket) gets its turn.
            if (attempt === 0) await sleepMs(parseRetryDelayMs(detail));
        }
    }
    throw lastError || new Error('Groq request failed.');
}

async function runAssistant({ chatId, text, botName, commands, context, image, invokeCommand, searchCommands, deleteQuoted }) {
    if (!chatId || !text?.trim()) return { handled: false };
    if (!GROQ_API_KEY) return { handled: false, configured: false, error: 'GROQ_API_KEY is not configured.' };

    const catalog = commandCatalog(commands);
    const userContent = image?.dataUrl
        ? [{ type: 'text', text: text.trim() }, { type: 'image_url', image_url: { url: image.dataUrl } }]
        : text.trim();
    const model = image?.dataUrl ? GROQ_VISION_MODEL : GROQ_TEXT_MODEL;
    const messages = [
        { role: 'system', content: assistantSystemPrompt({
            botName,
            commands: findCommandMatches(catalog, text, 18),
            context,
            userText: text
        }) },
        ...getHistory(chatId),
        { role: 'user', content: userContent }
    ];

    const toolResults = [];
    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
        const assistantMessage = await queuedGroqChat(messages, buildTool({
            canDeleteQuoted: typeof deleteQuoted === 'function',
            canSearchCommands: typeof searchCommands === 'function'
        }), model);
        messages.push(assistantMessage);

        if (!Array.isArray(assistantMessage.tool_calls) || assistantMessage.tool_calls.length === 0) {
            const answer = String(assistantMessage.content || '').trim();
            if (answer) {
                addHistory(chatId, { role: 'user', content: text.trim() + (image?.dataUrl ? ' [image attached]' : '') });
                addHistory(chatId, { role: 'assistant', content: answer });
            }
            return { handled: true, text: answer || 'I could not produce a response.', toolResults };
        }

        for (const toolCall of assistantMessage.tool_calls) {
            const toolName = toolCall?.function?.name;
            if (toolName === 'search_existing_commands') {
                let args;
                try { args = JSON.parse(toolCall.function.arguments || '{}'); } catch { args = {}; }
                const matches = typeof searchCommands === 'function'
                    ? await searchCommands(String(args.query || '').trim())
                    : [];
                messages.push({ role: 'tool', tool_call_id: toolCall.id, content: JSON.stringify(matches) });
                continue;
            }
            if (toolName === 'delete_quoted_message') {
                let result = { ok: false, error: 'No quoted message is available.' };
                if (typeof deleteQuoted === 'function') {
                    try {
                        await deleteQuoted();
                        result = { ok: true, message: 'The quoted message was deleted.' };
                    } catch (error) {
                        result = { ok: false, error: error.message };
                    }
                }
                messages.push({ role: 'tool', tool_call_id: toolCall.id, content: JSON.stringify(result) });
                continue;
            }
            if (toolName !== 'run_existing_command') continue;

            let args;
            try { args = JSON.parse(toolCall.function.arguments || '{}'); } catch { args = {}; }
            let result;
            try {
                result = await invokeCommand({
                    name: String(args.name || '').trim().toLowerCase(),
                    args: String(args.args || '').trim()
                });
            } catch (error) {
                result = { ok: false, error: error.message };
            }
            toolResults.push(result || { ok: true });
            messages.push({ role: 'tool', tool_call_id: toolCall.id, content: JSON.stringify(result || { ok: true }) });
        }
    }

    return { handled: true, text: 'The requested action took too many steps and was stopped.', toolResults };
}

module.exports = {
    runAssistant,
    commandCatalog,
    findCommandMatches,
    expandSearchTerms,
    requiresConfirmation,
    isAssistantEnabledForChat,
    decideAssistantReply,
    parseRetryDelayMs,
    wantsEvalKnowledge,
    assistantSystemPrompt,
    getConversationState,
    setConversationState,
    MEMORY_FILE
};
