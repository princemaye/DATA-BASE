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
const VOIP_PACKAGES = ['baileys@^7.3.0', 'baileys-voip@0.1.3', 'node-datachannel@^0.33.6'];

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
function formatVideoOn(meta, voipAvailable, reason) {
    const head = `✅ Anti-Call *video ON* — auto-detected video, clip saved${clipSummary(meta)}. `;
    if (voipAvailable) {
        return head + 'Incoming video calls will be answered and play it inside the call.';
    }
    const why = reason ? ` Reason: ${String(reason).replace(/\s+/g, ' ').slice(0, 220)}` : '';
    return head + 'Incoming video calls will be rejected and this clip sent instead — in-call playback could not load on this host/Baileys, so the clip is delivered as a video message.' + why;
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

// ── Diagnostics: last call attempt ───────────────────────────────────
// The owner cannot see host logs from WhatsApp, so every stage of the
// last call (offer seen, manager claimed it, accept ok/failed + reason,
// fallback taken) is recorded here and shown by `anticall status`.
let lastAttempt = null;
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
// 'call' watchdog waits for this before falling back to reject+clip,
// so a manager that never sees the offer cannot leave calls ringing.
function markClaimed(id, stage) {
    if (id) recordAttempt({ id, stage: stage || 'claimed-by-voip' });
}
function isClaimed(id) { return !!id && claimedCalls.has(id); }
async function waitForClaim(id, timeoutMs = 6000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (isClaimed(id)) return true;
        await new Promise((r) => setTimeout(r, 200));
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
            // Native relay dialer if it loads; otherwise the pure-UDP
            // dialer (also what Android-identity sessions need, since
            // their relays carry no auth_token for the data channel).
            let managerOptions;
            let dialer = 'node-datachannel';
            try {
                await (options.loadDatachannel || (() => import('node-datachannel')))();
            } catch (e) {
                if (typeof voip.createUdpDialer !== 'function') throw e;
                managerOptions = { dialRelay: voip.createUdpDialer() };
                dialer = 'udp (node-datachannel unavailable)';
                log(`[anticall] node-datachannel unavailable (${shortError(e)}), using UDP relay dialer`);
            }
            if ((options.forceUdp || String(process.env.ANTICALL_DIALER || '').toLowerCase() === 'udp')
                && typeof voip.createUdpDialer === 'function') {
                managerOptions = { dialRelay: voip.createUdpDialer() };
                dialer = 'udp (ANTICALL_DIALER=udp)';
            }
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
                handleVoipIncoming(offer, config, { ...options, voip, conn, dialer })
                    .then(async (result) => {
                        // Relay/dialer failures (e.g. Android-identity
                        // relays with no auth_token for the data
                        // channel) will fail every call the same way:
                        // rebuild the manager once on the UDP dialer.
                        if (result?.action === 'accept-failed'
                            && /relay|dial|datachannel|auth_token|dtls|sctp/i.test(result.reason || '')
                            && !dialer.startsWith('udp') && !options.triedUdp
                            && typeof voip.createUdpDialer === 'function') {
                            log('[anticall] relay dialer failed, rebuilding voip manager with UDP dialer');
                            try { await manager.destroy?.(); } catch (_) {}
                            voipStateByConn.delete(conn);
                            const rebuilt = await ensureVoip(conn, config,
                                { ...options, forceUdp: true, triedUdp: true });
                            log(`[anticall] voip rebuilt for next call: ${rebuilt.active ? rebuilt.dialer : rebuilt.reason}`);
                        }
                    })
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
            const state = { active: true, manager, voip, dialer, shimmed };
            voipStateByConn.set(conn, state);
            log(`[anticall] baileys-voip call manager active (dialer: ${dialer})`);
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
    const clip = (options.loadClip || loadClip)(options.rootDir);
    const base = {
        id: offer.id, from: offer.from || offer.caller,
        isVideo: !!offer.isVideo, isGroup: !!offer.isGroup, dialer: options.dialer,
    };
    recordAttempt({ ...base, stage: 'incoming-seen' });
    log(`[anticall] incoming ${base.isVideo ? 'video' : 'audio'}${base.isGroup ? ' group' : ''} call from ${maskJid(base.from)}`);
    const videoMode = isOn(config, 'ANTI_CALL') && isOn(config, 'ANTI_CALL_VIDEO')
        && offer.isVideo && !offer.isGroup && clip;
    if (!videoMode) {
        const reason = !isOn(config, 'ANTI_CALL') ? 'anti-call is OFF'
            : !isOn(config, 'ANTI_CALL_VIDEO') ? 'video clip mode is OFF'
            : !offer.isVideo ? 'offer is not video (isVideo=false)'
            : offer.isGroup ? 'group call'
            : 'no saved clip';
        if (isOn(config, 'ANTI_CALL')) await offer.reject().catch(() => {});
        recordAttempt({ ...base, stage: isOn(config, 'ANTI_CALL') ? 'rejected' : 'ignored', reason });
        return { action: isOn(config, 'ANTI_CALL') ? 'rejected' : 'ignored', reason };
    }
    let call;
    try {
        recordAttempt({ ...base, stage: 'accepting' });
        const acceptPromise = offer.accept({ video: true, fps: 15 });
        let timedOut = false;
        call = await Promise.race([
            acceptPromise,
            new Promise((_, reject) => {
                const t = setTimeout(() => {
                    timedOut = true;
                    reject(new Error('accept timed out after 25s (call setup never completed)'));
                }, options.acceptTimeoutMs || 25000);
                if (t.unref) t.unref();
            }),
        ]).catch((e) => {
            // If accept lands after the timeout, hang it up so the
            // caller is not left in a silent answered call.
            if (timedOut) acceptPromise.then((late) => { try { late.hangup(); } catch (_) {} }).catch(() => {});
            throw e;
        });
    } catch (e) {
        const reason = shortError(e);
        log('[anticall] accept failed:', reason);
        recordAttempt({ ...base, stage: 'accept-failed', reason });
        // Fallback so the caller still gets the clip: reject (best
        // effort — the engine may already have consumed the offer)
        // and send the saved clip as a video message.
        await offer.reject().catch(() => {});
        const conn = options.conn;
        if (conn && base.from && typeof conn.sendMessage === 'function') {
            await conn.sendMessage(base.from, {
                video: fs.readFileSync(clip.path),
                mimetype: clip.mimetype || 'video/mp4',
                caption: '📞 *Anti-Call*\nVideo calls are not accepted here.',
            }).catch(() => {});
        }
        return { action: 'accept-failed', reason };
    }
    recordAttempt({ ...base, stage: 'answered' });
    log('[anticall] call answered, playing clip inside the call');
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
    recordAttempt({
        id: call.id, from: callerJid, isVideo, isGroup,
        stage: 'fallback-reject', reason: options.reason,
    });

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
    isOn, callVideoSize, ensureVoip, ensureVoipWithInstall, voipActive, voipState, installVoipDeps,
    handleVoipIncoming, handleCallEvent,
    shimSocketForVoip, recordAttempt, lastCallAttempt, formatLastAttempt,
    markClaimed, isClaimed, waitForClaim, maskJid,
};
