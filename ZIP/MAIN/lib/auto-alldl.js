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
    const urls = String(body || '').match(/https?:\/\/[^\s<>"']+/gi) || [];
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

function isAutoAlldlEnabled(config, chatId) {
    if (!chatId) return false;
    if (asList(config?.AUTO_ALLDL_DISABLED_CHATS).includes(chatId)) return false;
    if (asList(config?.AUTO_ALLDL_CHATS).includes(chatId)) return true;
    return isTrue(config?.AUTO_ALLDL_GLOBAL);
}

// Returns the config patches for a toggle, or null for status/unknown.
// scope: 'chat' | 'global'; turnOn: boolean.
function autoAlldlPatch(config, chatId, scope, turnOn) {
    if (scope === 'global') {
        return { AUTO_ALLDL_GLOBAL: turnOn ? 'true' : 'false' };
    }
    const enabled = asList(config?.AUTO_ALLDL_CHATS);
    const disabled = asList(config?.AUTO_ALLDL_DISABLED_CHATS);
    if (turnOn) {
        return {
            AUTO_ALLDL_CHATS: enabled.includes(chatId) ? enabled : [...enabled, chatId],
            AUTO_ALLDL_DISABLED_CHATS: disabled.filter((c) => c !== chatId),
        };
    }
    return {
        AUTO_ALLDL_CHATS: enabled.filter((c) => c !== chatId),
        AUTO_ALLDL_DISABLED_CHATS: disabled.includes(chatId) ? disabled : [...disabled, chatId],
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
    isAutoAlldlEnabled,
    autoAlldlPatch,
    parseAutoAlldlArgs,
    createAutoAlldlDedupe,
};
