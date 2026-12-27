'use strict';
// Anti-call video mode.
//
// Plain Baileys (and the keithbaileys fork this bot ships) can only
// detect an incoming call and reject it: sock.rejectCall() is the whole
// call API, there is no accept and no media path. Answering a call and
// playing a clip inside it needs a VoIP stack — baileys-voip (official
// Baileys, Dec 2026) does exactly that: offer.accept({ video: true })
// plus audio/video players fed from a file. It wants baileys >= 7.2 as
// a peer (on older sockets it listens to CB:call instead of the
// setCallStanzaHandler hook), node-datachannel for the media relay and
// an ffmpeg with libx264.
//
// Those are heavy/native, so they are NOT core dependencies: they are
// installed on demand the first time the owner turns anticall video on,
// and every failure path falls back to reject + send the saved clip as
// a normal video message. The bot never claims in-call playback unless
// the VoIP manager actually loaded on this socket.
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const CLIP_DIR_NAME = '.prince-anticall';
const MAX_CLIP_BYTES = 64 * 1024 * 1024;
const MAX_CLIP_SECONDS = 300;
const VOIP_PACKAGES = ['baileys@^7.3.0', 'baileys-voip@0.1.3', 'node-datachannel'];

function clipPaths(rootDir) {
    const dir = path.join(rootDir || path.join(__dirname, '..'), CLIP_DIR_NAME);
    return { dir, clip: path.join(dir, 'clip.mp4'), meta: path.join(dir, 'clip.json') };
}

function orientationOf(width, height) {
    if (!width || !height) return 'video';
    if (height > width) return 'portrait';
    if (width > height) return 'landscape';
    return 'square';
}

function normalizeMeta(meta = {}) {
    const width = Math.round(Number(meta.width) || 0);
    const height = Math.round(Number(meta.height) || 0);
    const seconds = Math.round(Number(meta.seconds ?? meta.duration) || 0);
    return {
        width, height, seconds,
        orientation: orientationOf(width, height),
        mimetype: meta.mimetype || 'video/mp4',
    };
}

// Parse `ffmpeg -i file` stderr (no ffprobe in ffmpeg-static builds).
function parseFfmpegProbe(stderr) {
    const text = String(stderr || '');
    const dur = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    const seconds = dur
        ? Math.round(Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]))
        : 0;
    const vid = text.match(/Video:[^\n]*?(\d{2,5})x(\d{2,5})/);
    let width = vid ? Number(vid[1]) : 0;
    let height = vid ? Number(vid[2]) : 0;
    const rot = text.match(/rotation of (-?\d+) degrees/i);
    if (rot && Math.abs(Number(rot[1])) % 180 === 90) [width, height] = [height, width];
    return normalizeMeta({ width, height, seconds, hasAudio: /Audio:/.test(text) });
}

function findFfmpeg() {
    try {
        const staticPath = require('ffmpeg-static');
        if (staticPath && fs.existsSync(staticPath)) return staticPath;
    } catch (_) {}
    return 'ffmpeg';
}

function probeClipFile(file, spawnImpl = spawnSync) {
    try {
        const res = spawnImpl(findFfmpeg(), ['-hide_banner', '-i', file], {
            encoding: 'utf8', timeout: 30000,
        });
        return parseFfmpegProbe(`${res.stderr || ''}\n${res.stdout || ''}`);
    } catch (_) {
        return normalizeMeta({});
    }
}

function saveClip(buffer, metaHint = {}, rootDir) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('empty video');
    if (buffer.length > MAX_CLIP_BYTES) throw new Error('video is over 64MB');
    const paths = clipPaths(rootDir);
    fs.mkdirSync(paths.dir, { recursive: true });
    const tmp = `${paths.clip}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, buffer);
    // WhatsApp videoMessage metadata (seconds/width/height) is usually
    // present; ffmpeg probe fills whatever is missing.
    let meta = normalizeMeta(metaHint);
    if (!meta.seconds || !meta.width || !meta.height) {
        const probed = probeClipFile(tmp);
        meta = normalizeMeta({
            width: meta.width || probed.width,
            height: meta.height || probed.height,
            seconds: meta.seconds || probed.seconds,
            mimetype: metaHint.mimetype,
        });
    }
    if (meta.seconds > MAX_CLIP_SECONDS) {
        try { fs.unlinkSync(tmp); } catch (_) {}
        throw new Error(`video is over ${MAX_CLIP_SECONDS}s`);
    }
    fs.renameSync(tmp, paths.clip);
    const saved = { ...meta, bytes: buffer.length, savedAt: new Date().toISOString() };
    fs.writeFileSync(paths.meta, JSON.stringify(saved, null, 2));
    return saved;
}

function loadClip(rootDir) {
    const paths = clipPaths(rootDir);
    try {
        if (!fs.existsSync(paths.clip)) return null;
        const meta = normalizeMeta(JSON.parse(fs.readFileSync(paths.meta, 'utf8')));
        return { ...meta, path: paths.clip, bytes: fs.statSync(paths.clip).size };
    } catch (_) {
        return null;
    }
}

function clipSummary(input) {
    const meta = normalizeMeta(input);
    const parts = [];
    if (meta.seconds) parts.push(`${meta.seconds}s`);
    if (meta.width && meta.height) parts.push(`${meta.orientation} ${meta.width}x${meta.height}`);
    return parts.length ? ` (${parts.join(', ')})` : '';
}

// The exact confirmation style the owner asked for. The second sentence
// only promises in-call playback when the VoIP stack really loaded.
function formatVideoOn(meta, voipAvailable) {
    const head = `✅ Anti-Call *video ON* — auto-detected video, clip saved${clipSummary(meta)}. `;
    return head + (voipAvailable
        ? 'Incoming video calls will be answered and play it inside the call.'
        : 'Incoming video calls will be rejected and this clip sent instead — in-call playback could not load on this host/Baileys, so the clip is delivered as a video message.');
}

function parseAnticallArgs(q) {
    const words = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return { kind: 'status' };
    if (words[0] === 'video') {
        if (words[1] === 'off') return { kind: 'video-off' };
        return { kind: 'video-on' }; // "video", "video on", reply-to-video
    }
    if (words[0] === 'on') return { kind: 'on' };
    if (words[0] === 'off') return { kind: 'off' };
    if (words[0] === 'status') return { kind: 'status' };
    return { kind: 'help' };
}

function isOn(config, key) {
    return String(config?.[key] ?? '').toLowerCase() === 'true';
}

// Even dimensions, capped, aspect preserved — baileys-voip requires
// positive even width/height for createVideoResource.
function callVideoSize(meta, cap = 640) {
    let { width, height } = normalizeMeta(meta);
    if (!width || !height) { width = 360; height = 640; }
    const scale = Math.min(1, cap / Math.max(width, height));
    const even = (n) => Math.max(2, Math.round(n * scale / 2) * 2);
    return { width: even(width), height: even(height) };
}

// ── VoIP (optional, lazy) ────────────────────────────────────────────
const voipStateByConn = new WeakMap();

function defaultLoadVoip() {
    return require('baileys-voip');
}

function installVoipDeps(rootDir, spawnImpl = spawnSync) {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const res = spawnImpl(npm, ['install', '--no-audit', '--no-fund', ...VOIP_PACKAGES], {
        cwd: rootDir || path.join(__dirname, '..'),
        stdio: 'inherit',
        timeout: 10 * 60 * 1000,
    });
    return !res.error && res.status === 0;
}

// Create the call manager for this socket if baileys-voip can load.
// Returns { active, reason }. Safe to call repeatedly.
function ensureVoip(conn, config, options = {}) {
    const existing = voipStateByConn.get(conn);
    if (existing?.active) return existing;
    if (existing && !options.loadVoip) return existing;
    // Inactive cached state + explicit loader = retry (e.g. just installed).
    const log = options.log || console.log;
    let voip;
    try {
        voip = (options.loadVoip || defaultLoadVoip)();
    } catch (e) {
        const state = { active: false, reason: `baileys-voip not installed (${e.code || e.message})` };
        voipStateByConn.set(conn, state);
        return state;
    }
    try {
        if (!process.env.FFMPEG_PATH) {
            const ff = findFfmpeg();
            if (ff !== 'ffmpeg') process.env.FFMPEG_PATH = ff;
        }
        const manager = voip.createCallManager(conn);
        const state = { active: true, manager, voip };
        voipStateByConn.set(conn, state);
        manager.on('error', (e) => log('[anticall] voip error:', e?.message || e));
        manager.on('incoming', (offer) => {
            handleVoipIncoming(offer, config, { ...options, voip }).catch((e) =>
                log('[anticall] voip incoming failed:', e?.message || e));
        });
        log('[anticall] baileys-voip call manager active');
        return state;
    } catch (e) {
        const state = { active: false, reason: `baileys-voip failed to start: ${e.message}` };
        voipStateByConn.set(conn, state);
        return state;
    }
}

function voipActive(conn) {
    return !!voipStateByConn.get(conn)?.active;
}

async function handleVoipIncoming(offer, config, options = {}) {
    const voip = options.voip;
    const clip = (options.loadClip || loadClip)(options.rootDir);
    const videoMode = isOn(config, 'ANTI_CALL') && isOn(config, 'ANTI_CALL_VIDEO')
        && offer.isVideo && !offer.isGroup && clip;
    if (!videoMode) {
        if (isOn(config, 'ANTI_CALL')) await offer.reject().catch(() => {});
        return { action: isOn(config, 'ANTI_CALL') ? 'rejected' : 'ignored' };
    }
    const call = await offer.accept({ video: true, fps: 15 });
    const size = callVideoSize(clip);
    const videoPlayer = voip.createVideoPlayer();
    const audioPlayer = voip.createAudioPlayer();
    call.subscribe(videoPlayer);
    call.subscribe(audioPlayer);
    // Start resources before Active so media is ready when relay opens;
    // players only send while the call is connected.
    videoPlayer.play(voip.createVideoResource(clip.path, { ...size, fps: 15 }));
    try { audioPlayer.play(voip.createAudioResource(clip.path)); } catch (_) { /* silent clip */ }
    const hangupMs = Math.max(5000, (clip.seconds || 30) * 1000 + 2000);
    const timer = setTimeout(() => { try { call.hangup(); } catch (_) {} }, hangupMs);
    if (timer.unref) timer.unref();
    return { action: 'answered-video', size };
}

// ── Fallback: reject + send clip ─────────────────────────────────────
async function handleCallEvent(conn, call, config, options = {}) {
    if (!call || call.status !== 'offer') return { action: 'ignored' };
    if (!isOn(config, 'ANTI_CALL')) return { action: 'ignored' };
    const callerJid = call.from || call.chatId;
    const isVideo = !!call.isVideo;
    const isGroup = !!call.isGroup;
    const clip = (options.loadClip || loadClip)(options.rootDir);
    const videoMode = isOn(config, 'ANTI_CALL_VIDEO') && isVideo && !isGroup && clip;

    await conn.rejectCall(call.id, callerJid).catch(() => {});

    if (String(config.ANTI_CALL_ACTION || '').toLowerCase() === 'block'
        && callerJid && typeof conn.updateBlockStatus === 'function') {
        await conn.updateBlockStatus(callerJid, 'block').catch(() => {});
    }

    if (videoMode) {
        try {
            await conn.sendMessage(callerJid, {
                video: fs.readFileSync(clip.path),
                mimetype: clip.mimetype || 'video/mp4',
                caption: '📞 *Anti-Call*\nVideo calls are not accepted here.',
            });
            return { action: 'rejected-sent-clip' };
        } catch (_) { /* fall through to text */ }
    }
    await conn.sendMessage(callerJid, {
        text: `📞 *Call Rejected*\n\n⚠️ *Anti-call protection is active*\n🚫 Your call has been automatically rejected\n📞 Type: ${isGroup ? 'Group' : 'Individual'} ${isVideo ? 'Video' : 'Audio'}\n⏰ Time: ${new Date().toLocaleString()}\n\n_This is an automated message_`,
    }).catch(() => {});
    return { action: 'rejected' };
}

module.exports = {
    CLIP_DIR_NAME, MAX_CLIP_BYTES, MAX_CLIP_SECONDS, VOIP_PACKAGES,
    clipPaths, orientationOf, normalizeMeta, parseFfmpegProbe, probeClipFile,
    saveClip, loadClip, clipSummary, formatVideoOn, parseAnticallArgs,
    isOn, callVideoSize, ensureVoip, voipActive, installVoipDeps,
    handleVoipIncoming, handleCallEvent,
};
