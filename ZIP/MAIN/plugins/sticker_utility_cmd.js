// Sticker + Utility commands ported from the V6 (Testm) Cmds/Sticker.js and
// Cmds/Utility.js, adapted to the V5 cmd() signature. Generation is local
// (ffmpeg + sharp) wherever possible so there is no third-party quota:
// animated text stickers, brat, quote cards and emoji stickers are rendered
// here; media utilities run through the bundled ffmpeg. Sticker search uses
// a keyless web search; QR reading uses a free no-account reader service.
const axios = require('axios');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execSync } = require('child_process');
const { cmd } = require('../command.js');
const config = require('../config');

let sharp;
try { sharp = require('sharp'); } catch (_) { sharp = null; }
let Sticker, StickerTypes;
try { ({ Sticker, StickerTypes } = require('wa-sticker-formatter')); } catch (_) {}
let QRCode;
try { QRCode = require('qrcode'); } catch (_) {}
let prepareWAMessageMedia;
try { ({ prepareWAMessageMedia } = require('prince-baileys')); } catch (_) {}

function findFfmpeg() {
    try {
        const staticPath = require('ffmpeg-static');
        if (staticPath && fs.existsSync(staticPath)) return staticPath;
    } catch (_) {}
    if (fs.existsSync('/app/vendor/ffmpeg/ffmpeg')) return '/app/vendor/ffmpeg/ffmpeg';
    try { return execSync('which ffmpeg').toString().trim(); } catch (_) {}
    return 'ffmpeg';
}
const ffmpegBin = findFfmpeg();
try { require('fluent-ffmpeg').setFfmpegPath(ffmpegBin); } catch (_) {}

const getBotName = () =>
    config.BOT_NAME && config.BOT_NAME !== 'default' ? config.BOT_NAME : null;
const footer = () => `> ${config.FOOTER || 'ᴘʀɪɴᴄᴇ ᴛᴇᴄʜ'}`;

// ---------------------------------------------------------------- helpers
function escapeXml(text) {
    return String(text || '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function wrapText(text, maxChars) {
    const words = String(text || '').trim().split(/\s+/).filter(Boolean);
    const lines = [];
    let line = '';
    for (const word of words) {
        if (word.length > maxChars) {
            if (line) { lines.push(line); line = ''; }
            for (let i = 0; i < word.length; i += maxChars) lines.push(word.slice(i, i + maxChars));
            continue;
        }
        if ((line + ' ' + word).trim().length > maxChars) { lines.push(line); line = word; }
        else line = (line + ' ' + word).trim();
    }
    if (line) lines.push(line);
    return lines.length ? lines : [''];
}

// SVG text card -> PNG buffer (sharp renders SVG with system fonts).
async function textCardPng({ text, bg = '#000000', color = '#ffffff', size = 512, fontSize, bold = true, align = 'center' }) {
    if (!sharp) throw new Error('image library unavailable on this host');
    const lines = wrapText(text, Math.max(6, Math.floor(900 / (fontSize || 64))));
    const fs_ = fontSize || Math.max(34, Math.min(84, Math.floor(430 / Math.max(...lines.map(l => l.length), 1) * 1.7)));
    const lineHeight = fs_ * 1.25;
    const startY = size / 2 - ((lines.length - 1) * lineHeight) / 2;
    const tspans = lines.map((l, i) =>
        `<tspan x="${align === 'left' ? 40 : size / 2}" y="${startY + i * lineHeight}">${escapeXml(l)}</tspan>`).join('');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">` +
        `<rect width="100%" height="100%" fill="${bg}"/>` +
        `<text font-family="DejaVu Sans, Arial, sans-serif" font-size="${fs_}" font-weight="${bold ? 'bold' : 'normal'}" ` +
        `fill="${color}" text-anchor="${align === 'left' ? 'start' : 'middle'}" dominant-baseline="middle">${tspans}</text></svg>`;
    return sharp(Buffer.from(svg)).png().toBuffer();
}

async function pngToSticker(pngBuffer, pushname, pack) {
    if (Sticker) {
        const sticker = new Sticker(pngBuffer, {
            pack: pack || pushname || 'Prince',
            author: getBotName() || 'ᴘʀɪɴᴄᴇ ᴛᴇᴄʜ❤️',
            type: StickerTypes ? StickerTypes.FULL : undefined,
            quality: 80,
            background: 'transparent',
        });
        return sticker.toBuffer();
    }
    return sharp(pngBuffer).resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .webp({ quality: 80 }).toBuffer();
}

function runFfmpeg(args, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
        const proc = spawn(ffmpegBin, args);
        let stderr = '';
        const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch (_) {} reject(new Error('ffmpeg timed out')); }, timeoutMs);
        proc.stderr.on('data', d => { stderr += d; if (stderr.length > 8000) stderr = stderr.slice(-8000); });
        proc.on('error', err => { clearTimeout(timer); reject(err); });
        proc.on('close', code => {
            clearTimeout(timer);
            if (code === 0) resolve();
            else reject(new Error(`ffmpeg failed (${code}): ${stderr.split('\n').filter(Boolean).pop() || ''}`.slice(0, 200)));
        });
    });
}

// Run ffmpeg over one input buffer, return output buffer.
async function ffmpegBuffer(inputBuffer, inExt, outExt, buildArgs, timeoutMs) {
    const id = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const inPath = path.join(os.tmpdir(), `su_in_${id}.${inExt}`);
    const outPath = path.join(os.tmpdir(), `su_out_${id}.${outExt}`);
    try {
        fs.writeFileSync(inPath, inputBuffer);
        await runFfmpeg(buildArgs(inPath, outPath), timeoutMs);
        return fs.readFileSync(outPath);
    } finally {
        try { fs.unlinkSync(inPath); } catch (_) {}
        try { fs.unlinkSync(outPath); } catch (_) {}
    }
}

// Animated WebP sticker from PNG frames.
async function framesToAnimatedSticker(frames, fps = 8) {
    const id = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `su_frames_${id}_`));
    const outPath = path.join(os.tmpdir(), `su_anim_${id}.webp`);
    try {
        frames.forEach((buf, i) => fs.writeFileSync(path.join(dir, `f${String(i).padStart(3, '0')}.png`), buf));
        await runFfmpeg(['-y', '-framerate', String(fps), '-i', path.join(dir, 'f%03d.png'),
            '-vf', 'scale=512:512:flags=lanczos', '-vcodec', 'libwebp_anim', '-loop', '0',
            '-compression_level', '6', '-quality', '70', '-preset', 'icon', '-an', outPath]);
        return fs.readFileSync(outPath);
    } finally {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
        try { fs.unlinkSync(outPath); } catch (_) {}
    }
}

// Video/gif buffer -> animated WebP sticker (max 6s, 512px).
async function mediaToAnimatedSticker(buffer, inExt = 'mp4') {
    return ffmpegBuffer(buffer, inExt, 'webp', (inp, out) => [
        '-y', '-i', inp, '-t', '6',
        '-vf', 'scale=512:512:flags=lanczos:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black@0',
        '-r', '12', '-vcodec', 'libwebp_anim', '-loop', '0', '-compression_level', '6',
        '-quality', '60', '-preset', 'icon', '-an', out,
    ]);
}

// The quoted message target with a download() and a type, or null.
function quotedTarget(m, quoted) {
    const target = quoted?.download ? quoted : (m?.quoted?.download ? m.quoted : null);
    if (!target) return null;
    const type = target.type || target.mtype || '';
    const mimetype = target.mimetype || target.msg?.mimetype || '';
    return { target, type, mimetype, download: () => target.download() };
}

function mediaKind(type, mimetype) {
    if (type === 'imageMessage' || mimetype.startsWith('image/')) return 'image';
    if (type === 'videoMessage' || mimetype.startsWith('video/')) return 'video';
    if (type === 'audioMessage' || mimetype.startsWith('audio/')) return 'audio';
    if (type === 'stickerMessage') return 'sticker';
    return null;
}

async function react(m, emoji) { try { await m.react(emoji); } catch (_) {} }

function fail(reply, m, label, e) {
    console.error(`${label} error:`, e?.message || e);
    react(m, '❌');
    return reply(`❌ ${label} failed: ${String(e?.message || 'try again').slice(0, 160)}`);
}

// ------------------------------------------------------------ pure parsers
function parseWalink(q) {
    const text = String(q || '').trim();
    if (!text) return null;
    const [msgPart, numPart] = text.split('|').map(s => (s || '').trim());
    const digits = (numPart || msgPart).replace(/\D/g, '');
    const message = numPart ? msgPart : '';
    if (digits.length < 7 || digits.length > 15) return null;
    return { number: digits, message, url: `https://wa.me/${digits}${message ? `?text=${encodeURIComponent(message)}` : ''}` };
}

function parseTimecode(value) {
    const text = String(value || '').trim();
    if (/^\d+(\.\d+)?$/.test(text)) return parseFloat(text);
    const parts = text.split(':').map(Number);
    if (parts.some(isNaN) || parts.length > 3) return null;
    return parts.reduce((total, part) => total * 60 + part, 0);
}

function parseTrim(q) {
    const parts = String(q || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length < 2) return null;
    const start = parseTimecode(parts[0]);
    const end = parseTimecode(parts[1]);
    if (start === null || end === null || end <= start) return null;
    return { start, duration: end - start };
}

function parseResize(q) {
    const match = String(q || '').trim().match(/^(\d{2,4})\s*[x×]\s*(\d{2,4})$/i);
    if (!match) return null;
    const width = parseInt(match[1], 10);
    const height = parseInt(match[2], 10);
    if (width < 16 || height < 16 || width > 4096 || height > 4096) return null;
    return { width, height };
}

function parseVolume(q) {
    const value = parseFloat(String(q || '').trim());
    if (isNaN(value) || value <= 0 || value > 10) return null;
    return value;
}

const NAMED_COLORS = {
    black: '#000000', white: '#ffffff', red: '#ff0000', green: '#00aa00', blue: '#0000ff',
    yellow: '#ffff00', pink: '#ff69b4', purple: '#800080', orange: '#ff8000', brat: '#8ace00',
};
function parseColor(value, fallback) {
    const v = String(value || '').trim().toLowerCase();
    if (NAMED_COLORS[v]) return NAMED_COLORS[v];
    if (/^#?[0-9a-f]{6}$/.test(v)) return v.startsWith('#') ? v : `#${v}`;
    return fallback;
}

// ================================================================ STICKER
const ATTP_COLORS = ['#ff2d55', '#ff9500', '#ffcc00', '#34c759', '#00c7be', '#007aff', '#af52de', '#ff375f'];

async function animatedTextSticker(text, style) {
    const frames = [];
    const count = 8;
    for (let i = 0; i < count; i++) {
        if (style === 2) {
            // attp2: bouncing text on transparent/black with glow color cycle
            const y = Math.round(Math.sin((i / count) * Math.PI * 2) * 40);
            const base = await textCardPng({ text, bg: '#000000', color: ATTP_COLORS[i % ATTP_COLORS.length] });
            frames.push(await sharp(base).extend({ top: Math.max(0, y), bottom: Math.max(0, -y), background: '#000000' })
                .resize(512, 512).png().toBuffer());
        } else {
            frames.push(await textCardPng({
                text, bg: 'transparent',
                color: ATTP_COLORS[i % ATTP_COLORS.length],
            }).catch(async () => textCardPng({ text, bg: '#000000', color: ATTP_COLORS[i % ATTP_COLORS.length] })));
        }
    }
    return framesToAnimatedSticker(frames, 8);
}

cmd({
    pattern: 'attp',
    alias: ['attptext', 'animtext'],
    react: '✨',
    desc: 'Convert text to animated sticker',
    category: 'convert',
    use: 'attp <text>',
    filename: __filename,
}, async (conn, mek, m, { from, q, reply, pushname }) => {
    if (!q) return reply('📌 Usage: .attp <text>\nExample: .attp Prince');
    try {
        await react(m, '⏳');
        const sticker = await animatedTextSticker(q.trim().slice(0, 60), 1);
        await react(m, '✅');
        return conn.sendMessage(from, { sticker }, { quoted: mek });
    } catch (e) { return fail(reply, m, 'attp', e); }
});

cmd({
    pattern: 'attp2',
    alias: ['textgif', 'tenorsticker'],
    react: '✨',
    desc: 'Create animated bouncing text sticker',
    category: 'convert',
    use: 'attp2 <text>',
    filename: __filename,
}, async (conn, mek, m, { from, q, reply }) => {
    if (!q) return reply('📌 Usage: .attp2 <text>\nExample: .attp2 Prince');
    try {
        await react(m, '⏳');
        const sticker = await animatedTextSticker(q.trim().slice(0, 60), 2);
        await react(m, '✅');
        return conn.sendMessage(from, { sticker }, { quoted: mek });
    } catch (e) { return fail(reply, m, 'attp2', e); }
});

function parseBrat(q) {
    const [textPart, colorPart] = String(q || '').split('|');
    const text = (textPart || '').trim();
    let bg = '#8ace00';
    let color = '#000000';
    if (colorPart) {
        const colors = colorPart.split(',').map(c => c.trim());
        bg = parseColor(colors[0], bg);
        color = parseColor(colors[1], color);
    }
    return { text, bg, color };
}

cmd({
    pattern: 'brat',
    alias: ['bratsticker', 'brattext', 'bratgen'],
    react: '🟩',
    desc: 'Generate brat sticker',
    category: 'convert',
    use: 'brat <text> | bg,textColor',
    filename: __filename,
}, async (conn, mek, m, { from, q, reply, pushname }) => {
    const { text, bg, color } = parseBrat(q);
    if (!text) return reply('📌 Usage: .brat hello\nColors: .brat hey | black,white');
    try {
        const png = await textCardPng({ text: text.slice(0, 80), bg, color, bold: false, align: 'left' });
        const sticker = await pngToSticker(png, pushname, 'Brat');
        await react(m, '✅');
        return conn.sendMessage(from, { sticker }, { quoted: mek });
    } catch (e) { return fail(reply, m, 'brat', e); }
});

cmd({
    pattern: 'bratvideo',
    alias: ['bratvid', 'bratgif'],
    react: '🟩',
    desc: 'Convert text to brat style animated sticker',
    category: 'convert',
    use: 'bratvideo <text>',
    filename: __filename,
}, async (conn, mek, m, { from, q, reply }) => {
    const { text, bg, color } = parseBrat(q);
    if (!text) return reply('📌 Usage: .bratvideo hello');
    try {
        await react(m, '⏳');
        const words = text.split(/\s+/).slice(0, 12);
        const frames = [];
        for (let i = 1; i <= words.length; i++) {
            frames.push(await textCardPng({ text: words.slice(0, i).join(' '), bg, color, bold: false, align: 'left' }));
        }
        frames.push(frames[frames.length - 1], frames[frames.length - 1]);
        const sticker = await framesToAnimatedSticker(frames, 3);
        await react(m, '✅');
        return conn.sendMessage(from, { sticker }, { quoted: mek });
    } catch (e) { return fail(reply, m, 'bratvideo', e); }
});

cmd({
    pattern: 'qc',
    alias: ['quotesticker', 'quote'],
    react: '💬',
    desc: 'Generate a quote sticker (reply to a message or provide text)',
    category: 'convert',
    use: 'qc <text> (or reply to a message)',
    filename: __filename,
}, async (conn, mek, m, { from, q, reply, pushname, quoted }) => {
    let text = (q || '').trim();
    let name = pushname || 'Prince';
    if (!text && m.quoted) {
        const qt = m.quoted;
        text = (typeof qt.msg === 'string') ? qt.msg : (qt.msg?.text || qt.msg?.caption || qt.text || '');
        name = qt.pushName || qt.pushname || name;
    }
    if (!text) return reply('📌 Reply to a message with .qc, or use .qc <text>');
    try {
        if (!sharp) throw new Error('image library unavailable on this host');
        const lines = wrapText(text.slice(0, 220), 24).slice(0, 7);
        const initial = escapeXml((name || 'P').trim().charAt(0).toUpperCase() || 'P');
        const tspans = lines.map((l, i) => `<tspan x="150" y="${190 + i * 44}">${escapeXml(l)}</tspan>`).join('');
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512">` +
            `<rect width="100%" height="100%" rx="36" fill="#0b141a"/>` +
            `<circle cx="80" cy="92" r="42" fill="#00a884"/>` +
            `<text x="80" y="92" font-family="DejaVu Sans, Arial, sans-serif" font-size="42" font-weight="bold" fill="#ffffff" text-anchor="middle" dominant-baseline="middle">${initial}</text>` +
            `<text x="140" y="92" font-family="DejaVu Sans, Arial, sans-serif" font-size="34" font-weight="bold" fill="#00a884" dominant-baseline="middle">${escapeXml(name.slice(0, 24))}</text>` +
            `<text font-family="DejaVu Sans, Arial, sans-serif" font-size="34" fill="#e9edef">${tspans}</text></svg>`;
        const png = await sharp(Buffer.from(svg)).png().toBuffer();
        const sticker = await pngToSticker(png, pushname, 'Quote');
        await react(m, '✅');
        return conn.sendMessage(from, { sticker }, { quoted: mek });
    } catch (e) { return fail(reply, m, 'qc', e); }
});

cmd({
    pattern: 'egif',
    alias: ['emojigif', 'emojisticker'],
    react: '😀',
    desc: 'Convert emoji to animated sticker',
    category: 'convert',
    use: 'egif 😂',
    filename: __filename,
}, async (conn, mek, m, { from, q, reply }) => {
    const emoji = (q || '').trim().split(/\s+/)[0];
    if (!emoji) return reply('📌 Usage: .egif 😂');
    try {
        await react(m, '⏳');
        if (!sharp) throw new Error('image library unavailable on this host');
        // Twemoji artwork (free CDN) so the emoji renders on any host font set.
        const codepoints = [...emoji].map(c => c.codePointAt(0).toString(16)).filter(cp => cp !== 'fe0f').join('-');
        let emojiPng = null;
        try {
            const res = await axios.get(`https://cdn.jsdelivr.net/gh/twitter/twemoji@14.0.2/assets/72x72/${codepoints}.png`,
                { responseType: 'arraybuffer', timeout: 15000 });
            emojiPng = Buffer.from(res.data);
        } catch (_) {}
        const frames = [];
        for (let i = 0; i < 8; i++) {
            const scale = 300 + Math.round(Math.sin((i / 8) * Math.PI * 2) * 60);
            if (emojiPng) {
                const resized = await sharp(emojiPng).resize(scale, scale).png().toBuffer();
                frames.push(await sharp({ create: { width: 512, height: 512, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
                    .composite([{ input: resized, gravity: 'center' }]).png().toBuffer());
            } else {
                frames.push(await textCardPng({ text: emoji, bg: '#000000', color: '#ffffff', fontSize: scale / 2 }));
            }
        }
        const sticker = await framesToAnimatedSticker(frames, 8);
        await react(m, '✅');
        return conn.sendMessage(from, { sticker }, { quoted: mek });
    } catch (e) { return fail(reply, m, 'egif', e); }
});

cmd({
    pattern: 'take',
    alias: ['restick', 'grabsticker'],
    react: '🎭',
    desc: 'Quote a sticker and resend it with your packname and author',
    category: 'convert',
    use: 'take <pack> | <author> (reply to sticker)',
    filename: __filename,
}, async (conn, mek, m, { from, q, reply, pushname, quoted }) => {
    const src = quotedTarget(m, quoted);
    if (!src || mediaKind(src.type, src.mimetype) !== 'sticker') {
        return reply('📌 Reply to a sticker with .take\nOptional: .take MyPack | MyName');
    }
    try {
        const buffer = await src.download();
        if (!buffer?.length) throw new Error('could not download that sticker');
        const [packPart, authorPart] = String(q || '').split('|').map(s => (s || '').trim());
        let sticker = buffer;
        if (Sticker) {
            sticker = await new Sticker(buffer, {
                pack: packPart || pushname || 'Prince',
                author: authorPart || getBotName() || 'ᴘʀɪɴᴄᴇ ᴛᴇᴄʜ❤️',
                type: StickerTypes ? StickerTypes.FULL : undefined,
                quality: 80,
                background: 'transparent',
            }).toBuffer();
        }
        await react(m, '✅');
        return conn.sendMessage(from, { sticker }, { quoted: mek });
    } catch (e) { return fail(reply, m, 'take', e); }
});

cmd({
    pattern: 'saudio',
    alias: ['audiosticker', 'stikeraudio'],
    react: '🔊',
    desc: 'Create an audio sticker from a video',
    category: 'convert',
    use: 'saudio (reply to video)',
    filename: __filename,
}, async (conn, mek, m, { from, reply, quoted }) => {
    const src = quotedTarget(m, quoted);
    if (!src || mediaKind(src.type, src.mimetype) !== 'video') {
        return reply('📌 Reply to a *video* (max 10s) with .saudio');
    }
    try {
        await react(m, '⏳');
        const videoBuf = await src.download();
        if (!videoBuf?.length) throw new Error('could not download that video');
        const stickerBuffer = await mediaToAnimatedSticker(videoBuf, 'mp4');
        const ogg = await ffmpegBuffer(videoBuf, 'mp4', 'ogg', (inp, out) => [
            '-y', '-i', inp, '-t', '10', '-vn', '-c:a', 'libopus', '-b:a', '64k', '-ar', '48000', '-ac', '1', out,
        ]);
        // Real audio-sticker message when the Baileys fork supports it.
        if (prepareWAMessageMedia && conn.waUploadToServer && conn.relayMessage) {
            try {
                const preparedAudio = await prepareWAMessageMedia(
                    { audio: ogg, mimetype: 'audio/ogg; codecs=opus', ptt: true },
                    { upload: conn.waUploadToServer });
                preparedAudio.audioMessage.ptt = true;
                preparedAudio.audioMessage.mimetype = 'audio/ogg; codecs=opus';
                const preparedSticker = await prepareWAMessageMedia(
                    { sticker: stickerBuffer, isAnimated: true },
                    { upload: conn.waUploadToServer });
                preparedSticker.stickerMessage.isAnimated = true;
                preparedSticker.stickerMessage.audioMessage = preparedAudio.audioMessage;
                await conn.relayMessage(from, {
                    audioStickerMessage: { message: preparedSticker },
                    messageContextInfo: { messageSecret: crypto.randomBytes(32) },
                }, {});
                await react(m, '✅');
                return;
            } catch (e) {
                console.error('saudio audioSticker fallback:', e?.message || e);
            }
        }
        await conn.sendMessage(from, { sticker: stickerBuffer }, { quoted: mek });
        await conn.sendMessage(from, { audio: ogg, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quoted: mek });
        await react(m, '✅');
    } catch (e) { return fail(reply, m, 'saudio', e); }
});

async function searchStickerGifs(query, limit) {
    const slug = encodeURIComponent(`${query.trim().toLowerCase().replace(/\s+/g, '-')}-stickers`);
    const url = `https://tenor.com/search/${slug}`;
    const headers = {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml',
    };
    let html = '';
    let lastError;
    for (let attempt = 0; attempt < 2 && !html; attempt++) {
        try {
            if (typeof fetch === 'function') {
                const res = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
                if (!res.ok) throw new Error(`search returned ${res.status}`);
                html = await res.text();
            } else {
                const res = await axios.get(url, { timeout: 30000, headers });
                html = String(res.data);
            }
        } catch (e) { lastError = e; }
    }
    if (!html) throw lastError || new Error('sticker search unavailable');
    const urls = [...html.matchAll(/https:\/\/media\d*\.tenor\.com\/[^\s"'\\]+\.(?:gif|webp)/g)]
        .map(match => match[0]);
    return [...new Set(urls)].slice(0, limit);
}

async function stickerSearchHandler(conn, mek, m, { from, q, reply }, limit) {
    if (!q) return reply('📌 Usage: .stickersearch cat');
    try {
        await react(m, '⏳');
        const urls = await searchStickerGifs(q, limit);
        if (!urls.length) return reply(`❌ No stickers found for "${q.trim()}"`);
        let sent = 0;
        for (const url of urls) {
            try {
                const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 30000 });
                const sticker = await mediaToAnimatedSticker(Buffer.from(res.data), url.endsWith('.webp') ? 'webp' : 'gif');
                await conn.sendMessage(from, { sticker }, { quoted: mek });
                sent++;
            } catch (_) {}
        }
        if (!sent) throw new Error('stickers found but none could be converted');
        await react(m, '✅');
    } catch (e) { return fail(reply, m, 'stickersearch', e); }
}

cmd({
    pattern: 'stickersearch',
    alias: ['searchsticker', 'stickerpack'],
    react: '🔎',
    desc: 'Search stickers and send up to 5',
    category: 'convert',
    use: 'stickersearch <query>',
    filename: __filename,
}, async (conn, mek, m, ctx) => stickerSearchHandler(conn, mek, m, ctx, 5));

cmd({
    pattern: 'stickersearch2',
    alias: ['searchsticker2'],
    react: '🔎',
    desc: 'Search stickers and send the first result',
    category: 'convert',
    use: 'stickersearch2 <query>',
    filename: __filename,
}, async (conn, mek, m, ctx) => stickerSearchHandler(conn, mek, m, ctx, 1));

cmd({
    pattern: 'tgs2',
    alias: ['telesticker2', 'tgsfull'],
    react: '🎭',
    desc: 'Import Telegram sticker set incl. animated/video stickers',
    category: 'convert',
    use: 'tgs2 <t.me/addstickers/StickerSetName>',
    filename: __filename,
}, async (conn, mek, m, { from, q, reply, pushname }) => {
    if (!q || !q.includes('/addstickers/')) {
        return reply('📌 Provide a Telegram sticker link.\nExample: .tgs2 https://t.me/addstickers/Animals');
    }
    const token = config.TG_BOT_TOKEN || process.env.TG_BOT_TOKEN;
    if (!token) return reply('❌ TG_BOT_TOKEN is not configured on this bot.');
    try {
        await react(m, '⏳');
        const TG = `https://api.telegram.org/bot${token}`;
        const setName = q.split('/addstickers/')[1].split(/[\s?]/)[0];
        const setRes = await axios.get(`${TG}/getStickerSet?name=${encodeURIComponent(setName)}`, { timeout: 15000 });
        const set = setRes.data?.result;
        if (!set?.stickers?.length) return reply('❌ Could not find that sticker set.');
        const items = set.stickers.slice(0, 30);
        let sent = 0;
        let skipped = 0;
        for (const item of items) {
            try {
                if (item.is_animated) { skipped++; continue; } // .tgs Lottie needs a renderer
                const fileRes = await axios.get(`${TG}/getFile?file_id=${item.file_id}`, { timeout: 10000 });
                const filePath = fileRes.data?.result?.file_path;
                if (!filePath) { skipped++; continue; }
                const bufRes = await axios.get(`https://api.telegram.org/file/bot${token}/${filePath}`,
                    { responseType: 'arraybuffer', timeout: 20000 });
                const buffer = Buffer.from(bufRes.data);
                const sticker = item.is_video
                    ? await mediaToAnimatedSticker(buffer, 'webm')
                    : await pngToSticker(buffer, pushname, set.title || 'TelegramPack');
                await conn.sendMessage(from, { sticker }, { quoted: mek });
                sent++;
                await new Promise(r => setTimeout(r, 400));
            } catch (_) { skipped++; }
        }
        await react(m, sent ? '✅' : '❌');
        return reply(`✅ *${set.title || setName}* — ${sent} sticker(s) sent${skipped ? `, ${skipped} skipped` : ''}.`);
    } catch (e) { return fail(reply, m, 'tgs2', e); }
});

// ================================================================ UTILITY
cmd({
    pattern: 'scan',
    alias: ['scanqr', 'readqr', 'qrscan'],
    react: '📷',
    desc: 'Read QR code from quoted image',
    category: 'convert',
    use: 'scan (reply to QR image)',
    filename: __filename,
}, async (conn, mek, m, { from, reply, quoted }) => {
    const src = quotedTarget(m, quoted);
    if (!src || mediaKind(src.type, src.mimetype) !== 'image') {
        return reply('📌 Reply to a QR code image with .scan');
    }
    try {
        await react(m, '⏳');
        const buffer = await src.download();
        if (!buffer?.length) throw new Error('could not download that image');
        let body;
        const headers = {};
        if (typeof FormData !== 'undefined' && typeof Blob !== 'undefined') {
            body = new FormData();
            body.append('file', new Blob([buffer], { type: src.mimetype || 'image/jpeg' }), 'qr.jpg');
        } else {
            const FormDataPkg = require('form-data');
            body = new FormDataPkg();
            body.append('file', buffer, { filename: 'qr.jpg', contentType: src.mimetype || 'image/jpeg' });
            Object.assign(headers, body.getHeaders());
        }
        const res = await axios.post('https://api.qrserver.com/v1/read-qr-code/', body,
            { headers, timeout: 30000 });
        const data = res.data?.[0]?.symbol?.[0]?.data;
        if (!data) return reply('❌ No QR code found in that image.');
        await react(m, '✅');
        return reply(`📷 *QR code:*\n${data}\n\n${footer()}`);
    } catch (e) { return fail(reply, m, 'scan', e); }
});

cmd({
    pattern: 'walink',
    alias: ['whatsapplink', 'walinkgen'],
    react: '🔗',
    desc: 'Generate WhatsApp short link with message | number',
    category: 'other',
    use: 'walink <message> | <number>',
    filename: __filename,
}, async (conn, mek, m, { q, reply }) => {
    const parsed = parseWalink(q);
    if (!parsed) return reply('📌 Usage: .walink Hello | 2376xxxxxxx\nOr: .walink 2376xxxxxxx');
    await react(m, '✅');
    return reply(`🔗 *WhatsApp link:*\n${parsed.url}\n\n${footer()}`);
});

cmd({
    pattern: 'qrgenerator',
    alias: ['qrgen', 'makeqr'],
    react: '📸',
    desc: 'Generate QR code from text',
    category: 'convert',
    use: 'qrgenerator <text>',
    filename: __filename,
}, async (conn, mek, m, { from, q, reply }) => {
    if (!q) return reply('📌 Usage: .qrgenerator <text>');
    try {
        if (!QRCode) throw new Error('qrcode library unavailable on this host');
        const buffer = await QRCode.toBuffer(q.trim(), { width: 512, margin: 2 });
        await react(m, '✅');
        return conn.sendMessage(from, { image: buffer, caption: footer() }, { quoted: mek });
    } catch (e) { return fail(reply, m, 'qrgenerator', e); }
});

cmd({
    pattern: 'loop',
    alias: ['repeat'],
    react: '🔁',
    desc: 'Loop audio or video N times',
    category: 'convert',
    use: 'loop <times> (reply to audio/video)',
    filename: __filename,
}, async (conn, mek, m, { from, q, reply, quoted }) => {
    const src = quotedTarget(m, quoted);
    const kind = src && mediaKind(src.type, src.mimetype);
    if (kind !== 'audio' && kind !== 'video') return reply('📌 Reply to an audio or video.\nUsage: .loop 3');
    const loops = Math.min(Math.max(parseInt(q, 10) || 2, 2), 10);
    try {
        await react(m, '⏳');
        const buffer = await src.download();
        const ext = kind === 'video' ? 'mp4' : 'mp3';
        const out = await ffmpegBuffer(buffer, ext, ext, (inp, outPath) => [
            '-y', '-stream_loop', String(loops - 1), '-i', inp, '-c', 'copy', outPath,
        ]);
        await react(m, '✅');
        return conn.sendMessage(from, kind === 'video'
            ? { video: out, mimetype: 'video/mp4', caption: footer() }
            : { audio: out, mimetype: 'audio/mpeg' }, { quoted: mek });
    } catch (e) { return fail(reply, m, 'loop', e); }
});

cmd({
    pattern: 'slideshow',
    alias: ['imgewaudio', 'imagewithaudio', 'imgaudio'],
    react: '🎬',
    desc: 'Convert quoted image to video with audio (provide audio URL)',
    category: 'convert',
    use: 'slideshow <audio url> (reply to image)',
    filename: __filename,
}, async (conn, mek, m, { from, q, reply, quoted }) => {
    const src = quotedTarget(m, quoted);
    if (!src || mediaKind(src.type, src.mimetype) !== 'image') {
        return reply('📌 Reply to an *image* and provide an audio URL.\nExample: .slideshow https://example.com/song.mp3');
    }
    const audioUrl = (q || '').trim().split(/\s+/).find(part => /^https?:\/\//i.test(part));
    if (!audioUrl) return reply('🎵 Please provide a valid audio URL.');
    const id = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const imgPath = path.join(os.tmpdir(), `su_slide_${id}.jpg`);
    const audioPath = path.join(os.tmpdir(), `su_slide_${id}.audio`);
    const outPath = path.join(os.tmpdir(), `su_slide_${id}.mp4`);
    try {
        await react(m, '⏳');
        const imageBuffer = await src.download();
        const resized = sharp
            ? await sharp(imageBuffer).resize({ width: 640, withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer()
            : imageBuffer;
        fs.writeFileSync(imgPath, resized);
        const audioRes = await axios.get(audioUrl, { responseType: 'arraybuffer', timeout: 60000, maxContentLength: 30 * 1024 * 1024 });
        fs.writeFileSync(audioPath, Buffer.from(audioRes.data));
        await runFfmpeg(['-y', '-loop', '1', '-i', imgPath, '-i', audioPath,
            '-c:v', 'libx264', '-c:a', 'aac', '-vf', 'format=yuv420p,scale=trunc(iw/2)*2:trunc(ih/2)*2',
            '-shortest', '-preset', 'ultrafast', '-crf', '30', '-movflags', '+faststart', outPath]);
        const video = fs.readFileSync(outPath);
        await react(m, '✅');
        return conn.sendMessage(from, { video, mimetype: 'video/mp4', caption: footer() }, { quoted: mek });
    } catch (e) { return fail(reply, m, 'slideshow', e); }
    finally {
        for (const p of [imgPath, audioPath, outPath]) { try { fs.unlinkSync(p); } catch (_) {} }
    }
});

async function convertAudioHandler(conn, mek, m, { from, reply, quoted }, format) {
    const src = quotedTarget(m, quoted);
    const kind = src && mediaKind(src.type, src.mimetype);
    if (kind !== 'audio' && kind !== 'video') {
        return reply(`📌 Reply to an audio or video with .to${format}`);
    }
    try {
        await react(m, '⏳');
        const buffer = await src.download();
        const inExt = kind === 'video' ? 'mp4' : 'audio';
        const args = format === 'mp3'
            ? (inp, out) => ['-y', '-i', inp, '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', out]
            : (inp, out) => ['-y', '-i', inp, '-vn', '-c:a', 'aac', '-b:a', '192k', out];
        const out = await ffmpegBuffer(buffer, inExt, format, args);
        await react(m, '✅');
        return conn.sendMessage(from, {
            audio: out,
            mimetype: format === 'mp3' ? 'audio/mpeg' : 'audio/mp4',
            fileName: `audio.${format}`,
        }, { quoted: mek });
    } catch (e) { return fail(reply, m, `to${format}`, e); }
}

cmd({
    pattern: 'tomp3',
    alias: ['mp3convert'],
    react: '🎵',
    desc: 'Convert quoted audio or video to MP3',
    category: 'convert',
    use: 'tomp3 (reply to audio/video)',
    filename: __filename,
}, async (conn, mek, m, ctx) => convertAudioHandler(conn, mek, m, ctx, 'mp3'));

cmd({
    pattern: 'tom4a',
    alias: ['m4aconvert'],
    react: '🎵',
    desc: 'Send quoted audio or video as M4A',
    category: 'convert',
    use: 'tom4a (reply to audio/video)',
    filename: __filename,
}, async (conn, mek, m, ctx) => convertAudioHandler(conn, mek, m, ctx, 'm4a'));

cmd({
    pattern: 'toaudio',
    alias: ['extractaudio'],
    react: '🎧',
    desc: 'Extract audio from quoted video or resend audio',
    category: 'convert',
    use: 'toaudio (reply to video/audio)',
    filename: __filename,
}, async (conn, mek, m, ctx) => convertAudioHandler(conn, mek, m, ctx, 'mp3'));

cmd({
    pattern: 'imgsize',
    alias: ['imagesize', 'dimensions'],
    react: '📐',
    desc: 'Get dimensions of quoted image',
    category: 'convert',
    use: 'imgsize (reply to image)',
    filename: __filename,
}, async (conn, mek, m, { reply, quoted }) => {
    const src = quotedTarget(m, quoted);
    if (!src || mediaKind(src.type, src.mimetype) !== 'image') return reply('📌 Reply to an image with .imgsize');
    try {
        if (!sharp) throw new Error('image library unavailable on this host');
        const buffer = await src.download();
        const meta = await sharp(buffer).metadata();
        await react(m, '✅');
        return reply(`📐 *Image size:* ${meta.width}×${meta.height}\nFormat: ${meta.format || 'unknown'}\n\n${footer()}`);
    } catch (e) { return fail(reply, m, 'imgsize', e); }
});

cmd({
    pattern: 'resize',
    alias: ['resizeimg', 'imageresize'],
    react: '📐',
    desc: 'Resize quoted image (e.g. .resize 300x250)',
    category: 'convert',
    use: 'resize <width>x<height> (reply to image)',
    filename: __filename,
}, async (conn, mek, m, { from, q, reply, quoted }) => {
    const size = parseResize(q);
    if (!size) return reply('📌 Usage: .resize 300x250 (reply to an image)');
    const src = quotedTarget(m, quoted);
    if (!src || mediaKind(src.type, src.mimetype) !== 'image') return reply('📌 Reply to an image with .resize 300x250');
    try {
        if (!sharp) throw new Error('image library unavailable on this host');
        const buffer = await src.download();
        const out = await sharp(buffer).resize(size.width, size.height, { fit: 'fill' }).jpeg({ quality: 90 }).toBuffer();
        await react(m, '✅');
        return conn.sendMessage(from, { image: out, caption: footer() }, { quoted: mek });
    } catch (e) { return fail(reply, m, 'resize', e); }
});

cmd({
    pattern: 'watermark',
    alias: ['addwatermark', 'wm'],
    react: '💧',
    desc: 'Add text watermark to quoted image',
    category: 'convert',
    use: 'watermark <text> (reply to image)',
    filename: __filename,
}, async (conn, mek, m, { from, q, reply, quoted }) => {
    if (!q) return reply('📌 Usage: .watermark Prince (reply to an image)');
    const src = quotedTarget(m, quoted);
    if (!src || mediaKind(src.type, src.mimetype) !== 'image') return reply('📌 Reply to an image with .watermark <text>');
    try {
        if (!sharp) throw new Error('image library unavailable on this host');
        const buffer = await src.download();
        const meta = await sharp(buffer).metadata();
        const width = meta.width || 512;
        const height = meta.height || 512;
        const fontSize = Math.max(18, Math.round(width / 18));
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
            `<text x="${width - 16}" y="${height - 16}" font-family="DejaVu Sans, Arial, sans-serif" ` +
            `font-size="${fontSize}" font-weight="bold" fill="rgba(255,255,255,0.75)" ` +
            `stroke="rgba(0,0,0,0.45)" stroke-width="1" text-anchor="end">${escapeXml(q.trim().slice(0, 60))}</text></svg>`;
        const out = await sharp(buffer).composite([{ input: Buffer.from(svg) }]).jpeg({ quality: 90 }).toBuffer();
        await react(m, '✅');
        return conn.sendMessage(from, { image: out, caption: footer() }, { quoted: mek });
    } catch (e) { return fail(reply, m, 'watermark', e); }
});

cmd({
    pattern: 'trim',
    alias: ['trimmedia', 'cut'],
    react: '✂️',
    desc: 'Trim quoted audio or video (e.g. .trim 0:10 0:30)',
    category: 'convert',
    use: 'trim <start> <end> (reply to audio/video)',
    filename: __filename,
}, async (conn, mek, m, { from, q, reply, quoted }) => {
    const parsed = parseTrim(q);
    if (!parsed) return reply('📌 Usage: .trim 0:10 0:30 (reply to audio/video)');
    const src = quotedTarget(m, quoted);
    const kind = src && mediaKind(src.type, src.mimetype);
    if (kind !== 'audio' && kind !== 'video') return reply('📌 Reply to an audio or video with .trim 0:10 0:30');
    try {
        await react(m, '⏳');
        const buffer = await src.download();
        const ext = kind === 'video' ? 'mp4' : 'mp3';
        const out = await ffmpegBuffer(buffer, ext, ext, (inp, outPath) => [
            '-y', '-ss', String(parsed.start), '-i', inp, '-t', String(parsed.duration),
            ...(kind === 'video' ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac'] : ['-c:a', 'libmp3lame', '-b:a', '192k']),
            outPath,
        ]);
        await react(m, '✅');
        return conn.sendMessage(from, kind === 'video'
            ? { video: out, mimetype: 'video/mp4', caption: footer() }
            : { audio: out, mimetype: 'audio/mpeg' }, { quoted: mek });
    } catch (e) { return fail(reply, m, 'trim', e); }
});

cmd({
    pattern: 'volume',
    alias: ['vol', 'setvolume'],
    react: '🔊',
    desc: 'Adjust volume of quoted audio or video (e.g. .volume 1.5)',
    category: 'convert',
    use: 'volume <0.1-10> (reply to audio/video)',
    filename: __filename,
}, async (conn, mek, m, { from, q, reply, quoted }) => {
    const value = parseVolume(q);
    if (value === null) return reply('📌 Usage: .volume 1.5 (reply to audio/video, 0.1–10)');
    const src = quotedTarget(m, quoted);
    const kind = src && mediaKind(src.type, src.mimetype);
    if (kind !== 'audio' && kind !== 'video') return reply('📌 Reply to an audio or video with .volume 1.5');
    try {
        await react(m, '⏳');
        const buffer = await src.download();
        const ext = kind === 'video' ? 'mp4' : 'mp3';
        const out = await ffmpegBuffer(buffer, ext, ext, (inp, outPath) => [
            '-y', '-i', inp, '-filter:a', `volume=${value}`,
            ...(kind === 'video' ? ['-c:v', 'copy', '-c:a', 'aac'] : ['-c:a', 'libmp3lame', '-b:a', '192k']),
            outPath,
        ]);
        await react(m, '✅');
        return conn.sendMessage(from, kind === 'video'
            ? { video: out, mimetype: 'video/mp4', caption: footer() }
            : { audio: out, mimetype: 'audio/mpeg' }, { quoted: mek });
    } catch (e) { return fail(reply, m, 'volume', e); }
});

cmd({
    pattern: 'toimg',
    alias: ['stickertoimg', 'toimage2'],
    react: '🖼️',
    desc: 'Convert quoted sticker to image or video if animated',
    category: 'convert',
    use: 'toimg (reply to sticker)',
    filename: __filename,
}, async (conn, mek, m, { from, reply, quoted }) => {
    const src = quotedTarget(m, quoted);
    if (!src || mediaKind(src.type, src.mimetype) !== 'sticker') return reply('📌 Reply to a sticker with .toimg');
    try {
        const buffer = await src.download();
        if (!buffer?.length) throw new Error('could not download that sticker');
        const isAnimated = buffer.includes(Buffer.from('ANIM'));
        await react(m, '✅');
        if (isAnimated) {
            const video = await ffmpegBuffer(buffer, 'webp', 'mp4', (inp, out) => [
                '-y', '-i', inp, '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
                '-c:v', 'libx264', '-preset', 'ultrafast', '-an', out,
            ]);
            return conn.sendMessage(from, { video, mimetype: 'video/mp4', caption: footer() }, { quoted: mek });
        }
        if (!sharp) throw new Error('image library unavailable on this host');
        const image = await sharp(buffer).png().toBuffer();
        return conn.sendMessage(from, { image, caption: footer() }, { quoted: mek });
    } catch (e) { return fail(reply, m, 'toimg', e); }
});

cmd({
    pattern: 'amplify',
    alias: ['replaceaudio', 'mergeaudio'],
    react: '🎚️',
    desc: "Replace quoted video's audio with a new audio URL",
    category: 'convert',
    use: 'amplify <audio url> (reply to video)',
    filename: __filename,
}, async (conn, mek, m, { from, q, reply, quoted }) => {
    const src = quotedTarget(m, quoted);
    if (!src || mediaKind(src.type, src.mimetype) !== 'video') {
        return reply('📌 Reply to a video with .amplify <audio url>');
    }
    const audioUrl = (q || '').trim().split(/\s+/).find(part => /^https?:\/\//i.test(part));
    if (!audioUrl) return reply('🎵 Please provide a valid audio URL.');
    const id = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const videoPath = path.join(os.tmpdir(), `su_amp_${id}.mp4`);
    const audioPath = path.join(os.tmpdir(), `su_amp_${id}.audio`);
    const outPath = path.join(os.tmpdir(), `su_amp_${id}_out.mp4`);
    try {
        await react(m, '⏳');
        fs.writeFileSync(videoPath, await src.download());
        const audioRes = await axios.get(audioUrl, { responseType: 'arraybuffer', timeout: 60000, maxContentLength: 30 * 1024 * 1024 });
        fs.writeFileSync(audioPath, Buffer.from(audioRes.data));
        await runFfmpeg(['-y', '-i', videoPath, '-i', audioPath,
            '-c:v', 'copy', '-map', '0:v:0', '-map', '1:a:0', '-c:a', 'aac', '-shortest', outPath]);
        const video = fs.readFileSync(outPath);
        await react(m, '✅');
        return conn.sendMessage(from, { video, mimetype: 'video/mp4', caption: footer() }, { quoted: mek });
    } catch (e) { return fail(reply, m, 'amplify', e); }
    finally {
        for (const p of [videoPath, audioPath, outPath]) { try { fs.unlinkSync(p); } catch (_) {} }
    }
});

module.exports = {
    parseWalink, parseTrim, parseResize, parseVolume, parseTimecode,
    parseBrat, wrapText, escapeXml, textCardPng, animatedTextSticker,
    framesToAnimatedSticker, mediaToAnimatedSticker, searchStickerGifs,
};
