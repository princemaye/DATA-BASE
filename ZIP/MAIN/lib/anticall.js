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
// installed on demand the first time the owner turns anticall video on.
// Every failure path is silent for the caller: reject (or ignore) and
// send NOTHING back — no clip, no "calls not accepted" message, even
// if the caller hangs up first. Diagnostics stay owner-side only
// (`anticall status` / logs). The bot never claims in-call playback
// unless the VoIP manager actually loaded on this socket.
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const CLIP_DIR_NAME = '.prince-anticall';
const MAX_CLIP_BYTES = 64 * 1024 * 1024;
// No short cap: call length follows clip length exactly (30s clip =
// 30s call, 1h clip = 1h call). The ceiling is storage: clips are
// persisted in the bot database (see DB section), so the optimized
// file must fit MAX_DB_BYTES. Audio at 40kbit/s fits ~1h; video
// bitrate adapts down for long clips to fit.
const MAX_CLIP_SECONDS = 3600;
const MAX_DB_BYTES = 24 * 1024 * 1024;
const DB_CHUNK_CHARS = 512 * 1024;
const VOIP_PACKAGES = ['baileys@^7.3.0', 'baileys-voip@0.1.3', 'node-datachannel@^0.33.6'];
// Call-friendly encode profile. baileys-voip's createVideoResource
// otherwise re-encodes LIVE during the call with two ffmpeg processes
// (decode to raw + libx264) plus a third for audio — on a small dyno
// that starves the relay and the caller sees stutter / audio-only.
// So the clip is transcoded ONCE when saved (or on first status /
// startup after an update) to this profile, and the call plays the
// pre-encoded Annex-B H.264 + raw PCM straight through: zero ffmpeg
// processes while the call is up.
const CALL_VIDEO = {
    fps: 15,
    bitrate: 450_000, // ~450 kbit/s video: smooth on weak uplinks
    keyframeInterval: 15, // IDR every 1s: fast picture recovery
    maxWidth: 360,
    maxHeight: 640,
};
const OPTIMIZE_VERSION = 1;
// Answer speed: the caller sits on "connecting" until the accept
// stanza + relay media path complete, so every second spent dialing
// is a second of connecting. This bot logs in with an Android
// identity (index.js Browsers.android), and Android-identity relays
// carry no auth_token — the node-datachannel dialer can NEVER open
// on them and only fails at its full timeout. Dialing it first (the
// old order) therefore burned the whole relay timeout + retry delay
// on EVERY call before UDP connected instantly. UDP (the transport
// the official apps use) is now primary, the alternate is hedged in
// after RELAY_HEDGE_MS instead of after a full timeout, and whichever
// transport wins a call is promoted to primary for the next one.
const RELAY_TIMEOUT_MS = 8000;
const RELAY_HEDGE_MS = 1200;
const ACCEPT_TIMEOUT_MS = 20000;

function clipPaths(rootDir) {
    const dir = path.join(rootDir || path.join(__dirname, '..'), CLIP_DIR_NAME);
    return {
        dir,
        clip: path.join(dir, 'clip.mp4'),
        meta: path.join(dir, 'clip.json'),
        h264: path.join(dir, 'clip.h264'), // Annex-B passthrough for the call
        pcm: path.join(dir, 'clip.pcm'), // s16le mono 16 kHz raw audio
        audio: path.join(dir, 'audio.m4a'), // optimized audio-call clip
        audioMeta: path.join(dir, 'audio.json'),
        audioPcm: path.join(dir, 'audio.pcm'),
    };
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
        throw new Error(`video is over ${Math.round(MAX_CLIP_SECONDS / 60)} minutes`);
    }
    fs.renameSync(tmp, paths.clip);
    // A new clip invalidates any pre-encoded call files from the old one.
    for (const stale of [paths.h264, paths.pcm]) {
        try { fs.unlinkSync(stale); } catch (_) {}
    }
    const saved = { ...meta, bytes: buffer.length, savedAt: new Date().toISOString() };
    fs.writeFileSync(paths.meta, JSON.stringify(saved, null, 2));
    return saved;
}

function loadClip(rootDir) {
    const paths = clipPaths(rootDir);
    try {
        if (!fs.existsSync(paths.clip)) return null;
        const raw = JSON.parse(fs.readFileSync(paths.meta, 'utf8'));
        const meta = normalizeMeta(raw);
        const optimized = raw.optimized?.version === OPTIMIZE_VERSION
            && fs.existsSync(paths.h264) && fs.statSync(paths.h264).size > 0
            ? raw.optimized : null;
        return {
            ...meta,
            path: paths.clip,
            bytes: fs.statSync(paths.clip).size,
            savedAt: raw.savedAt,
            optimized,
            h264Path: optimized ? paths.h264 : null,
            pcmPath: optimized && fs.existsSync(paths.pcm) && fs.statSync(paths.pcm).size > 0
                ? paths.pcm : null,
            optimizeError: raw.optimizeError || null,
        };
    } catch (_) {
        return null;
    }
}

// Run ffmpeg async (never blocks the bot), capturing the tail of
// stderr for the failure reason.
function runFfmpeg(args, options = {}) {
    return new Promise((resolve) => {
        let child;
        try {
            child = (options.spawnImpl || spawn)(findFfmpeg(), args, { stdio: ['ignore', 'ignore', 'pipe'] });
        } catch (e) {
            return resolve({ ok: false, code: null, tail: shortError(e) });
        }
        let err = '';
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} },
            options.timeoutMs || 10 * 60 * 1000);
        if (timer.unref) timer.unref();
        child.stderr?.on('data', (d) => { err = (err + d).slice(-3000); });
        child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, code: null, tail: shortError(e) }); });
        child.on('close', (code) => {
            clearTimeout(timer);
            resolve({ ok: code === 0, code, tail: err.trim().split('\n').slice(-4).join(' ') });
        });
    });
}

// Transcode the saved clip once to the call profile and derive the
// passthrough files the call actually plays:
//   clip.mp4  optimized MP4 (source of truth for in-call playback)
//   clip.h264 Annex-B Constrained Baseline, IDR every 1s, SPS/PPS
//             repeated — fed to baileys-voip as VideoStreamType.H264
//   clip.pcm  s16le mono 16 kHz — fed as StreamType.Raw
// Neither needs ffmpeg during the call. Failure keeps the raw clip
// (live re-encode path still works, just heavier) and records why.
const optimizeInFlight = new Map(); // dir -> Promise
async function ensureOptimizedClip(rootDir, options = {}) {
    const paths = clipPaths(rootDir);
    const clip = (options.loadClip || loadClip)(rootDir);
    if (!clip) return null;
    if (clip.optimized && !options.force) return clip;
    if (optimizeInFlight.has(paths.dir)) return optimizeInFlight.get(paths.dir);
    const log = options.log || console.log;
    const attempt = (async () => {
        const stamp = `${process.pid}-${Date.now()}`;
        const tmpMp4 = path.join(paths.dir, `clip.opt-${stamp}.mp4`);
        const tmpH264 = path.join(paths.dir, `clip.opt-${stamp}.h264`);
        const tmpPcm = path.join(paths.dir, `clip.opt-${stamp}.pcm`);
        const cleanup = () => {
            for (const f of [tmpMp4, tmpH264, tmpPcm]) { try { fs.unlinkSync(f); } catch (_) {} }
        };
        try {
            const size = callVideoSize(clip);
            // Long clips: lower bitrate so optimized file fits DB.
            const fitBitrate = clip.seconds > 0
                ? Math.floor((MAX_DB_BYTES * 0.92 * 8) / clip.seconds) - 64000
                : CALL_VIDEO.bitrate;
            const videoBitrate = Math.max(120000, Math.min(CALL_VIDEO.bitrate, fitBitrate));
            const vf = `scale=w='min(${CALL_VIDEO.maxWidth},iw)':h='min(${CALL_VIDEO.maxHeight},ih)'`
                + `:force_original_aspect_ratio=decrease:force_divisible_by=2,fps=${CALL_VIDEO.fps},format=yuv420p`;
            const enc = await runFfmpeg([
                '-hide_banner', '-loglevel', 'error', '-y', '-i', paths.clip,
                '-map', '0:v:0', '-map', '0:a?',
                '-vf', vf,
                '-c:v', 'libx264', '-profile:v', 'baseline', '-level:v', '3.1',
                '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
                '-b:v', String(videoBitrate),
                '-maxrate', String(videoBitrate),
                '-bufsize', String(Math.round(videoBitrate / 2)),
                '-g', String(CALL_VIDEO.keyframeInterval),
                '-keyint_min', String(CALL_VIDEO.keyframeInterval),
                '-sc_threshold', '0', '-bf', '0',
                '-x264-params', 'repeat-headers=1',
                '-bsf:v', 'h264_metadata=aud=insert',
                '-c:a', 'aac', '-ac', '1', '-ar', '48000', '-b:a', '64k',
                '-movflags', '+faststart',
                tmpMp4,
            ], options);
            if (!enc.ok) throw new Error(`transcode failed (${enc.code}): ${enc.tail}`);
            // Cheap stream copies out of the optimized MP4 — no second encode.
            const h264 = await runFfmpeg([
                '-hide_banner', '-loglevel', 'error', '-y', '-i', tmpMp4,
                '-map', '0:v:0', '-c:v', 'copy', '-bsf:v', 'h264_mp4toannexb',
                '-f', 'h264', tmpH264,
            ], options);
            if (!h264.ok) throw new Error(`h264 extract failed (${h264.code}): ${h264.tail}`);
            let pcm = await runFfmpeg([
                '-hide_banner', '-loglevel', 'error', '-y', '-i', tmpMp4,
                '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-f', 's16le', tmpPcm,
            ], options);
            if (!pcm.ok) {
                // Silent clip: synthesize silence so the audio player
                // still has a raw stream of the right length.
                pcm = await runFfmpeg([
                    '-hide_banner', '-loglevel', 'error', '-y',
                    '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono',
                    '-t', String(Math.max(1, clip.seconds || 30)),
                    '-f', 's16le', tmpPcm,
                ], options);
            }
            if (!pcm.ok) throw new Error(`audio extract failed (${pcm.code}): ${pcm.tail}`);
            // A newer clip saved while we transcoded wins; drop ours.
            const current = (options.loadClip || loadClip)(rootDir);
            if (!current || current.savedAt !== clip.savedAt) { cleanup(); return current; }
            const probed = probeClipFile(tmpMp4);
            fs.renameSync(tmpMp4, paths.clip);
            fs.renameSync(tmpH264, paths.h264);
            fs.renameSync(tmpPcm, paths.pcm);
            const meta = {
                width: probed.width || size.width,
                height: probed.height || size.height,
                seconds: probed.seconds || clip.seconds,
                orientation: orientationOf(probed.width || size.width, probed.height || size.height),
                mimetype: 'video/mp4',
                bytes: fs.statSync(paths.clip).size,
                savedAt: clip.savedAt,
                optimized: {
                    version: OPTIMIZE_VERSION,
                    width: probed.width || size.width,
                    height: probed.height || size.height,
                    fps: CALL_VIDEO.fps,
                    bitrate: videoBitrate,
                    at: new Date().toISOString(),
                },
            };
            fs.writeFileSync(paths.meta, JSON.stringify(meta, null, 2));
            log(`[anticall] clip optimized for calls: ${meta.width}x${meta.height} ${CALL_VIDEO.fps}fps `
                + `${Math.round(videoBitrate / 1000)}kbps, ${(meta.bytes / 1024).toFixed(0)}KB`);
            return (options.loadClip || loadClip)(rootDir);
        } catch (e) {
            cleanup();
            const reason = shortError(e);
            log('[anticall] clip optimize failed, keeping raw clip:', reason);
            try {
                const raw = JSON.parse(fs.readFileSync(paths.meta, 'utf8'));
                if (raw.savedAt === clip.savedAt) {
                    raw.optimizeError = reason;
                    fs.writeFileSync(paths.meta, JSON.stringify(raw, null, 2));
                }
            } catch (_) {}
            return (options.loadClip || loadClip)(rootDir);
        } finally {
            optimizeInFlight.delete(paths.dir);
        }
    })();
    optimizeInFlight.set(paths.dir, attempt);
    return attempt;
}

// ── Audio clip (audio calls) ─────────────────────────────────────────
// Reply to an audio / voice note with `anticall audio`: saved,
// optimized once to AAC mono 40kbit/s (1h ≈ 18MB, fits the DB),
// raw PCM derived for passthrough playback. Incoming AUDIO calls
// are answered and play it; video calls use the video clip.
function saveAudioClip(buffer, metaHint = {}, rootDir) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('empty audio');
    if (buffer.length > MAX_CLIP_BYTES) throw new Error('audio is over 64MB');
    const paths = clipPaths(rootDir);
    fs.mkdirSync(paths.dir, { recursive: true });
    const tmp = `${paths.audio}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, buffer);
    let meta = normalizeMeta(metaHint);
    if (!meta.seconds) {
        const probed = probeClipFile(tmp);
        meta = normalizeMeta({ seconds: probed.seconds, mimetype: metaHint.mimetype });
    }
    if (meta.seconds > MAX_CLIP_SECONDS) {
        try { fs.unlinkSync(tmp); } catch (_) {}
        throw new Error(`audio is over ${Math.round(MAX_CLIP_SECONDS / 60)} minutes`);
    }
    fs.renameSync(tmp, paths.audio);
    try { fs.unlinkSync(paths.audioPcm); } catch (_) {}
    const saved = {
        seconds: meta.seconds, mimetype: metaHint.mimetype || 'audio/mp4',
        bytes: buffer.length, savedAt: new Date().toISOString(), optimized: null,
    };
    fs.writeFileSync(paths.audioMeta, JSON.stringify(saved, null, 2));
    return saved;
}

function loadAudioClip(rootDir) {
    const paths = clipPaths(rootDir);
    try {
        if (!fs.existsSync(paths.audio)) return null;
        const raw = JSON.parse(fs.readFileSync(paths.audioMeta, 'utf8'));
        return {
            seconds: Math.round(Number(raw.seconds) || 0),
            mimetype: raw.mimetype || 'audio/mp4',
            path: paths.audio,
            bytes: fs.statSync(paths.audio).size,
            savedAt: raw.savedAt,
            optimized: raw.optimized || null,
            pcmPath: fs.existsSync(paths.audioPcm) && fs.statSync(paths.audioPcm).size > 0
                ? paths.audioPcm : null,
            optimizeError: raw.optimizeError || null,
        };
    } catch (_) { return null; }
}

const audioOptimizeInFlight = new Map();
async function ensureOptimizedAudio(rootDir, options = {}) {
    const paths = clipPaths(rootDir);
    const clip = (options.loadAudioClip || loadAudioClip)(rootDir);
    if (!clip) return null;
    if (clip.optimized && clip.pcmPath && !options.force) return clip;
    if (audioOptimizeInFlight.has(paths.dir)) return audioOptimizeInFlight.get(paths.dir);
    const log = options.log || console.log;
    const attempt = (async () => {
        const stamp = `${process.pid}-${Date.now()}`;
        const tmpM4a = path.join(paths.dir, `audio.opt-${stamp}.m4a`);
        const tmpPcm = path.join(paths.dir, `audio.opt-${stamp}.pcm`);
        const cleanup = () => { for (const f of [tmpM4a, tmpPcm]) { try { fs.unlinkSync(f); } catch (_) {} } };
        try {
            if (!clip.optimized) {
                const enc = await runFfmpeg([
                    '-hide_banner', '-loglevel', 'error', '-y', '-i', paths.audio,
                    '-map', '0:a:0', '-c:a', 'aac', '-ac', '1', '-ar', '48000', '-b:a', '40k',
                    '-movflags', '+faststart', tmpM4a,
                ], options);
                if (!enc.ok) throw new Error(`audio transcode failed (${enc.code}): ${enc.tail}`);
                const current = (options.loadAudioClip || loadAudioClip)(rootDir);
                if (!current || current.savedAt !== clip.savedAt) { cleanup(); return current; }
                fs.renameSync(tmpM4a, paths.audio);
            }
            const pcm = await runFfmpeg([
                '-hide_banner', '-loglevel', 'error', '-y', '-i', paths.audio,
                '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-f', 's16le', tmpPcm,
            ], options);
            if (!pcm.ok) throw new Error(`audio pcm failed (${pcm.code}): ${pcm.tail}`);
            fs.renameSync(tmpPcm, paths.audioPcm);
            const probed = probeClipFile(paths.audio);
            const meta = {
                seconds: probed.seconds || clip.seconds,
                mimetype: 'audio/mp4',
                bytes: fs.statSync(paths.audio).size,
                savedAt: clip.savedAt,
                optimized: { version: OPTIMIZE_VERSION, bitrate: 40000, at: new Date().toISOString() },
            };
            fs.writeFileSync(paths.audioMeta, JSON.stringify(meta, null, 2));
            log(`[anticall] audio clip optimized: ${meta.seconds}s, ${(meta.bytes / 1024).toFixed(0)}KB`);
            return (options.loadAudioClip || loadAudioClip)(rootDir);
        } catch (e) {
            cleanup();
            const reason = shortError(e);
            log('[anticall] audio optimize failed, keeping raw audio:', reason);
            try {
                const raw = JSON.parse(fs.readFileSync(paths.audioMeta, 'utf8'));
                if (raw.savedAt === clip.savedAt) {
                    raw.optimizeError = reason;
                    fs.writeFileSync(paths.audioMeta, JSON.stringify(raw, null, 2));
                }
            } catch (_) {}
            return (options.loadAudioClip || loadAudioClip)(rootDir);
        } finally { audioOptimizeInFlight.delete(paths.dir); }
    })();
    audioOptimizeInFlight.set(paths.dir, attempt);
    return attempt;
}

// Derive passthrough files (h264 + pcm) from an already-optimized
// clip.mp4 by stream copy — used after DB restore, no re-encode.
async function deriveVideoPassthrough(rootDir, options = {}) {
    const paths = clipPaths(rootDir);
    const clip = loadClip(rootDir);
    if (!clip) return null;
    if (clip.h264Path && clip.pcmPath) return clip;
    const stamp = `${process.pid}-${Date.now()}`;
    const tmpH264 = path.join(paths.dir, `clip.derive-${stamp}.h264`);
    const tmpPcm = path.join(paths.dir, `clip.derive-${stamp}.pcm`);
    const h264 = await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', paths.clip,
        '-map', '0:v:0', '-c:v', 'copy', '-bsf:v', 'h264_mp4toannexb', '-f', 'h264', tmpH264], options);
    if (!h264.ok) { try { fs.unlinkSync(tmpH264); } catch (_) {} return clip; }
    let pcm = await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', paths.clip,
        '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-f', 's16le', tmpPcm], options);
    if (!pcm.ok) {
        pcm = await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
            '-i', 'anullsrc=r=16000:cl=mono', '-t', String(Math.max(1, clip.seconds || 30)),
            '-f', 's16le', tmpPcm], options);
    }
    fs.renameSync(tmpH264, paths.h264);
    if (pcm.ok) fs.renameSync(tmpPcm, paths.pcm); else { try { fs.unlinkSync(tmpPcm); } catch (_) {} }
    return loadClip(rootDir);
}

// ── Database persistence ─────────────────────────────────────────────
// The optimized clip is uploaded ONCE to Prince API permanent
// hosting (public/anticall/<sha256>.mp4|m4a, no 24h cleanup) and
// the bot database (USER-DB repo, USER-DATABASE/<bot>/anticall.json)
// stores only the URL + metadata — small, no chunk limits. On
// startup/update/redeploy the clip is downloaded back from the URL
// to .prince-anticall and passthrough files are derived. If the
// upload fails, the old chunked-base64 DB copy is kept as fallback.
// Existing chunked DB clips migrate to a URL automatically.
let dbSync = { status: 'not checked yet', at: null, bytes: 0, reason: null, urls: {} };
function dbSyncState() { return dbSync; }

function encodeChunks(buffer) {
    const b64 = buffer.toString('base64');
    const chunks = [];
    for (let i = 0; i < b64.length; i += DB_CHUNK_CHARS) chunks.push(b64.slice(i, i + DB_CHUNK_CHARS));
    return {
        bytes: buffer.length,
        sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
        chunks,
    };
}
function decodeChunks(entry) {
    if (!entry || !Array.isArray(entry.chunks)) throw new Error('bad db clip entry');
    const buffer = Buffer.from(entry.chunks.join(''), 'base64');
    if (entry.bytes && buffer.length !== entry.bytes) throw new Error('db clip size mismatch');
    if (entry.sha256 && crypto.createHash('sha256').update(buffer).digest('hex') !== entry.sha256) {
        throw new Error('db clip checksum mismatch');
    }
    return buffer;
}

const PRINCE_API_BASE = 'https://api.princetechn.com';

// Upload one optimized clip to Prince API permanent hosting.
// Returns { url, sha256, bytes } or throws with a short reason.
async function uploadClipToPrinceApi(filePath, kind, options = {}) {
    if (options.uploadImpl) return options.uploadImpl(filePath, kind);
    const axios = require('axios');
    const FormData = require('form-data');
    const { PRINCE_API_KEY } = require('./prince-api');
    const form = new FormData();
    form.append('clip', fs.createReadStream(filePath), {
        filename: kind === 'video' ? 'clip.mp4' : 'audio.m4a',
        contentType: kind === 'video' ? 'video/mp4' : 'audio/mp4',
    });
    const { data } = await axios.post(
        `${PRINCE_API_BASE}/api/anticall/upload?apikey=${encodeURIComponent(PRINCE_API_KEY)}&kind=${kind}`,
        form,
        { headers: form.getHeaders(), timeout: 5 * 60 * 1000, maxBodyLength: Infinity, maxContentLength: Infinity },
    );
    const result = data?.result || {};
    if (!result.url || !/^https:\/\//.test(result.url)) {
        throw new Error(data?.error || 'upload returned no URL');
    }
    return { url: result.url, sha256: result.sha256, bytes: result.bytes };
}

// Download a hosted clip back, verifying size + sha256 when known.
async function downloadClipFromUrl(url, entry = {}, options = {}) {
    if (options.downloadImpl) return options.downloadImpl(url, entry);
    const axios = require('axios');
    const { data } = await axios.get(url, {
        responseType: 'arraybuffer', timeout: 5 * 60 * 1000,
        maxContentLength: MAX_CLIP_BYTES,
    });
    const buffer = Buffer.from(data);
    if (entry.bytes && buffer.length !== entry.bytes) throw new Error('downloaded clip size mismatch');
    if (entry.sha256 && crypto.createHash('sha256').update(buffer).digest('hex') !== entry.sha256) {
        throw new Error('downloaded clip checksum mismatch');
    }
    return buffer;
}

function buildDbPayload(rootDir) {
    const video = loadClip(rootDir);
    const audio = loadAudioClip(rootDir);
    const payload = { version: 1, updatedAt: new Date().toISOString(), video: null, audio: null };
    let total = 0;
    if (video) {
        const file = encodeChunks(fs.readFileSync(video.path));
        total += file.bytes;
        payload.video = {
            meta: { width: video.width, height: video.height, seconds: video.seconds,
                mimetype: video.mimetype, savedAt: video.savedAt, optimized: video.optimized },
            file,
        };
    }
    if (audio) {
        const file = encodeChunks(fs.readFileSync(audio.path));
        total += file.bytes;
        payload.audio = {
            meta: { seconds: audio.seconds, mimetype: audio.mimetype,
                savedAt: audio.savedAt, optimized: audio.optimized },
            file,
        };
    }
    payload.totalBytes = total;
    return payload;
}

function defaultDbAdapter() {
    try {
        const dbData = require('./config');
        if (!dbData.TOKEN || !dbData.USER_NAME || !dbData.REPO_NAME || !dbData.key) return null;
        const DBM = require('./user-db');
        const db = new DBM(dbData.TOKEN, dbData.USER_NAME, dbData.REPO_NAME);
        const dbPath = `USER-DATABASE/${dbData.key}/anticall.json`;
        return {
            read: () => db.getJsonFile(dbPath),
            write: (payload) => db.putJsonFile(dbPath, payload, 'Anti-call clips'),
        };
    } catch (_) { return null; }
}

async function persistClipsToDb(rootDir, options = {}) {
    const log = options.log || console.log;
    const adapter = options.dbAdapter || defaultDbAdapter();
    if (!adapter) {
        dbSync = { status: 'unavailable', at: new Date().toISOString(), bytes: 0, reason: 'bot database not ready yet', urls: dbSync.urls || {} };
        return { saved: false, reason: dbSync.reason };
    }
    const video = loadClip(rootDir);
    const audio = loadAudioClip(rootDir);
    if (!video && !audio) return { saved: false, reason: 'no clip to save' };
    const payload = { version: 2, updatedAt: new Date().toISOString(), video: null, audio: null, totalBytes: 0 };
    const urls = {};
    let uploadError = null;
    for (const [kind, clip] of [['video', video], ['audio', audio]]) {
        if (!clip) continue;
        const meta = kind === 'video'
            ? { width: clip.width, height: clip.height, seconds: clip.seconds,
                mimetype: clip.mimetype, savedAt: clip.savedAt, optimized: clip.optimized }
            : { seconds: clip.seconds, mimetype: clip.mimetype,
                savedAt: clip.savedAt, optimized: clip.optimized };
        payload.totalBytes += clip.bytes;
        try {
            const up = await uploadClipToPrinceApi(clip.path, kind, options);
            payload[kind] = { meta, url: up.url, sha256: up.sha256, bytes: up.bytes || clip.bytes };
            urls[kind] = up.url;
            log(`[anticall] ${kind} clip hosted at ${up.url}`);
        } catch (e) {
            // Upload failed: keep the chunked-base64 DB copy so the
            // clip still survives redeploy, and say so in status.
            uploadError = shortError(e);
            log(`[anticall] ${kind} clip upload failed, keeping database copy:`, uploadError);
            if (clip.bytes > MAX_DB_BYTES) {
                const reason = `clip upload failed (${uploadError}) and clip is over the database limit`;
                dbSync = { status: 'failed', at: new Date().toISOString(), bytes: payload.totalBytes, reason, urls };
                return { saved: false, reason };
            }
            payload[kind] = { meta, file: encodeChunks(fs.readFileSync(clip.path)) };
        }
    }
    try {
        await adapter.write(payload);
        // Verify by reading back: a write that cannot be read back
        // is NOT saved, and must never be reported as saved.
        const back = await adapter.read();
        const matches = (kind) => !payload[kind]
            || (back && back[kind]
                && (payload[kind].url
                    ? back[kind].url === payload[kind].url
                    : back[kind].file && back[kind].file.sha256 === payload[kind].file.sha256));
        if (!back || !matches('video') || !matches('audio')) {
            const reason = 'database write could not be verified by reading it back — clip kept locally only, try anticall video/audio again';
            dbSync = { status: 'failed', at: new Date().toISOString(), bytes: payload.totalBytes, reason, urls };
            log('[anticall] database save NOT verified:', reason);
            return { saved: false, reason };
        }
        dbSync = {
            status: Object.keys(urls).length ? 'saved + verified (URL)' : 'saved + verified',
            at: new Date().toISOString(), bytes: payload.totalBytes,
            reason: uploadError ? `upload failed, database copy kept: ${uploadError}` : null,
            urls,
        };
        log(`[anticall] clips saved and verified (${(payload.totalBytes / 1024).toFixed(0)}KB${Object.keys(urls).length ? ', URL in database' : ''})`);
        return { saved: true, verified: true, bytes: payload.totalBytes, urls };
    } catch (e) {
        const reason = shortError(e);
        dbSync = { status: 'failed', at: new Date().toISOString(), bytes: payload.totalBytes, reason, urls };
        log('[anticall] database save failed:', reason);
        return { saved: false, reason };
    }
}

async function restoreClipsFromDb(rootDir, options = {}) {
    const log = options.log || console.log;
    const adapter = options.dbAdapter || defaultDbAdapter();
    if (!adapter) return { restored: false, reason: 'bot database not ready yet' };
    let payload;
    try { payload = await adapter.read(); } catch (e) { return { restored: false, reason: shortError(e) }; }
    if (!payload || (!payload.video && !payload.audio)) return { restored: false, reason: 'no clips in database' };
    const paths = clipPaths(rootDir);
    fs.mkdirSync(paths.dir, { recursive: true });
    let restored = [];
    const newer = (dbSavedAt, local) => !local || String(dbSavedAt || '') > String(local.savedAt || '');
    const entryBuffer = async (entry) => entry.url
        ? downloadClipFromUrl(entry.url, entry, options)
        : decodeChunks(entry.file);
    if (payload.video && newer(payload.video.meta?.savedAt, loadClip(rootDir))) {
        fs.writeFileSync(paths.clip, await entryBuffer(payload.video));
        for (const stale of [paths.h264, paths.pcm]) { try { fs.unlinkSync(stale); } catch (_) {} }
        const m = payload.video.meta || {};
        fs.writeFileSync(paths.meta, JSON.stringify({
            width: m.width || 0, height: m.height || 0, seconds: m.seconds || 0,
            orientation: orientationOf(m.width, m.height), mimetype: m.mimetype || 'video/mp4',
            bytes: payload.video.bytes || payload.video.file?.bytes || fs.statSync(paths.clip).size, savedAt: m.savedAt, optimized: m.optimized || null,
        }, null, 2));
        restored.push('video');
    }
    if (payload.audio && newer(payload.audio.meta?.savedAt, loadAudioClip(rootDir))) {
        fs.writeFileSync(paths.audio, await entryBuffer(payload.audio));
        try { fs.unlinkSync(paths.audioPcm); } catch (_) {}
        const m = payload.audio.meta || {};
        fs.writeFileSync(paths.audioMeta, JSON.stringify({
            seconds: m.seconds || 0, mimetype: m.mimetype || 'audio/mp4',
            bytes: payload.audio.bytes || payload.audio.file?.bytes || fs.statSync(paths.audio).size, savedAt: m.savedAt, optimized: m.optimized || null,
        }, null, 2));
        restored.push('audio');
    }
    if (restored.length) {
        const urls = {};
        if (payload.video?.url) urls.video = payload.video.url;
        if (payload.audio?.url) urls.audio = payload.audio.url;
        dbSync = { status: 'restored', at: new Date().toISOString(), bytes: payload.totalBytes || 0, reason: null, urls };
        log(`[anticall] clips restored from database: ${restored.join(', ')}`);
        // Derive passthrough so first call is smooth.
        if (restored.includes('video')) await deriveVideoPassthrough(rootDir, options).catch(() => {});
        if (restored.includes('audio')) await ensureOptimizedAudio(rootDir, options).catch(() => {});
    }
    return { restored: restored.length > 0, kinds: restored };
}

// Startup sync: restore DB clips if local missing/older; migrate an
// existing local clip up if DB has none/older. Never throws.
async function syncClipsWithDb(rootDir, options = {}) {
    const log = options.log || console.log;
    try {
        const adapter = options.dbAdapter || defaultDbAdapter();
        if (!adapter) return { action: 'no-db' };
        // A failed read is not an empty database: never migrate local
        // clips over a database copy we could not read.
        let payload;
        try { payload = await adapter.read(); } catch (e) {
            const reason = shortError(e);
            dbSync = { status: 'failed', at: new Date().toISOString(), bytes: 0, reason: `database read failed: ${reason}` };
            log('[anticall] database read failed, not overwriting:', reason);
            return { action: 'read-failed', reason };
        }
        const localVideo = loadClip(rootDir);
        const localAudio = loadAudioClip(rootDir);
        const dbVideoAt = payload?.video?.meta?.savedAt || '';
        const dbAudioAt = payload?.audio?.meta?.savedAt || '';
        const needRestore = (payload?.video && (!localVideo || dbVideoAt > String(localVideo.savedAt || '')))
            || (payload?.audio && (!localAudio || dbAudioAt > String(localAudio.savedAt || '')));
        if (needRestore) {
            const r = await restoreClipsFromDb(rootDir, { ...options, dbAdapter: adapter });
            if (r.restored) {
                // Old chunked database copy: migrate it to a hosted
                // URL now that the clip is local again.
                if ((payload.video && !payload.video.url) || (payload.audio && !payload.audio.url)) {
                    await persistClipsToDb(rootDir, { ...options, dbAdapter: adapter }).catch(() => {});
                }
                return { action: 'restored', kinds: r.kinds };
            }
        }
        const needMigrate = (localVideo && String(localVideo.savedAt || '') > dbVideoAt)
            || (localAudio && String(localAudio.savedAt || '') > dbAudioAt)
            // Chunked database copy with local clip present: move to URL.
            || (localVideo && payload?.video && !payload.video.url)
            || (localAudio && payload?.audio && !payload.audio.url);
        if (needMigrate) {
            // Optimize first so DB holds the small call-ready file.
            if (localVideo && !localVideo.optimized) await ensureOptimizedClip(rootDir, options).catch(() => {});
            if (localAudio && !localAudio.optimized) await ensureOptimizedAudio(rootDir, options).catch(() => {});
            const r = await persistClipsToDb(rootDir, { ...options, dbAdapter: adapter });
            return { action: r.saved ? 'migrated' : 'migrate-failed', reason: r.reason };
        }
        if (payload?.video || payload?.audio) {
            const urls = {};
            if (payload.video?.url) urls.video = payload.video.url;
            if (payload.audio?.url) urls.audio = payload.audio.url;
            dbSync = { status: Object.keys(urls).length ? 'saved (URL)' : 'saved', at: new Date().toISOString(), bytes: payload.totalBytes || 0, reason: null, urls };
        }
        return { action: 'in-sync' };
    } catch (e) {
        log('[anticall] database sync failed:', shortError(e));
        return { action: 'failed', reason: shortError(e) };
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
function formatVideoOn(meta, voipAvailable, reason, dbSaved) {
    const head = `✅ Anti-Call *video ON* — auto-detected video, clip saved${clipSummary(meta)}${dbSaved ? ' to database' : ''}. `;
    if (voipAvailable) {
        return head + 'Incoming video calls will be answered and play it inside the call.';
    }
    const why = reason ? ` Reason: ${String(reason).replace(/\s+/g, ' ').slice(0, 220)}` : '';
    return head + 'Incoming video calls will be rejected silently (nothing sent to the caller) — in-call playback could not load on this host/Baileys.' + why;
}

function formatAudioOn(meta, voipAvailable, reason, dbSaved) {
    const secs = Math.round(Number(meta?.seconds) || 0);
    const head = `✅ Anti-Call *audio ON* — auto-detected audio, clip saved${secs ? ` (${secs}s)` : ''}${dbSaved ? ' to database' : ''}. `;
    if (voipAvailable) return head + 'Incoming audio calls will be answered and play it inside the call.';
    const why = reason ? ` Reason: ${String(reason).replace(/\s+/g, ' ').slice(0, 220)}` : '';
    return head + 'Incoming audio calls will be rejected silently (nothing sent to the caller) — in-call playback could not load on this host/Baileys.' + why;
}

function parseAnticallArgs(q) {
    const words = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return { kind: 'status' };
    if (words[0] === 'video') {
        if (words[1] === 'off') return { kind: 'video-off' };
        return { kind: 'video-on' }; // "video", "video on", reply-to-video
    }
    if (words[0] === 'audio') {
        if (words[1] === 'off') return { kind: 'audio-off' };
        return { kind: 'audio-on' };
    }
    if (words[0] === 'on') return { kind: 'on' };
    if (words[0] === 'off') return { kind: 'off' };
    if (words[0] === 'status') return { kind: 'status' };
    return { kind: 'help' };
}

function isOn(config, key) {
    return String(config?.[key] ?? '').toLowerCase() === 'true';
}

// Even dimensions inside the call box (360x640), aspect preserved,
// never upscaled — baileys-voip requires positive even width/height
// for createVideoResource, and a small frame is what keeps the
// relay smooth on a weak uplink.
function callVideoSize(meta) {
    let { width, height } = normalizeMeta(meta);
    if (!width || !height) { width = CALL_VIDEO.maxWidth; height = CALL_VIDEO.maxHeight; }
    const scale = Math.min(1, CALL_VIDEO.maxWidth / width, CALL_VIDEO.maxHeight / height);
    const even = (n) => Math.max(2, Math.round(n * scale / 2) * 2);
    return { width: even(width), height: even(height) };
}

// ── Diagnostics: last call attempt ───────────────────────────────────
// The owner cannot see host logs from WhatsApp, so every stage of the
// last call (offer seen, manager claimed it, accept ok/failed + reason,
// fallback taken) is recorded here and shown by `anticall status`.
let lastAttempt = null;
let voipCallCounter = 0; // incoming offers handled since restart (cold = #1)
let lastRelay = null; // { dialer, attempts, ms, at } of the last relay dial
const claimedCalls = new Map(); // callId -> { at, stage }

function maskJid(jid) {
    const user = String(jid || '').split('@')[0].split(':')[0];
    if (!user) return 'unknown';
    return user.length > 6 ? `${user.slice(0, 4)}…${user.slice(-2)}` : user;
}

function recordAttempt(patch = {}) {
    lastAttempt = {
        ...(lastAttempt && patch.id && lastAttempt.id === patch.id ? lastAttempt : {}),
        ...patch,
        at: new Date().toISOString(),
    };
    if (patch.id && patch.stage) {
        claimedCalls.set(patch.id, { at: Date.now(), stage: patch.stage });
        // Keep the claim map tiny: drop entries older than 10 minutes.
        for (const [id, info] of claimedCalls) {
            if (Date.now() - info.at > 10 * 60 * 1000) claimedCalls.delete(id);
        }
    }
    return lastAttempt;
}

function lastCallAttempt() { return lastAttempt; }

// A call is "claimed" once the VoIP manager's incoming handler (or an
// accept/reject decision) has taken ownership of it. The index.js
// 'call' watchdog waits for this before falling back to a silent reject,
// so a manager that never sees the offer cannot leave calls ringing.
function markClaimed(id, stage) {
    if (id) recordAttempt({ id, stage: stage || 'claimed-by-voip' });
}
function isClaimed(id) { return !!id && claimedCalls.has(id); }
async function waitForClaim(id, timeoutMs = 6000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (isClaimed(id)) return true;
        await new Promise((r) => setTimeout(r, 25));
    }
    return isClaimed(id);
}

function formatLastAttempt(attempt = lastAttempt) {
    if (!attempt) return 'none yet — no call seen since restart';
    const when = attempt.at ? attempt.at.replace('T', ' ').slice(0, 19) + ' UTC' : '';
    const bits = [
        attempt.stage || 'seen',
        attempt.isVideo === undefined ? '' : (attempt.isVideo ? 'video' : 'audio'),
        attempt.isGroup ? 'group' : '',
        attempt.from ? `from ${maskJid(attempt.from)}` : '',
        attempt.dialer ? `dialer ${attempt.dialer}` : '',
        attempt.attemptNumber ? `call #${attempt.attemptNumber} since restart${attempt.coldStart ? ' (cold)' : ''}` : '',
        attempt.acceptAttempts > 1 ? `accept tries ${attempt.acceptAttempts}` : '',
        attempt.acceptMs ? `accept ${(attempt.acceptMs / 1000).toFixed(1)}s` : '',
        attempt.relayAttempts ? `relay ${attempt.relayDialer || ''} x${attempt.relayAttempts}${attempt.relayMs !== undefined ? ` ${attempt.relayMs}ms` : ''}`.trim() : '',
        when,
    ].filter(Boolean);
    return bits.join(' · ') + (attempt.reason ? `\n⚠️ Reason: ${String(attempt.reason).slice(0, 220)}` : '');
}

// keithbaileys (the fork this bot ships) is based on an older Baileys
// than baileys-voip's peer: its socket has no getStatus() and no
// logger. baileys-voip's host calls sock.getStatus() inside
// isConnected() during call setup, so on keithbaileys the manager
// loaded and reported "ready" but every accept threw
// "sock.getStatus is not a function" and the call was never answered.
// Shim the missing surface (only what is absent) before creating the
// manager. Returns the names shimmed, for status/logs.
function shimSocketForVoip(conn, log = console.log) {
    const shimmed = [];
    if (!conn || typeof conn !== 'object') return shimmed;
    if (typeof conn.getStatus !== 'function') {
        conn.getStatus = () => (conn.ws && conn.ws.isOpen ? 'open' : 'close');
        shimmed.push('getStatus');
    }
    if (!conn.logger || typeof conn.logger.error !== 'function') {
        const noop = () => {};
        conn.logger = {
            trace: noop, debug: noop,
            info: (...a) => log('[anticall] voip:', ...a),
            warn: (...a) => log('[anticall] voip warn:', ...a),
            error: (...a) => log('[anticall] voip error:', ...a),
            child: () => conn.logger,
        };
        shimmed.push('logger');
    }
    if (typeof conn.onUnexpectedError !== 'function') {
        conn.onUnexpectedError = (err, where) =>
            log(`[anticall] voip unexpected error${where ? ` (${where})` : ''}:`, err?.message || err);
        shimmed.push('onUnexpectedError');
    }
    // baileys-voip's WASM engine hands the host plain Uint8Arrays:
    // host.decrypt(jid, type, ciphertext) forwards them straight to
    // signalRepository.decryptMessage, and keithbaileys' libsignal
    // SessionCipher demands a Buffer — live failure was
    // "callKey decrypt failed: Expected Buffer instead of: Uint8Array",
    // so the call key never decrypted and the call terminated.
    // Wrap decrypt/encrypt to convert bytes to Buffer in both
    // directions (idempotent for the rest of the bot, which already
    // passes Buffers). Marked so reconnects don't stack wrappers.
    const repo = conn.signalRepository;
    if (repo && !repo.__princeVoipBufferWrap) {
        const toBuffer = (v) =>
            v == null || Buffer.isBuffer(v) ? v
            : ArrayBuffer.isView(v) ? Buffer.from(v.buffer, v.byteOffset, v.byteLength)
            : v instanceof ArrayBuffer ? Buffer.from(v)
            : v;
        if (typeof repo.decryptMessage === 'function') {
            const origDecrypt = repo.decryptMessage.bind(repo);
            repo.decryptMessage = async (args) =>
                toBuffer(await origDecrypt({ ...args, ciphertext: toBuffer(args?.ciphertext) }));
            shimmed.push('signalRepository.decryptMessage(Buffer)');
        }
        if (typeof repo.encryptMessage === 'function') {
            const origEncrypt = repo.encryptMessage.bind(repo);
            repo.encryptMessage = async (args) => {
                const out = await origEncrypt({ ...args, data: toBuffer(args?.data) });
                return out && typeof out === 'object'
                    ? { ...out, ciphertext: toBuffer(out.ciphertext) }
                    : out;
            };
            shimmed.push('signalRepository.encryptMessage(Buffer)');
        }
        try { repo.__princeVoipBufferWrap = true; } catch {}
    }
    return shimmed;
}

// ── VoIP (optional, lazy) ────────────────────────────────────────────
const voipStateByConn = new WeakMap();

// baileys-voip (and its baileys peer) are ESM-only ("type": "module").
// require() of them only works on Node >= 22.12; on older hosts it throws
// ERR_REQUIRE_ESM, which the old loader misreported as "not installed".
// Dynamic import() is the correct loader on every supported Node.
async function defaultLoadVoip() {
    return import('baileys-voip');
}

function shortError(e) {
    const msg = String(e?.message || e || 'unknown error').replace(/\s+/g, ' ').trim();
    return e?.code ? `${e.code}: ${msg}` : msg;
}

// Install the optional VoIP stack. Async (never blocks the bot's event
// loop), output captured for the log/reason instead of inherited, and
// --ignore-scripts so the bot's own root postinstall (or puppeteer's)
// failing cannot fail this install; node-datachannel ships platform
// prebuilds as optional deps and needs no install script.
// --legacy-peer-deps avoids ERESOLVE against the existing deployer tree.
function installVoipDeps(rootDir, spawnImpl = spawn) {
    return new Promise((resolve) => {
        const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
        let out = '';
        let child;
        try {
            child = spawnImpl(npm, [
                'install', '--no-audit', '--no-fund', '--ignore-scripts',
                '--legacy-peer-deps', ...VOIP_PACKAGES,
            ], { cwd: rootDir || path.join(__dirname, '..') });
        } catch (e) {
            return resolve({ ok: false, code: null, tail: shortError(e) });
        }
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 10 * 60 * 1000);
        if (timer.unref) timer.unref();
        const collect = (d) => { out = (out + d).slice(-4000); };
        child.stdout?.on('data', collect);
        child.stderr?.on('data', collect);
        child.on('error', (e) => {
            clearTimeout(timer);
            resolve({ ok: false, code: null, tail: shortError(e) });
        });
        child.on('close', (code) => {
            clearTimeout(timer);
            resolve({ ok: code === 0, code, tail: out.trim().split('\n').slice(-6).join(' ') });
        });
    });
}

// Relay dialer: hedged race, not sequential retry. baileys-voip's
// manager deletes the pending offer when accept() fails, so a failed
// dial cannot be retried by calling accept() again — recovery has to
// happen inside dialRelay, before the engine sees a failure. The old
// sequential version waited for the primary's FULL timeout before
// trying the alternate; with an Android identity the datachannel
// primary can never open (no auth_token), so every call paid
// timeout + retry delay of caller-visible "connecting". Now the
// primary starts immediately, the alternate is hedged in after
// hedgeMs (or instantly if the primary fails fast), first channel to
// open wins, the loser is closed and its events swallowed, and the
// winner is promoted to primary for the next call. Only the winner's
// onPacket/onClose reach the engine; a close that raced the win is
// forwarded, closes from losing/failed attempts are not.
function createRetryingDialer(dialers, options = {}) {
    const log = options.log || console.log;
    const hedgeMs = options.hedgeMs ?? options.retryDelayMs ?? RELAY_HEDGE_MS;
    const order = [...dialers]; // mutable: winner promoted to front
    return async (endpoint, events) => {
        const started = Date.now();
        const attempts = order.map((d) => ({ ...d, started: false, settled: false }));
        let winner = null;
        let failures = 0;
        let lastError;
        return new Promise((resolve, reject) => {
            const startAttempt = (attempt) => {
                if (attempt.started || winner) return;
                attempt.started = true;
                const bufferedClose = [];
                const bufferedPackets = [];
                const proxy = {
                    onPacket: (packet) => {
                        if (winner === attempt) events.onPacket(packet);
                        else if (!winner) bufferedPackets.push(packet);
                    },
                    onClose: (reason) => {
                        if (winner === attempt) events.onClose(reason);
                        else bufferedClose.push(reason);
                    },
                };
                Promise.resolve()
                    .then(() => attempt.dial(endpoint, proxy))
                    .then((channel) => {
                        attempt.settled = true;
                        if (winner) { // lost the race: close quietly
                            try { channel.close(); } catch (_) {}
                            return;
                        }
                        winner = attempt;
                        const ms = Date.now() - started;
                        const startedCount = attempts.filter((a) => a.started).length;
                        lastRelay = { dialer: attempt.name, attempts: startedCount, ms, at: Date.now() };
                        // Promote the winner so the next call dials it first.
                        const idx = order.findIndex((d) => d.name === attempt.name);
                        if (idx > 0) order.unshift(order.splice(idx, 1)[0]);
                        if (startedCount > 1) {
                            log(`[anticall] relay connected via ${attempt.name} in ${ms}ms (hedged race, ${startedCount} transports tried)`);
                        }
                        if (options.onRelay) { try { options.onRelay(lastRelay); } catch (_) {} }
                        resolve(channel);
                        for (const packet of bufferedPackets) events.onPacket(packet);
                        for (const reason of bufferedClose) events.onClose(reason);
                    })
                    .catch((e) => {
                        attempt.settled = true;
                        failures += 1;
                        lastError = e;
                        if (winner) return;
                        log(`[anticall] relay dial via ${attempt.name} failed after ${Date.now() - started}ms: ${shortError(e)}`);
                        const next = attempts.find((a) => !a.started);
                        if (next) startAttempt(next); // fail-fast: hedge now
                        else if (failures >= attempts.filter((a) => a.started).length) {
                            lastRelay = {
                                dialer: attempts[attempts.length - 1]?.name,
                                attempts: attempts.filter((a) => a.started).length,
                                ms: Date.now() - started, at: Date.now(), failed: true,
                            };
                            reject(lastError);
                        }
                    });
            };
            startAttempt(attempts[0]);
            // Hedge: if the primary has not opened quickly, race the
            // alternate instead of waiting out its full timeout.
            for (let i = 1; i < attempts.length; i++) {
                const t = setTimeout(() => startAttempt(attempts[i]), hedgeMs * i);
                if (t.unref) t.unref();
            }
        });
    };
}

function lastRelayInfo() { return lastRelay; }

// Warm the native libdatachannel stack once at startup/enable: the
// first PeerConnection in a fresh process pays native init + ICE
// agent setup, which used to land inside the first call's relay
// timeout. Creating and closing one throwaway peer moves that cost
// to boot. Best-effort: failure only logs.
async function warmDatachannel(native, log = console.log) {
    if (!native || typeof native.PeerConnection !== 'function') return false;
    try {
        const pc = new native.PeerConnection('prince-anticall-warmup',
            { iceServers: [], disableAutoNegotiation: true });
        try {
            pc.createDataChannel('pre-negotiated', { negotiated: true, id: 0, maxRetransmits: 0 });
        } catch (_) {}
        try { pc.close(); } catch (_) {}
        return true;
    } catch (e) {
        log('[anticall] datachannel warmup failed:', shortError(e));
        return false;
    }
}

// Pre-warm the clip before claiming ready: finish the one-time
// transcode (bounded, so a long clip cannot block readiness forever;
// it keeps running in the background) and read the passthrough files
// into the page cache so the first call does not pay disk + encode.
async function prewarmClip(rootDir, options = {}) {
    const log = options.log || console.log;
    try {
        // Restore/migrate clips from/to the database first, so an
        // update or redeploy that wiped .prince-anticall still has
        // the clips before the first call. Bounded by race below.
        if (options.db !== false) {
            await Promise.race([
                syncClipsWithDb(rootDir, { ...options, log }),
                new Promise((r) => { const t = setTimeout(r, options.dbSyncTimeoutMs ?? 90000); if (t.unref) t.unref(); }),
            ]).catch(() => {});
        }
        const audioClip = loadAudioClip(rootDir);
        if (audioClip && !audioClip.pcmPath) ensureOptimizedAudio(rootDir, { log }).catch(() => {});
        const optimize = options.optimizeClip || ensureOptimizedClip;
        const clip = await Promise.race([
            Promise.resolve().then(() => optimize(rootDir, { log })),
            new Promise((resolve) => {
                const t = setTimeout(() => resolve((options.loadClip || loadClip)(rootDir)),
                    options.prewarmTimeoutMs ?? 60000);
                if (t.unref) t.unref();
            }),
        ]);
        for (const file of [clip?.h264Path, clip?.pcmPath, loadAudioClip(rootDir)?.pcmPath]) {
            if (file) { try { fs.readFileSync(file); } catch (_) {} }
        }
        return { hasClip: !!clip, clipOptimized: !!clip?.optimized };
    } catch (e) {
        log('[anticall] clip prewarm failed:', shortError(e));
        return { hasClip: false, clipOptimized: false };
    }
}

// Create the call manager for this socket if baileys-voip can load.
// Async: ESM import + the WASM engine's own ready promise are awaited,
// so "active" is only claimed when the engine really started.
// Returns { active, reason }. Safe to call repeatedly; concurrent
// calls share one attempt, a later call retries after a failure.
async function ensureVoip(conn, config, options = {}) {
    const existing = voipStateByConn.get(conn);
    if (existing?.active) return existing;
    if (existing?.pending) return existing.pending;
    const log = options.log || console.log;
    const attempt = (async () => {
        let voip;
        try {
            voip = await (options.loadVoip || defaultLoadVoip)();
        } catch (e) {
            const state = { active: false, reason: `baileys-voip load failed (${shortError(e)})` };
            voipStateByConn.set(conn, state);
            log('[anticall] voip load failed:', state.reason);
            return state;
        }
        try {
            if (!process.env.FFMPEG_PATH) {
                const ff = findFfmpeg();
                if (ff !== 'ffmpeg') process.env.FFMPEG_PATH = ff;
            }
            // Relay dialers, primary first, alternate hedged in
            // (see createRetryingDialer). UDP is primary: this bot
            // uses an Android identity, whose relays carry no
            // auth_token, so the datachannel dialer can never open
            // and used to burn its full timeout on every call before
            // UDP connected. ANTICALL_DIALER=datachannel flips the
            // order for web-companion sessions; the race promotes
            // whichever transport actually wins either way.
            const relayOpts = { timeoutMs: options.relayTimeoutMs || RELAY_TIMEOUT_MS };
            let native = null;
            let nativeError = null;
            try {
                native = await (options.loadDatachannel || (() => import('node-datachannel')))();
            } catch (e) {
                nativeError = e;
            }
            const forceDatachannel = options.forceDatachannel
                || String(process.env.ANTICALL_DIALER || '').toLowerCase() === 'datachannel';
            const nodeDialer = native && typeof voip.createNodeDatachannelDialer === 'function'
                ? { name: 'node-datachannel', dial: voip.createNodeDatachannelDialer(relayOpts) }
                : null;
            const udpDialer = typeof voip.createUdpDialer === 'function'
                ? { name: 'udp', dial: voip.createUdpDialer(relayOpts) }
                : null;
            if (!native && !udpDialer) throw nativeError || new Error('no relay dialer available');
            if (!native) log(`[anticall] node-datachannel unavailable (${shortError(nativeError)}), using UDP relay dialer`);
            const dialers = (forceDatachannel && nodeDialer)
                ? [nodeDialer, udpDialer].filter(Boolean)
                : [udpDialer, nodeDialer].filter(Boolean);
            let dialer = dialers[0]?.name || 'udp';
            if (dialer === 'udp' && !native) dialer = 'udp (node-datachannel unavailable)';
            const managerOptions = dialers.length
                ? { dialRelay: createRetryingDialer(dialers, { log }) }
                : undefined;
            // Pre-warm the native stack now, not inside call #1.
            const nativeWarmed = native
                ? await (options.warmDatachannel || warmDatachannel)(native, log)
                : false;
            const shimmed = shimSocketForVoip(conn, log);
            if (shimmed.length) log(`[anticall] shimmed socket for voip: ${shimmed.join(', ')}`);
            const manager = voip.createCallManager(conn, managerOptions);
            manager.on('error', (e) => {
                log('[anticall] voip error:', e?.message || e);
                recordAttempt({ stage: 'voip-error', reason: shortError(e), dialer });
            });
            manager.on('missed', (callId, reason) => {
                log(`[anticall] call missed (${reason || 'remote'})`);
                recordAttempt({ id: callId, stage: 'missed', reason: reason || 'remote', dialer });
            });
            manager.on('endedElsewhere', (callId, outcome) => {
                recordAttempt({ id: callId, stage: `ended-elsewhere-${outcome || 'unknown'}`, dialer });
            });
            manager.on('incoming', (offer) => {
                markClaimed(offer.id, 'claimed-by-voip');
                handleVoipIncoming(offer, config, { ...options, voip, conn, dialer, warmed: true })
                    .catch((e) => {
                        log('[anticall] voip incoming failed:', e?.message || e);
                        recordAttempt({ id: offer.id, stage: 'incoming-failed', reason: shortError(e), dialer });
                    });
            });
            if (manager.ready && typeof manager.ready.then === 'function') {
                await Promise.race([
                    manager.ready,
                    new Promise((_, reject) => {
                        const t = setTimeout(() => reject(new Error('voip engine start timed out (15s)')), 15000);
                        if (t.unref) t.unref();
                    }),
                ]);
            }
            // WASM engine is up (ready awaited above). Finish the
            // clip transcode + page-cache warm before claiming
            // ready, so call #1 after restart/enable is passthrough
            // instead of paying encode/disk inside the call.
            const warmStarted = Date.now();
            const clipWarm = await prewarmClip(options.rootDir, { ...options, log });
            const warmed = {
                wasm: true,
                native: nativeWarmed,
                clipOptimized: clipWarm.clipOptimized,
                ms: Date.now() - warmStarted,
            };
            const state = { active: true, manager, voip, dialer, shimmed, warmed, readyAt: new Date().toISOString() };
            voipStateByConn.set(conn, state);
            log(`[anticall] baileys-voip call manager active (dialer: ${dialer}, warmed: wasm`
                + `${nativeWarmed ? '+native' : ''}${clipWarm.clipOptimized ? '+clip' : ''} in ${warmed.ms}ms)`);
            return state;
        } catch (e) {
            const state = { active: false, reason: `baileys-voip failed to start: ${shortError(e)}` };
            voipStateByConn.set(conn, state);
            log('[anticall] voip start failed:', state.reason);
            return state;
        }
    })();
    voipStateByConn.set(conn, { active: false, pending: attempt, reason: 'loading' });
    return attempt;
}

// Load, and if that fails install the optional stack once and retry —
// retrying even when npm exits non-zero, because the packages often
// land despite a postinstall/peer complaint elsewhere in the tree.
async function ensureVoipWithInstall(conn, config, options = {}) {
    const log = options.log || console.log;
    let state = await ensureVoip(conn, config, options);
    if (state.active || options.install === false) return state;
    if (options.onInstall) { try { await options.onInstall(); } catch (_) {} }
    log('[anticall] installing call playback support (one time):', VOIP_PACKAGES.join(' '));
    const install = await (options.installVoipDeps || installVoipDeps)(options.rootDir);
    log(`[anticall] voip install ${install.ok ? 'ok' : `failed (exit ${install.code})`}${install.tail ? `: ${install.tail}` : ''}`);
    state = await ensureVoip(conn, config, options);
    if (!state.active && !install.ok) {
        state = { ...state, reason: `${state.reason}; npm install exit ${install.code}${install.tail ? ` — ${install.tail}` : ''}` };
        voipStateByConn.set(conn, state);
    }
    return state;
}

function voipActive(conn) {
    return !!voipStateByConn.get(conn)?.active;
}

function voipState(conn) {
    return voipStateByConn.get(conn) || { active: false, reason: 'not loaded yet' };
}

async function handleVoipIncoming(offer, config, options = {}) {
    const voip = options.voip;
    const log = options.log || console.log;
    const videoClip = (options.loadClip || loadClip)(options.rootDir);
    const audioClip = (options.loadAudioClip || loadAudioClip)(options.rootDir);
    const attemptNumber = ++voipCallCounter;
    const base = {
        id: offer.id, from: offer.from || offer.caller,
        isVideo: !!offer.isVideo, isGroup: !!offer.isGroup, dialer: options.dialer,
        attemptNumber, coldStart: attemptNumber === 1,
    };
    recordAttempt({ ...base, stage: 'incoming-seen' });
    log(`[anticall] incoming ${base.isVideo ? 'video' : 'audio'}${base.isGroup ? ' group' : ''} call from ${maskJid(base.from)}`);
    const videoMode = isOn(config, 'ANTI_CALL') && isOn(config, 'ANTI_CALL_VIDEO')
        && offer.isVideo && !offer.isGroup && videoClip;
    const audioMode = isOn(config, 'ANTI_CALL') && isOn(config, 'ANTI_CALL_AUDIO')
        && !offer.isVideo && !offer.isGroup && audioClip;
    const clip = videoMode ? videoClip : audioClip;
    if (!videoMode && !audioMode) {
        const reason = !isOn(config, 'ANTI_CALL') ? 'anti-call is OFF'
            : offer.isGroup ? 'group call'
            : offer.isVideo && !isOn(config, 'ANTI_CALL_VIDEO') ? 'video clip mode is OFF'
            : offer.isVideo ? 'no saved video clip'
            : !isOn(config, 'ANTI_CALL_AUDIO') ? 'audio clip mode is OFF'
            : 'no saved audio clip';
        if (isOn(config, 'ANTI_CALL')) await offer.reject().catch(() => {});
        recordAttempt({ ...base, stage: isOn(config, 'ANTI_CALL') ? 'rejected' : 'ignored', reason });
        return { action: isOn(config, 'ANTI_CALL') ? 'rejected' : 'ignored', reason };
    }
    // Build players + resources BEFORE accepting: resource creation
    // opens the passthrough files and starts buffering frames, so
    // that work overlaps the relay dial instead of delaying the
    // first frame/sound after the caller connects. play() still
    // happens after subscribe (a player with no subscriber pauses).
    const size = videoMode && clip.optimized
        ? { width: clip.optimized.width, height: clip.optimized.height }
        : callVideoSize(clip);
    let audioPlayer = null;
    let videoPlayer = null;
    let audioResource = null;
    let videoResource = null;
    try {
        audioPlayer = voip.createAudioPlayer();
        videoPlayer = videoMode ? voip.createVideoPlayer() : null;
        // Optimized clip: pre-encoded Annex-B + raw PCM pass straight
        // through, zero ffmpeg during the call. Raw clip (not
        // optimized yet / transcode failed): baileys-voip re-encodes
        // live, so pin it to the same low profile and optimize in
        // the background so the NEXT call is passthrough.
        if (videoMode && clip.h264Path) {
            videoResource = voip.createVideoResource(clip.h264Path, {
                ...size,
                fps: CALL_VIDEO.fps,
                bitrate: clip.optimized?.bitrate || CALL_VIDEO.bitrate,
                keyframeInterval: CALL_VIDEO.keyframeInterval,
                inputType: voip.VideoStreamType?.H264 ?? 'h264',
            });
        } else if (videoMode) {
            ensureOptimizedClip(options.rootDir, { log }).catch(() => {});
            videoResource = voip.createVideoResource(clip.path, {
                ...size,
                fps: CALL_VIDEO.fps,
                bitrate: CALL_VIDEO.bitrate,
                keyframeInterval: CALL_VIDEO.keyframeInterval,
            });
        }
        if (!videoMode && !clip.pcmPath) ensureOptimizedAudio(options.rootDir, { log }).catch(() => {});
        audioResource = clip.pcmPath
            ? voip.createAudioResource(clip.pcmPath, { inputType: voip.StreamType?.Raw ?? 'raw' })
            : voip.createAudioResource(clip.path);
    } catch (e) {
        log('[anticall] clip player setup failed:', shortError(e));
    }
    let call;
    const acceptStarted = Date.now();
    let acceptAttempts = 0;
    try {
        // Accept, with one same-call retry on transient/cold
        // failures. The relay dial already retries internally
        // (createRetryingDialer); this covers setup failures that
        // surface from accept itself. If the manager consumed the
        // offer, the retry throws "not ringing" and the original
        // reason is kept.
        for (;;) {
            acceptAttempts += 1;
            try {
                recordAttempt({ ...base, stage: 'accepting', acceptAttempts });
                const acceptPromise = offer.accept(videoMode ? { video: true, fps: CALL_VIDEO.fps } : { video: false });
                let timedOut = false;
                call = await Promise.race([
                    acceptPromise,
                    new Promise((_, reject) => {
                        const t = setTimeout(() => {
                            timedOut = true;
                            reject(new Error(`accept timed out after ${Math.round((options.acceptTimeoutMs || ACCEPT_TIMEOUT_MS) / 1000)}s (call setup never completed)`));
                        }, options.acceptTimeoutMs || ACCEPT_TIMEOUT_MS);
                        if (t.unref) t.unref();
                    }),
                ]).catch((e) => {
                    // If accept lands after the timeout, hang it up so the
                    // caller is not left in a silent answered call.
                    if (timedOut) acceptPromise.then((late) => { try { late.hangup(); } catch (_) {} }).catch(() => {});
                    throw e;
                });
                break;
            } catch (e) {
                const reason = shortError(e);
                const transient = /relay|dial|datachannel|auth_token|dtls|sctp|timed out|timeout|not connected|connection|closed|reset|unavailable/i.test(reason)
                    && !/not ringing|voice call/i.test(reason);
                if (acceptAttempts >= 2 || !transient) throw e;
                log(`[anticall] accept attempt ${acceptAttempts} failed (${reason}) — retrying once inside the same call`);
                recordAttempt({ ...base, stage: 'accept-retry', acceptAttempts, reason });
                await new Promise((r) => setTimeout(r, options.acceptRetryDelayMs ?? 150));
            }
        }
    } catch (e) {
        const reason = shortError(e);
        log('[anticall] accept failed:', reason);
        recordAttempt({
            ...base, stage: 'accept-failed', reason, acceptAttempts,
            acceptMs: Date.now() - acceptStarted,
            relayDialer: lastRelay?.dialer, relayAttempts: lastRelay?.attempts, relayMs: lastRelay?.ms,
        });
        // Silent fallback: reject best-effort (the engine may already
        // have consumed the offer, or the caller already hung up) and
        // send NOTHING to the caller — no clip, no message. The
        // reason is recorded above for `anticall status` only.
        try { audioResource?.destroy?.(); } catch (_) {}
        try { videoResource?.destroy?.(); } catch (_) {}
        await offer.reject().catch(() => {});
        return { action: 'accept-failed', reason, attemptNumber, coldStart: base.coldStart, acceptAttempts };
    }
    recordAttempt({
        ...base, stage: 'answered', acceptAttempts,
        acceptMs: Date.now() - acceptStarted,
        relayDialer: lastRelay?.dialer, relayAttempts: lastRelay?.attempts, relayMs: lastRelay?.ms,
    });
    log(`[anticall] call answered (call #${attemptNumber}${base.coldStart ? ', cold' : ''}, `
        + `accept ${((Date.now() - acceptStarted) / 1000).toFixed(1)}s), playing clip inside the call`);
    if (typeof call.on === 'function') {
        call.on('stateChange', (from, to) => {
            const status = to?.status || to;
            log(`[anticall] call state: ${from?.status || from} -> ${status}`);
            recordAttempt({ ...base, stage: `call-${String(status).toLowerCase()}` });
        });
        call.on('ended', () => {
            const endReason = call.state?.endReason;
            recordAttempt({ ...base, stage: 'call-ended', reason: endReason ? String(endReason) : undefined });
        });
    }
    if (audioPlayer) call.subscribe(audioPlayer);
    if (videoPlayer) call.subscribe(videoPlayer);
    if (videoPlayer && videoResource) {
        try { videoPlayer.play(videoResource); } catch (_) { /* silent clip */ }
    }
    if (audioPlayer && audioResource) {
        try { audioPlayer.play(audioResource); } catch (_) { /* silent clip */ }
    }
    // Call lasts exactly the clip: 30s clip = ~30s call, 1h = 1h.
    // +2s tail so the last frames/sound finish before hangup.
    const hangupMs = (clip.seconds || 30) * 1000 + 2000;
    const timer = setTimeout(() => { try { call.hangup(); } catch (_) {} }, hangupMs);
    if (timer.unref) timer.unref();
    return { action: videoMode ? 'answered-video' : 'answered-audio', size: videoMode ? size : undefined, seconds: clip.seconds || 30, hangupMs, attemptNumber, coldStart: base.coldStart, acceptAttempts };
}

// ── Fallback: silent reject ──────────────────────────────────────────
// No VoIP answer possible (stack not loaded, manager never claimed the
// offer, plain anticall on): reject the call and send NOTHING to the
// caller — no clip, no "calls not accepted" text, even when the
// caller hangs up before/during handling (non-offer events ignored).
// Optional block action and owner diagnostics (recordAttempt) remain.
async function handleCallEvent(conn, call, config, options = {}) {
    if (!call || call.status !== 'offer') return { action: 'ignored' };
    if (!isOn(config, 'ANTI_CALL')) return { action: 'ignored' };
    const callerJid = call.from || call.chatId;
    const isVideo = !!call.isVideo;
    const isGroup = !!call.isGroup;
    recordAttempt({
        id: call.id, from: callerJid, isVideo, isGroup,
        stage: 'fallback-reject', reason: options.reason,
    });

    await conn.rejectCall(call.id, callerJid).catch(() => {});

    if (String(config.ANTI_CALL_ACTION || '').toLowerCase() === 'block'
        && callerJid && typeof conn.updateBlockStatus === 'function') {
        await conn.updateBlockStatus(callerJid, 'block').catch(() => {});
    }

    return { action: 'rejected' };
}

module.exports = {
    CLIP_DIR_NAME, MAX_CLIP_BYTES, MAX_CLIP_SECONDS, VOIP_PACKAGES, CALL_VIDEO,
    clipPaths, orientationOf, normalizeMeta, parseFfmpegProbe, probeClipFile,
    saveClip, loadClip, ensureOptimizedClip, clipSummary, formatVideoOn, formatAudioOn, parseAnticallArgs,
    saveAudioClip, loadAudioClip, ensureOptimizedAudio, deriveVideoPassthrough,
    buildDbPayload, persistClipsToDb, restoreClipsFromDb, syncClipsWithDb, dbSyncState,
    uploadClipToPrinceApi, downloadClipFromUrl,
    encodeChunks, decodeChunks, MAX_DB_BYTES,
    isOn, callVideoSize, ensureVoip, ensureVoipWithInstall, voipActive, voipState, installVoipDeps,
    handleVoipIncoming, handleCallEvent,
    shimSocketForVoip, recordAttempt, lastCallAttempt, formatLastAttempt,
    createRetryingDialer, warmDatachannel, prewarmClip, lastRelayInfo,
    RELAY_TIMEOUT_MS, RELAY_HEDGE_MS, ACCEPT_TIMEOUT_MS,
    markClaimed, isClaimed, waitForClaim, maskJid,
};
