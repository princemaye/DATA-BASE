// Auto all-in-one downloader: when enabled for a chat (or globally),
// a social video link sent WITHOUT any command is downloaded and sent
// back directly, same as `alldl <link>`. Default OFF everywhere; the
// owner enables it per chat (`alldl auto on`) or for all chats
// (`alldl auto all on`, also in the .setting menu). A per-chat OFF
// always wins over the global ON.
//
// State lives in the bot DB config:
//   AUTO_ALLDL_GLOBAL          "true" | "false"
//   AUTO_ALLDL_CHATS           [chatJid, ...]  explicitly enabled
//   AUTO_ALLDL_DISABLED_CHATS  [chatJid, ...]  explicitly disabled

const SUPPORTED_HOSTS = [
    'tiktok.com', 'youtube.com', 'youtu.be', 'youtube-nocookie.com',
    'instagram.com', 'facebook.com', 'fb.watch', 'fb.com',
    'twitter.com', 'x.com', 'reddit.com', 'redd.it',
    'pinterest.com', 'pin.it', 'snapchat.com', 'threads.net', 'threads.com',
    'vimeo.com', 'dailymotion.com', 'dai.ly', 'twitch.tv',
    'streamable.com', 'soundcloud.com', 'bilibili.com', 'b23.tv',
    'vk.com', 'ok.ru', 'tumblr.com', 'linkedin.com', 't.me',
    'likee.video', 'kwai.com', 'rumble.com', 'odysee.com',
];

function hostSupported(hostname) {
    const host = String(hostname || '').toLowerCase().replace(/^www\./, '');
    return SUPPORTED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

// First supported social link in a message, or null. Trailing chat
// punctuation (").", "!", ...) is not part of the link.
function extractSupportedLink(body) {
    const text = String(body || '');
    // TikTok share text often arrives with a bare short link, no scheme:
    // "sent you a video vt.tiktok.com/ZSabc/" — treat it as https.
    const urls = text.match(/https?:\/\/[^\s<>"']+/gi) || [];
    if (!urls.length) {
        const bare = text.match(/\b(?:[a-z0-9-]+\.)?(?:tiktok\.com|youtube\.com|youtu\.be|instagram\.com|facebook\.com|fb\.watch|x\.com|twitter\.com|reddit\.com|pinterest\.com|snapchat\.com|threads\.net|vimeo\.com)\/[^\s<>"']*/i);
        if (bare) urls.push('https://' + bare[0]);
    }
    for (const raw of urls) {
        const cleaned = raw.replace(/[)\]}>.,!?;:'"]+$/g, '');
        try {
            const parsed = new URL(cleaned);
            if (hostSupported(parsed.hostname)) return cleaned;
        } catch (_) { /* not a URL, keep looking */ }
    }
    return null;
}

const asList = (v) => (Array.isArray(v) ? v : []);
const isTrue = (v) => v === true || String(v).toLowerCase() === 'true';

// Chat JIDs arrive in more than one form for the same chat: phone JID
// (123@s.whatsapp.net, sometimes with a :device suffix) vs LID
// (456@lid, phone form in remoteJidAlt). The toggle may have been saved
// under one form and the link arrive under the other, so compare
// normalised aliases, never raw strings.
function normalizeChatId(jid) {
    const raw = String(jid || '').trim().toLowerCase();
    if (!raw.includes('@')) return raw;
    const [user, domain] = raw.split('@');
    return `${user.split(':')[0]}@${domain}`;
}

function chatIdAliases(chatId, altChatId) {
    return [...new Set([chatId, altChatId].map(normalizeChatId).filter(Boolean))];
}

function isAutoAlldlEnabled(config, chatId, altChatId) {
    const aliases = chatIdAliases(chatId, altChatId);
    if (!aliases.length) return false;
    const disabled = asList(config?.AUTO_ALLDL_DISABLED_CHATS).map(normalizeChatId);
    if (aliases.some((a) => disabled.includes(a))) return false;
    const enabled = asList(config?.AUTO_ALLDL_CHATS).map(normalizeChatId);
    if (aliases.some((a) => enabled.includes(a))) return true;
    return isTrue(config?.AUTO_ALLDL_GLOBAL);
}

// Loop guard for owner-sent (fromMe) links: the owner typing/pasting a
// link from the bot number IS fromMe and must trigger, but the bot's own
// output must not re-trigger itself. Bot output is media/document with a
// footer caption, or text carrying the Prince Tech footer; a plain
// conversation/extendedText link with no footer is a human-sent link.
const BOT_FOOTER_RE = /powered by prince tech|ᴘᴏᴡᴇʀᴇᴅ ʙʏ ᴘʀɪɴᴄᴇ ᴛᴇᴄʜ/i;
function isBotSentMessage(mek, body) {
    if (!mek?.key?.fromMe) return false;
    if (BOT_FOOTER_RE.test(String(body || ''))) return true;
    const msg = mek.message || {};
    const inner = msg.ephemeralMessage?.message || msg.viewOnceMessage?.message
        || msg.viewOnceMessageV2?.message || msg;
    const type = Object.keys(inner)[0] || '';
    // Human link shares are conversation / extendedTextMessage (link
    // preview). Anything else fromMe (video/document/image/audio the bot
    // just sent, reactions, protocol) is bot output.
    return type !== 'conversation' && type !== 'extendedTextMessage';
}

// Returns the config patches for a toggle, or null for status/unknown.
// scope: 'chat' | 'global'; turnOn: boolean.
function autoAlldlPatch(config, chatId, scope, turnOn, altChatId) {
    if (scope === 'global') {
        return { AUTO_ALLDL_GLOBAL: turnOn ? 'true' : 'false' };
    }
    // Save every alias form of this chat so a later link arriving under
    // the LID form still matches a toggle saved under the phone form.
    const aliases = chatIdAliases(chatId, altChatId);
    const enabled = asList(config?.AUTO_ALLDL_CHATS).map(normalizeChatId);
    const disabled = asList(config?.AUTO_ALLDL_DISABLED_CHATS).map(normalizeChatId);
    if (turnOn) {
        return {
            AUTO_ALLDL_CHATS: [...new Set([...enabled, ...aliases])],
            AUTO_ALLDL_DISABLED_CHATS: disabled.filter((c) => !aliases.includes(c)),
        };
    }
    return {
        AUTO_ALLDL_CHATS: enabled.filter((c) => !aliases.includes(c)),
        AUTO_ALLDL_DISABLED_CHATS: [...new Set([...disabled, ...aliases])],
    };
}

// Parse `alldl auto ...` arguments:
//   auto on|off          this chat
//   auto all on|off      every chat (global)
//   auto | auto status   status
// Returns null when it is not an auto command (normal download).
function parseAutoAlldlArgs(q) {
    const parts = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (parts[0] !== 'auto') return null;
    const rest = parts.slice(1);
    if (!rest.length || rest[0] === 'status') return { action: 'status' };
    if (rest[0] === 'all' || rest[0] === 'global') {
        if (rest[1] === 'on' || rest[1] === 'enable') return { action: 'toggle', scope: 'global', turnOn: true };
        if (rest[1] === 'off' || rest[1] === 'disable') return { action: 'toggle', scope: 'global', turnOn: false };
        return { action: 'usage' };
    }
    if (rest[0] === 'on' || rest[0] === 'enable') return { action: 'toggle', scope: 'chat', turnOn: true };
    if (rest[0] === 'off' || rest[0] === 'disable') return { action: 'toggle', scope: 'chat', turnOn: false };
    return { action: 'usage' };
}

// Dedupe: same link in same chat only auto-downloads once per window,
// so a link pasted twice (or echoed by another bot) does not spam.
function createAutoAlldlDedupe(windowMs = 10 * 60 * 1000, maxEntries = 500) {
    const seen = new Map();
    return {
        // true when this chat+link was already handled recently.
        checkAndMark(chatId, url, now = Date.now()) {
            const key = `${chatId}|${url}`;
            const last = seen.get(key);
            if (last !== undefined && now - last < windowMs) return true;
            seen.set(key, now);
            if (seen.size > maxEntries) {
                for (const [k, t] of seen) {
                    if (now - t >= windowMs) seen.delete(k);
                }
                if (seen.size > maxEntries) seen.clear();
            }
            return false;
        },
    };
}

module.exports = {
    SUPPORTED_HOSTS,
    hostSupported,
    extractSupportedLink,
    normalizeChatId,
    chatIdAliases,
    isAutoAlldlEnabled,
    isBotSentMessage,
    autoAlldlPatch,
    parseAutoAlldlArgs,
    createAutoAlldlDedupe,
};
