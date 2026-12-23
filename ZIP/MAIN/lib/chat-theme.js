// Chat theme (ported from V6 Testm Cmds/Owner.js, folded-in Wallpaper.js).
//
// A WhatsApp chat theme is a type-34 protocol message carrying a
// chatThemeSetting: a preset colour scheme (wallpaper + bubble colour
// together), a solid colour with the doodle overlay, or clearTheme.
// Delivery goes through the library's own relayMessage, which does the
// full fan-out (group sender-key distribution included) that a
// hand-built stanza cannot — without it a group theme is undecryptable
// on other phones and silently dropped while the send reports success.
//
// prince-baileys (like keithbaileys2 in V6) has no chatThemeSetting in
// its proto, so ProtocolMessage.encode is patched at runtime, in
// memory only, to hand-write field 30 (tag 242) after the normal
// encode. Nothing is patched on disk. If a future Baileys ships the
// field natively (or setChatTheme/setChatThemeColor/clearChatTheme),
// those are used instead and the patch is skipped.

const CHAT_THEME_PRESETS_FALLBACK = [
    'Default-Blue@Minimal',
    'Default-Blue@Tonal@Minimal',
    'Emerald@Minimal',
    'Emerald@Tonal@Minimal',
    'Pink@Minimal',
    'Red@Minimal',
    'Royal-Blue@Minimal',
    'Tyrian-Purple@Minimal',
    'WhatsApp-Green@Minimal',
];

// Named colour presets (hex, without '#'): `.theme pink`,
// `.theme solid pink` and `.theme solid #ff69b4` are equivalent.
const THEME_COLOR_PRESETS = {
    pink: 'ff69b4',
    blue: '1e90ff',
    purple: '9b59b6',
    black: '121212',
    green: '2ecc71',
    red: 'e74c3c',
    yellow: 'f1c40f',
    orange: 'e67e22',
    white: 'f5f6fa',
    grey: '7f8c8d',
    gray: '7f8c8d',
    gold: 'd4af37',
    teal: '008080',
    cyan: '00ffff',
    magenta: 'ff00ff',
    lime: 'a3e635',
    navy: '000080',
    maroon: '800000',
    olive: '808000',
    brown: '8b5a2b',
};

function loadBaileys() {
    try {
        return require('prince-baileys');
    } catch (_) {
        return null;
    }
}

function getChatThemePresets(baileys) {
    try {
        const ct = (baileys || loadBaileys())?.CHAT_THEMES;
        if (Array.isArray(ct) && ct.length) return ct.slice();
    } catch (_) {}
    return CHAT_THEME_PRESETS_FALLBACK.slice();
}

// WhatsApp expects ARGB integers; users enter CSS-style hex.
function colorToArgb(value) {
    const raw = String(value || '').trim().replace(/^#/, '');
    if (!/^(?:[0-9a-f]{6}|[0-9a-f]{8})$/i.test(raw)) return undefined;
    const hex = raw.length === 6 ? `ff${raw}` : raw;
    return Number.parseInt(hex, 16) >>> 0;
}

function resolveThemeColor(value) {
    if (value == null) return undefined;
    const key = String(value).trim().toLowerCase().replace(/^#/, '');
    if (Object.prototype.hasOwnProperty.call(THEME_COLOR_PRESETS, key)) {
        return colorToArgb(THEME_COLOR_PRESETS[key]);
    }
    return colorToArgb(value);
}

const normalizeThemeName = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');

function matchChatThemePreset(input, presets = getChatThemePresets()) {
    const wanted = normalizeThemeName(input);
    if (!wanted) return null;
    const exact = presets.find((preset) => normalizeThemeName(preset) === wanted);
    if (exact) return exact;
    const starts = presets.filter((preset) => normalizeThemeName(preset).startsWith(wanted));
    if (starts.length === 1) return starts[0];
    const contains = presets.filter((preset) => normalizeThemeName(preset).includes(wanted));
    if (contains.length === 1) return contains[0];
    return starts[0] || contains[0] || null;
}

// Optional target: another group, by JID or invite link. Returns the
// remaining text with the target removed.
function extractThemeTarget(rawText) {
    const text = String(rawText || '').trim();
    const jidMatch = text.match(/\d+@g\.us/);
    if (jidMatch) return { targetJid: jidMatch[0], inviteCode: null, text: text.replace(jidMatch[0], '').trim() };
    const linkMatch = text.match(/https?:\/\/chat\.whatsapp\.com\/[^\s]+/i);
    if (linkMatch) {
        let code = null;
        try { code = new URL(linkMatch[0]).pathname.replace(/^\/+/, ''); } catch (_) {}
        return { targetJid: null, inviteCode: code, text: text.replace(linkMatch[0], '').trim() };
    }
    return { targetJid: null, inviteCode: null, text };
}

const THEME_MODES = ['help', 'list', 'preset', 'presets', 'clear', 'reset', 'default', 'scheme', 'colorscheme', 'solid', 'color', 'colour'];

// Parse the text after `.theme` (target already removed). Returns one
// of: { kind: 'help' | 'list' | 'invalid' }
//     { kind: 'preset' | 'clear' | 'scheme' | 'solid', setting,
//       presetName, colourSetting, label }
function parseThemeArgs(rawText, presets = getChatThemePresets()) {
    const args = String(rawText || '').trim().split(/\s+/).filter(Boolean);
    let mode = String(args.shift() || 'help').toLowerCase();

    // Direct preset shortcut: `.theme 2`, `.theme Emerald@Minimal`,
    // or a preset name that is NOT also a solid colour name
    // (emerald, royal-blue, …). Colour names (pink, blue, …) keep
    // their solid meaning; `.theme preset pink` forces Pink@Minimal.
    if (!THEME_MODES.includes(mode)) {
        const byNumber = /^\d+$/.test(mode) ? presets[Number(mode) - 1] : null;
        const byName = !byNumber && resolveThemeColor(mode) === undefined
            ? matchChatThemePreset([mode, ...args].join(' '), presets) : null;
        if (byNumber || byName) {
            args.unshift(byNumber || byName);
            mode = 'preset';
        } else {
            args.unshift(mode);
            mode = 'solid';
        }
    }

    if (mode === 'help') return { kind: 'help' };
    if (mode === 'list' || mode === 'presets') return { kind: 'list' };

    if (mode === 'preset') {
        const wanted = args.join(' ');
        const presetName = (/^\d+$/.test(args[0] || '') ? presets[Number(args[0]) - 1] : null)
            || matchChatThemePreset(wanted, presets);
        if (!presetName) return { kind: 'invalid', reason: 'unknown-preset' };
        return {
            kind: 'preset',
            presetName,
            colourSetting: null,
            setting: { colorSchemeId: presetName },
            label: `Chat theme set to *${presetName}* for everyone in this chat.`,
        };
    }

    if (mode === 'clear' || mode === 'reset' || mode === 'default') {
        return {
            kind: 'clear',
            presetName: null,
            colourSetting: null,
            setting: { clearTheme: true },
            label: 'Chat theme cleared.',
        };
    }

    if (mode === 'scheme' || mode === 'colorscheme') {
        if (!args[0]) return { kind: 'help' };
        return {
            kind: 'scheme',
            presetName: null,
            colourSetting: null,
            setting: { colorSchemeId: args[0] },
            label: 'Chat theme updated for everyone in this chat.',
        };
    }

    // solid / color / colour
    const light = resolveThemeColor(args[0]);
    // Doodle is the defining feature of a WhatsApp chat THEME: the
    // colour PLUS the faint doodle pattern overlay. ON by default,
    // OFF only on explicit nodoodle / no-doodle / plain.
    const doodleOff = args.some((value) => /^(nodoodle|no-doodle|plain)$/i.test(String(value)));
    const colourArgs = args.slice(1).filter((value) => !/^(doodle|nodoodle|no-doodle|plain)$/i.test(String(value)));
    const darkArg = colourArgs[0];
    const dark = darkArg !== undefined ? resolveThemeColor(darkArg) : undefined;
    if (light === undefined || (darkArg !== undefined && dark === undefined)) {
        return { kind: 'invalid', reason: 'unknown-colour' };
    }
    const colourSetting = {
        backgroundLightArgb: light,
        // A single colour must set BOTH backgrounds: WhatsApp applies
        // light and dark independently, so omitting the dark one left
        // dark-mode chats unchanged and `.theme solid blue` looked
        // like a no-op.
        backgroundDarkArgb: dark !== undefined ? dark : light,
        isDoodleEnabled: !doodleOff,
    };
    return {
        kind: 'solid',
        presetName: null,
        colourSetting,
        setting: { solidColor: colourSetting },
        label: `Theme colour set${colourSetting.isDoodleEnabled ? ' with doodle' : ''}.`,
    };
}

function themeHelp(prefix) {
    const p = prefix || '.';
    return (
        '🎨 *CHAT THEME*\n' +
        'Colour + doodle pattern,\n' +
        'for everyone in this chat.\n\n' +
        '*Colour theme:*\n' +
        `• \`${p}theme pink\`\n` +
        `• \`${p}theme #ff69b4\`\n` +
        `• \`${p}theme solid blue navy\`\n` +
        '  light + dark colour\n' +
        `• \`${p}theme solid blue nodoodle\`\n` +
        '  flat colour, no doodles\n\n' +
        '*Colours:* pink, blue, purple,\n' +
        'black, green, red, yellow,\n' +
        'orange, white, grey, gold,\n' +
        'teal, cyan, magenta, lime,\n' +
        'navy, maroon, olive, brown\n\n' +
        '*Preset themes:*\n' +
        `• \`${p}theme list\`\n` +
        `• \`${p}theme preset 2\`\n` +
        `• \`${p}theme preset emerald\`\n` +
        `• \`${p}theme emerald\` / \`${p}theme 2\`\n\n` +
        '*Other:*\n' +
        `• \`${p}theme scheme <id>\`\n` +
        `• \`${p}theme clear\` remove theme\n\n` +
        '*Another group:* add JID/link\n' +
        `• \`${p}theme emerald 123@g.us\``
    );
}

function themeList(prefix, presets = getChatThemePresets()) {
    const p = prefix || '.';
    const list = presets.map((preset, index) => `${index + 1}. ${preset}`).join('\n');
    return (
        `🎨 *CHAT THEME PRESETS*\n\n${list}\n\n` +
        `By number: \`${p}theme preset 2\`\n` +
        `By name: \`${p}theme preset emerald\`\n` +
        `Colour: \`${p}theme pink\`\n` +
        `Remove: \`${p}theme clear\``
    );
}

// WhatsApp's own rule (not a bot gate): in a group, WhatsApp discards
// a type-34 theme message unless the sender can edit group info: bot
// admin, or "Edit group info" open to all (restrict === false).
// Fail-open: unknown metadata → allow.
function themeGroupBlocked({ isGroup, isBotAdmin, groupMetadata }) {
    if (!isGroup) return false;
    if (isBotAdmin) return false;
    if (!groupMetadata) return false;
    return groupMetadata.restrict === true;
}

function themeBlockedMessage() {
    return 'WhatsApp will drop this theme in this group — only admins can edit group info here, and the bot is not an admin. Make the bot an admin, or set the group\'s "Edit group info" to all participants, then run the command again. In a 1:1 chat, or a group where everyone can edit info, no admin is needed.';
}

// ── Proto patch (field 30, tag 242) ──────────────────────────────
function patchProto(p) {
    const M = p && p.Message;
    if (!M || M.__princeThemePatched) return false;
    const PM = M.ProtocolMessage;
    if (!PM) return false;
    // Native support: the field already exists, nothing to patch.
    if (PM.fields && PM.fields.chatThemeSetting) {
        M.__princeThemePatched = true;
        return false;
    }
    if (PM.Type && PM.Type.CHAT_THEME_SETTING == null) {
        PM.Type.CHAT_THEME_SETTING = 34;
        PM.Type[34] = 'CHAT_THEME_SETTING';
    }
    if (typeof PM.encode === 'function') {
        const prevPMEncode = PM.encode;
        PM.encode = function (message, writer) {
            const cts = message && message.chatThemeSetting;
            if (cts && Object.prototype.hasOwnProperty.call(message, 'chatThemeSetting')) delete message.chatThemeSetting;
            const w = prevPMEncode.call(this, message, writer);
            if (cts) {
                message.chatThemeSetting = cts;
                const sub = w.uint32(242).fork();
                if (cts.settingTimestampMs != null) sub.uint32(8).int64(cts.settingTimestampMs);
                if (cts.clearTheme) sub.uint32(16).bool(true);
                if (cts.colorSchemeId) sub.uint32(26).string(cts.colorSchemeId);
                if (cts.solidColor) {
                    const sc = sub.uint32(90).fork();
                    if (cts.solidColor.backgroundLightArgb != null) sc.uint32(13).fixed32(cts.solidColor.backgroundLightArgb >>> 0);
                    if (cts.solidColor.backgroundDarkArgb != null) sc.uint32(21).fixed32(cts.solidColor.backgroundDarkArgb >>> 0);
                    if (cts.solidColor.isDoodleEnabled != null) sc.uint32(24).bool(!!cts.solidColor.isDoodleEnabled);
                    sc.ldelim();
                }
                if (cts.customImage) {
                    const ci = sub.uint32(106).fork();
                    if (cts.customImage.directPath) ci.uint32(10).string(cts.customImage.directPath);
                    if (cts.customImage.mediaKey) ci.uint32(18).bytes(cts.customImage.mediaKey);
                    if (cts.customImage.fileEncSha256) ci.uint32(26).bytes(cts.customImage.fileEncSha256);
                    if (cts.customImage.fileSha256) ci.uint32(34).bytes(cts.customImage.fileSha256);
                    if (cts.customImage.dimLevel != null) ci.uint32(45).float(cts.customImage.dimLevel);
                    ci.ldelim();
                }
                sub.ldelim();
            }
            return w;
        };
    }
    if (typeof PM.fromObject === 'function') {
        const prevPMFromObj = PM.fromObject;
        PM.fromObject = function (object) {
            const msg = prevPMFromObj.call(this, object);
            if (object && object.chatThemeSetting) msg.chatThemeSetting = object.chatThemeSetting;
            return msg;
        };
    }
    M.__princeThemePatched = true;
    return true;
}

function ensurePatched(baileys) {
    try {
        const b = baileys || loadBaileys();
        if (b) patchProto(b.proto);
    } catch (_) {}
}

function hasNativeThemeMethod(conn, parsed) {
    if (!conn || !parsed) return false;
    if (parsed.presetName && typeof conn.setChatTheme === 'function') return true;
    if (parsed.colourSetting && typeof conn.setChatThemeColor === 'function') return true;
    if (parsed.setting?.clearTheme && typeof conn.clearChatTheme === 'function') return true;
    return false;
}

// Send a parsed theme setting. Native Baileys methods when present,
// else the type-34 relayMessage route. Throws on failure so the
// caller never claims a success that did not happen.
async function sendChatTheme(conn, jid, parsed, baileys) {
    if (parsed.presetName && typeof conn.setChatTheme === 'function') {
        await conn.setChatTheme(jid, parsed.presetName);
        return 'native';
    }
    if (parsed.colourSetting && typeof conn.setChatThemeColor === 'function') {
        await conn.setChatThemeColor(jid, parsed.colourSetting);
        return 'native';
    }
    if (parsed.setting?.clearTheme && typeof conn.clearChatTheme === 'function') {
        await conn.clearChatTheme(jid);
        return 'native';
    }
    ensurePatched(baileys);
    if (!conn || typeof conn.relayMessage !== 'function') {
        throw new Error('relayMessage is unavailable on this connection, so nothing was applied. Please try again.');
    }
    await conn.relayMessage(
        jid,
        { protocolMessage: { type: 34, chatThemeSetting: Object.assign({ settingTimestampMs: Date.now() }, parsed.setting) } },
        { additionalAttributes: { type: 'media' } },
    );
    return 'relay';
}

// ── Chat wallpaper (custom background image, V6 .wallpaper) ──────
// Same type-34 chatThemeSetting, customImage field: the image is
// uploaded as 'chat-wallpaper-image' (HKDF info "Chat Wallpaper",
// upload path /mms/image) and referenced by directPath + mediaKey +
// hashes. V5 keeps .wallpaper as the wallpaper downloader, so this
// ships as .setwallpaper.

function fixWallpaperMappings(baileys) {
    try {
        const b = baileys || loadBaileys();
        const hk = b && b.MEDIA_HKDF_KEY_MAPPING;
        const pm = b && b.MEDIA_PATH_MAP;
        if (hk && hk['chat-wallpaper-image'] == null) hk['chat-wallpaper-image'] = 'Chat Wallpaper';
        if (pm && pm['chat-wallpaper-image'] == null) pm['chat-wallpaper-image'] = '/mms/image';
    } catch (_) {}
}

// Parse text after `.setwallpaper`: clear/reset/remove, an optional
// image URL, and an optional target group (JID or invite link).
// A replied image is handled by the caller and wins over a URL.
function parseWallpaperArgs(rawText) {
    const target = extractThemeTarget(rawText);
    let text = target.text;
    let url = null;
    const urlMatch = text.match(/https?:\/\/[^\s|]+/i);
    if (urlMatch) {
        url = urlMatch[0].replace(/[)\].,]+$/, '');
        text = (text.slice(0, urlMatch.index) + ' ' + text.slice(urlMatch.index + urlMatch[0].length)).trim();
    }
    const first = String(text.split(/\s+/).filter(Boolean)[0] || '').toLowerCase();
    if (['clear', 'reset', 'remove', 'default', 'off'].includes(first)) {
        return { kind: 'clear', url: null, targetJid: target.targetJid, inviteCode: target.inviteCode };
    }
    return { kind: 'set', url, targetJid: target.targetJid, inviteCode: target.inviteCode };
}

function wallpaperHelp(prefix) {
    const p = prefix || '.';
    return (
        '🖼️ *CHAT WALLPAPER*\n' +
        'Custom background image\n' +
        'for everyone in this chat.\n\n' +
        `• Reply to an image: \`${p}setwallpaper\`\n` +
        `• From a link: \`${p}setwallpaper <image url>\`\n` +
        `• Remove: \`${p}setwallpaper clear\`\n\n` +
        '*Another group:* add JID/link\n' +
        `• \`${p}setwallpaper 123@g.us\` (reply image)`
    );
}

// Normalise to a WhatsApp-friendly JPEG (V6 uploaded the replied
// image as-is; this only tames oversized/non-JPEG inputs). Falls
// back to the original bytes when sharp is unavailable or fails.
async function prepareWallpaperImage(buffer, sharpImpl) {
    let sharp = sharpImpl;
    if (sharp === undefined) {
        try { sharp = require('sharp'); } catch (_) { sharp = null; }
    }
    if (!sharp || !Buffer.isBuffer(buffer) || !buffer.length) return buffer;
    try {
        return await sharp(buffer)
            .rotate()
            .resize({ width: 1920, height: 1920, fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality: 85 })
            .toBuffer();
    } catch (_) {
        return buffer;
    }
}

// Encrypt + upload the image as chat-wallpaper-image; returns the
// customImage object for the chatThemeSetting. Throws clear errors.
async function uploadChatWallpaper(conn, buffer, baileys) {
    const b = baileys || loadBaileys();
    if (!b || typeof b.encryptedStream !== 'function') {
        throw new Error('encryptedStream is unavailable on this connection, so nothing was applied.');
    }
    if (!conn || typeof conn.waUploadToServer !== 'function') {
        throw new Error('waUploadToServer is unavailable on this connection, so nothing was applied.');
    }
    fixWallpaperMappings(b);
    const enc = await b.encryptedStream(buffer, 'chat-wallpaper-image', { logger: console });
    let directPath = null;
    try {
        const up = await conn.waUploadToServer(enc.encFilePath, {
            mediaType: 'chat-wallpaper-image',
            fileEncSha256B64: enc.fileEncSha256.toString('base64'),
        });
        directPath = up && up.directPath;
    } finally {
        if (enc.encFilePath) {
            try { await require('fs').promises.unlink(enc.encFilePath); } catch (_) {}
        }
    }
    if (!directPath) throw new Error('wallpaper upload failed — the server returned no directPath.');
    return {
        directPath,
        mediaKey: enc.mediaKey,
        fileEncSha256: enc.fileEncSha256,
        fileSha256: enc.fileSha256,
        dimLevel: 0,
    };
}

// Set a chat wallpaper from image bytes. Native Baileys method when
// present, else upload + type-34 relay like V6.
async function sendChatWallpaper(conn, jid, buffer, baileys) {
    if (conn && typeof conn.setChatWallpaper === 'function') {
        await conn.setChatWallpaper(jid, buffer);
        return 'native';
    }
    const customImage = await uploadChatWallpaper(conn, buffer, baileys);
    return sendChatTheme(conn, jid, { customImage, setting: { customImage } }, baileys);
}

module.exports = {
    CHAT_THEME_PRESETS_FALLBACK,
    THEME_COLOR_PRESETS,
    getChatThemePresets,
    colorToArgb,
    resolveThemeColor,
    matchChatThemePreset,
    extractThemeTarget,
    parseThemeArgs,
    themeHelp,
    themeList,
    themeGroupBlocked,
    themeBlockedMessage,
    patchProto,
    ensurePatched,
    hasNativeThemeMethod,
    sendChatTheme,
    fixWallpaperMappings,
    parseWallpaperArgs,
    wallpaperHelp,
    prepareWallpaperImage,
    uploadChatWallpaper,
    sendChatWallpaper,
};
