// WhatsApp sound stickers (Dec 2026 rollout).
//
// A sound sticker is NOT audio inside the WebP. It is two separately
// uploaded media files linked in one protobuf message:
//
//   Message.audioStickerMessage (field 134, FutureProofMessage)
//     └─ message (1): Message
//          └─ stickerMessage (26): StickerMessage
//               ├─ premium (24) = 0
//               ├─ emojis (25) = "🔊"
//               └─ audioMessage (26): AudioMessage (Ogg/Opus)
//
// prince-baileys (keithbaileys 1.1.7) has neither field 134 nor
// StickerMessage.audioMessage in its proto (verified against the
// published package), and wa-sticker-formatter 4.4.4 predates
// patchBaileysProto (that landed in 5.1.0). So, like lib/chat-theme.js
// does for chatThemeSetting, the proto encode/fromObject/create/decode
// are patched at runtime, in memory only. If a future Baileys ships
// the fields natively (or a sendAudioSticker/sendSoundSticker method),
// those are used instead and the patch is skipped.
//
// Relay-shape mechanism adapted from the working reference the
// user supplied (Kerm / KG TECH sticker.js) — credit to them.
// Relay shape matters (fixed 2026-12-31 from a working reference
// implementation the user supplied): relayMessage must receive
// { stickerMessage: { ..., audioMessage } } so Baileys' send path
// still sees a sticker and emits the media stanza/mediatype;
// Message.encode rewrites it into the field-134 envelope on the
// wire. Relaying { audioStickerMessage } directly (our old shape)
// sent the wrong stanza and clients showed it silent. No guessed
// contextInfo marker/mediaDomainInfo fields are added on send;
// the decode patch still reads them when other clients send them.
// The decode patch MUST be installed before the socket connects
// (index.js / lib/msg.js call ensurePatched at load): patching
// only on send meant incoming field 134 / StickerMessage field 26
// were dropped at decode, so a replied audio sticker looked
// identical to a silent one (same url/sha, no audio field).
//
// Recipients tap the sticker (speaker icon) to play the sound.
// Rollout caveat: Meta is enabling sound-sticker consumption
// gradually; older WhatsApp versions may show a silent sticker or an
// empty message, which is why callers fall back to a silent sticker
// whenever this path fails.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { findFfmpeg, readStickerExif, repackStickerExif } = require('./sticker-convert');

const AUDIO_MAX_BYTES = 950 * 1024;
const STICKER_MAX_BYTES = 950 * 1024;
const DEFAULT_SECONDS = 30; // matches videoToAnimatedSticker auto-trim cap

let baileysModule;
try { baileysModule = require('prince-baileys'); } catch (_) { baileysModule = null; }

function loadBaileys() {
    if (baileysModule) return baileysModule;
    try {
        baileysModule = require('prince-baileys');
    } catch (_) {
        return null;
    }
    return baileysModule;
}

function hasNativeProtoFields(p) {
    const M = p && p.Message;
    return !!(M && M.fields && M.fields.audioStickerMessage &&
        M.StickerMessage && M.StickerMessage.fields && M.StickerMessage.fields.audioMessage);
}

function hasNativeSoundSticker(conn, baileys) {
    if (conn && (typeof conn.sendAudioSticker === 'function' ||
        typeof conn.sendSoundSticker === 'function')) return true;
    const b = baileys || loadBaileys();
    return hasNativeProtoFields(b && b.proto);
}

// ── Minimal protobuf field scanner (for the decode patch) ────────
function readVarint(buf, offset) {
    let result = 0n;
    let shift = 0n;
    let pos = offset;
    while (pos < buf.length) {
        const byte = buf[pos++];
        result |= BigInt(byte & 0x7f) << shift;
        if (!(byte & 0x80)) return { value: result, next: pos };
        shift += 7n;
        if (shift > 70n) break;
    }
    throw new Error('truncated varint');
}

// Returns [{ field, wire, bytes (wire 2), varint (wire 0) }].
function scanFields(buf) {
    const fields = [];
    let pos = 0;
    while (pos < buf.length) {
        const tag = readVarint(buf, pos);
        pos = tag.next;
        const field = Number(tag.value >> 3n);
        const wire = Number(tag.value & 7n);
        if (wire === 0) {
            const v = readVarint(buf, pos);
            pos = v.next;
            fields.push({ field, wire, varint: v.value });
        } else if (wire === 2) {
            const len = readVarint(buf, pos);
            pos = len.next;
            const end = pos + Number(len.value);
            if (end > buf.length) throw new Error('truncated length-delimited field');
            fields.push({ field, wire, bytes: buf.subarray(pos, end) });
            pos = end;
        } else if (wire === 1) {
            fields.push({ field, wire, bytes: buf.subarray(pos, pos + 8) });
            pos += 8;
        } else if (wire === 5) {
            fields.push({ field, wire, bytes: buf.subarray(pos, pos + 4) });
            pos += 4;
        } else {
            throw new Error(`unsupported wire type ${wire}`);
        }
    }
    return fields;
}

// Bytes a generated decode(reader, length) call is about to consume,
// without consuming them. Handles Buffer/Uint8Array input and
// protobufjs Reader objects ({ buf, pos, len }).
function peekDecodeBytes(reader, length) {
    try {
        if (Buffer.isBuffer(reader) || reader instanceof Uint8Array) {
            const buf = Buffer.from(reader);
            return length ? buf.subarray(0, length) : buf;
        }
        if (reader && reader.buf) {
            const buf = Buffer.from(reader.buf);
            const start = reader.pos || 0;
            const end = length ? start + length : (reader.len || buf.length);
            return buf.subarray(start, end);
        }
    } catch (_) {}
    return null;
}

// ── Proto patch (Message 134, StickerMessage 24/25/26) ───────────
function patchProto(p) {
    const M = p && p.Message;
    if (!M || M.__princeSoundStickerPatched) return false;
    if (hasNativeProtoFields(p)) {
        M.__princeSoundStickerPatched = true;
        return false;
    }
    const SM = M.StickerMessage;
    const AM = M.AudioMessage;
    if (!SM || !AM) return false;

    // StickerMessage: premium (24, varint), emojis (25, string),
    // audioMessage (26, AudioMessage).
    if (typeof SM.encode === 'function') {
        const prevEncode = SM.encode;
        SM.encode = function (message, writer) {
            const audio = message && message.audioMessage;
            const emojis = message && message.emojis;
            const premium = message && message.premium;
            if (message) {
                if (audio) delete message.audioMessage;
                if (emojis != null) delete message.emojis;
                if (premium != null) delete message.premium;
            }
            const w = prevEncode.call(this, message, writer);
            if (message) {
                if (premium != null) { message.premium = premium; w.uint32(192).uint32(premium ? 1 : 0); }
                if (emojis != null) {
                    message.emojis = emojis;
                    for (const emoji of [].concat(emojis)) w.uint32(202).string(String(emoji));
                }
                if (audio) {
                    message.audioMessage = audio;
                    AM.encode(audio, w.uint32(210).fork()).ldelim();
                }
            }
            return w;
        };
    }
    for (const fn of ['fromObject', 'create']) {
        if (typeof SM[fn] === 'function') {
            const prev = SM[fn];
            SM[fn] = function (object) {
                const msg = prev.call(this, object);
                if (object) {
                    if (object.premium != null) msg.premium = object.premium;
                    if (object.emojis != null) msg.emojis = object.emojis;
                    if (object.audioMessage) {
                        msg.audioMessage = typeof AM.fromObject === 'function' && fn === 'fromObject'
                            ? AM.fromObject(object.audioMessage)
                            : object.audioMessage;
                    }
                }
                return msg;
            };
        }
    }
    if (typeof SM.decode === 'function') {
        const prevDecode = SM.decode;
        SM.decode = function (reader, length) {
            const bytes = peekDecodeBytes(reader, length);
            const msg = prevDecode.call(this, reader, length);
            if (bytes) {
                try {
                    for (const f of scanFields(bytes)) {
                        if (f.field === 24 && f.wire === 0) msg.premium = Number(f.varint);
                        else if (f.field === 25 && f.wire === 2) {
                            (msg.emojis = msg.emojis || []).push(f.bytes.toString('utf8'));
                        } else if (f.field === 26 && f.wire === 2 && typeof AM.decode === 'function') {
                            msg.audioMessage = AM.decode(f.bytes);
                        }
                    }
                } catch (_) {}
            }
            return msg;
        };
    }

    // ContextInfo: mediaDomainInfo (74) + audio-sticker marker (82).
    // keithbaileys ContextInfo may already know 74; only append what
    // its encode would drop, and never double-encode.
    const CI = p.ContextInfo;
    if (CI && typeof CI.encode === 'function' && !CI.__princeSoundStickerPatched) {
        const ciFields = CI.fields || {};
        const prevCiEncode = CI.encode;
        CI.encode = function (message, writer) {
            const mdi = message && message.mediaDomainInfo;
            const marker = message && message.__audioStickerMarker;
            const stripMdi = mdi && !ciFields.mediaDomainInfo;
            if (message) {
                if (stripMdi) delete message.mediaDomainInfo;
                if (marker != null) delete message.__audioStickerMarker;
            }
            const w = prevCiEncode.call(this, message, writer);
            if (message) {
                if (stripMdi) {
                    message.mediaDomainInfo = mdi;
                    const sub = w.uint32(594).fork(); // field 74, wire 2
                    sub.uint32(8).uint32(mdi.domain != null ? mdi.domain : 1);
                    if (mdi.mediaKey) sub.uint32(18).bytes(toBuffer(mdi.mediaKey));
                    sub.ldelim();
                }
                if (marker != null) {
                    message.__audioStickerMarker = marker;
                    // field 82, wire 2, body = varint(13001) as captured
                    w.uint32(658).bytes(encodeVarint(marker));
                }
            }
            return w;
        };
        for (const fn of ['fromObject', 'create']) {
            if (typeof CI[fn] === 'function') {
                const prev = CI[fn];
                CI[fn] = function (object) {
                    const msg = prev.call(this, object);
                    if (object) {
                        if (object.mediaDomainInfo && !msg.mediaDomainInfo) msg.mediaDomainInfo = object.mediaDomainInfo;
                        if (object.__audioStickerMarker != null) msg.__audioStickerMarker = object.__audioStickerMarker;
                    }
                    return msg;
                };
            }
        }
        if (typeof CI.decode === 'function') {
            const prevCiDecode = CI.decode;
            CI.decode = function (reader, length) {
                const bytes = peekDecodeBytes(reader, length);
                const msg = prevCiDecode.call(this, reader, length);
                if (bytes) {
                    try {
                        for (const f of scanFields(bytes)) {
                            if (f.field === 74 && f.wire === 2 && !msg.mediaDomainInfo) {
                                const inner = scanFields(f.bytes);
                                msg.mediaDomainInfo = {
                                    domain: Number(inner.find((x) => x.field === 1)?.varint ?? 1),
                                    mediaKey: inner.find((x) => x.field === 2)?.bytes,
                                };
                            } else if (f.field === 82 && f.wire === 2) {
                                try { msg.__audioStickerMarker = Number(readVarint(f.bytes, 0).value); } catch (_) {}
                            }
                        }
                    } catch (_) {}
                }
                return msg;
            };
        }
        CI.__princeSoundStickerPatched = true;
    }

    // Message: audioStickerMessage (134, FutureProofMessage{ message }).
    if (typeof M.encode === 'function') {
        const prevEncode = M.encode;
        M.encode = function (message, writer) {
            const wrapper = message && message.audioStickerMessage;
            // Relayed shape is { stickerMessage: { audioMessage } }
            // (so Baileys emits the sticker media stanza); rewrite
            // it into the native field-134 envelope here, on wire.
            const sticker = !wrapper && message && message.stickerMessage;
            const soundSticker = sticker && sticker.audioMessage ? sticker : null;
            if (wrapper) delete message.audioStickerMessage;
            if (soundSticker) delete message.stickerMessage;
            const w = prevEncode.call(this, message, writer);
            if (wrapper) message.audioStickerMessage = wrapper;
            if (soundSticker) message.stickerMessage = soundSticker;
            const inner = wrapper ? wrapper.message
                : soundSticker ? { stickerMessage: soundSticker } : null;
            if (inner) {
                const sub = w.uint32(1074).fork(); // field 134, wire 2
                prevEncode.call(M, inner, sub.uint32(10).fork()).ldelim(); // original encode: no re-wrap
                sub.ldelim();
            }
            return w;
        };
    }
    for (const fn of ['fromObject', 'create']) {
        if (typeof M[fn] === 'function') {
            const prev = M[fn];
            M[fn] = function (object) {
                const msg = prev.call(this, object);
                if (object && object.audioStickerMessage) {
                    const inner = object.audioStickerMessage.message;
                    msg.audioStickerMessage = {
                        message: inner
                            ? (fn === 'fromObject' && typeof M.fromObject === 'function'
                                ? M.fromObject(inner)
                                : inner)
                            : inner,
                    };
                }
                return msg;
            };
        }
    }
    if (typeof M.decode === 'function') {
        const prevDecode = M.decode;
        M.decode = function (reader, length) {
            const bytes = peekDecodeBytes(reader, length);
            const msg = prevDecode.call(this, reader, length);
            if (bytes) {
                try {
                    for (const f of scanFields(bytes)) {
                        if (f.field === 134 && f.wire === 2) {
                            const inner = scanFields(f.bytes).find((x) => x.field === 1 && x.wire === 2);
                            msg.audioStickerMessage = {
                                message: inner ? M.decode(inner.bytes) : undefined,
                            };
                        }
                    }
                } catch (_) {}
            }
            return msg;
        };
    }

    M.__princeSoundStickerPatched = true;
    return true;
}

function ensurePatched(baileys) {
    try {
        const b = baileys || loadBaileys();
        if (b) patchProto(b.proto);
    } catch (_) {}
}

// ── Audio extraction ─────────────────────────────────────────────
function runFfmpeg(ffmpegBin, args, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
        const proc = spawn(ffmpegBin, args);
        let stderr = '';
        const timer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch (_) {}
            reject(new Error('ffmpeg timed out'));
        }, timeoutMs);
        if (proc.stderr) proc.stderr.on('data', (d) => { stderr += d; if (stderr.length > 8000) stderr = stderr.slice(-8000); });
        proc.on('error', (err) => { clearTimeout(timer); reject(err); });
        proc.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0) return resolve(stderr);
            const tail = stderr.trim().split('\n').slice(-3).join(' ');
            reject(new Error(`ffmpeg exited ${code}${tail ? `: ${tail}` : ''}`));
        });
    });
}

// 64-bucket RMS waveform (0-100) like WhatsApp voice notes carry.
// Best-effort: returns undefined when it cannot be computed.
async function computeWaveform(tmpIn, ffmpegBin, seconds) {
    const tmpRaw = `${tmpIn}.pcm`;
    try {
        await runFfmpeg(ffmpegBin, [
            '-y', '-i', tmpIn, '-t', String(seconds),
            '-vn', '-map', '0:a:0', '-ac', '1', '-ar', '8000',
            '-f', 's16le', tmpRaw,
        ]);
        const pcm = fs.readFileSync(tmpRaw);
        const samples = Math.floor(pcm.length / 2);
        if (!samples) return undefined;
        const buckets = 64;
        const per = Math.max(1, Math.floor(samples / buckets));
        const waveform = Buffer.alloc(buckets);
        let peak = 0;
        const rms = [];
        for (let i = 0; i < buckets; i++) {
            let sum = 0;
            const start = i * per;
            const end = Math.min(samples, start + per);
            for (let j = start; j < end; j++) {
                const v = pcm.readInt16LE(j * 2) / 32768;
                sum += v * v;
            }
            const value = Math.sqrt(sum / Math.max(1, end - start));
            rms.push(value);
            if (value > peak) peak = value;
        }
        if (!peak) return undefined;
        for (let i = 0; i < buckets; i++) waveform[i] = Math.round((rms[i] / peak) * 100);
        return waveform;
    } catch (_) {
        return undefined;
    } finally {
        try { fs.unlinkSync(tmpRaw); } catch (_) {}
    }
}

// Extract the source video's own audio as Ogg/Opus 48kHz mono.
// Returns { audio, seconds, waveform } or null when the source has
// no audio track (GIF, silent video) so the caller sends a silent
// sticker. Throws only on unexpected ffmpeg failure.
async function extractStickerAudio(buffer, { ffmpegBin = findFfmpeg(), seconds = DEFAULT_SECONDS } = {}) {
    if (!buffer?.length) return null;
    const cap = Math.min(Math.max(1, Number(seconds) || DEFAULT_SECONDS), DEFAULT_SECONDS);
    const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const tmpIn = path.join(os.tmpdir(), `snd_in_${id}`);
    fs.writeFileSync(tmpIn, buffer);
    try {
        // Longer sound, lower bitrate: 30s at 64k would exceed
        // WhatsApp's 256KB sound guideline; 40k keeps it ~150KB.
        for (const bitrate of (cap > 20 ? ['40k', '32k'] : ['64k', '32k'])) {
            const tmpOut = path.join(os.tmpdir(), `snd_out_${id}_${bitrate}.ogg`);
            try {
                await runFfmpeg(ffmpegBin, [
                    '-y', '-i', tmpIn,
                    '-t', String(cap),
                    '-vn', '-map', '0:a:0',
                    '-c:a', 'libopus', '-b:a', bitrate,
                    '-ar', '48000', '-ac', '1',
                    tmpOut,
                ]);
                const audio = fs.readFileSync(tmpOut);
                if (!audio.length) return null;
                if (audio.length <= AUDIO_MAX_BYTES) {
                    const waveform = await computeWaveform(tmpIn, ffmpegBin, cap);
                    return { audio, seconds: Math.max(1, Math.ceil(cap)), waveform };
                }
            } catch (e) {
                // No audio stream (GIF / silent video): ffmpeg fails
                // mapping 0:a:0. That is a silent sticker, not an error.
                if (/matches no streams|Stream map .* matches no|does not contain any stream|Output file does not contain|Failed to set value '0:a:0' for option 'map'/i.test(e.message || '')) {
                    return null;
                }
                throw e;
            } finally {
                try { fs.unlinkSync(tmpOut); } catch (_) {}
            }
        }
        return null; // still too large even at 32k: silent sticker
    } finally {
        try { fs.unlinkSync(tmpIn); } catch (_) {}
    }
}

// ── Message building / sending ───────────────────────────────────
function toBuffer(value) {
    if (!value) return value;
    if (Buffer.isBuffer(value)) return value;
    if (value instanceof Uint8Array) return Buffer.from(value);
    if (typeof value === 'string') return Buffer.from(value, 'base64');
    if (value.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data);
    return value;
}

function encodeVarint(n) {
    let v = BigInt(n);
    const bytes = [];
    do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; bytes.push(b); } while (v);
    return Buffer.from(bytes);
}

// Stamp the WebP EXIF with the sound hash clients check before
// showing the speaker. Preserves existing pack/author.
function addSoundStickerExif(sticker, audio) {
    const existing = readStickerExif(sticker) || {};
    return repackStickerExif(
        sticker,
        existing['sticker-pack-name'] || 'Sticker',
        existing['sticker-pack-publisher'] || 'Bot',
        {
            ...(existing['sticker-pack-id'] ? { 'sticker-pack-id': existing['sticker-pack-id'] } : {}),
            emojis: ['🔊'],
            'sound-sha256': crypto.createHash('sha256').update(audio).digest('base64'),
        },
    );
}

// Pull { stickerMessage, audioMessage } out of any shape a sound
// sticker arrives in: wrapped message, unwrapped stickerMessage
// with embedded audio, or the parsed quoted object from lib/msg.js.
function extractSoundSticker(input) {
    if (!input || typeof input !== 'object') return null;
    const candidates = [
        input.audioStickerMessage?.message?.stickerMessage,
        input.message?.audioStickerMessage?.message?.stickerMessage,
        input.stickerMessage,
        input.message?.stickerMessage,
        input.msg?.audioMessage ? input.msg : null,
        input.quoted?.msg?.audioMessage ? input.quoted.msg : null,
    ];
    for (const stickerMessage of candidates) {
        if (stickerMessage?.audioMessage) {
            return { stickerMessage, audioMessage: stickerMessage.audioMessage };
        }
    }
    return null;
}

function buildSoundStickerContent(stickerMessage, audioMessage) {
    // Relay as stickerMessage (Baileys media stanza); encode
    // rewrites to audioStickerMessage field 134 on the wire.
    return {
        stickerMessage: {
            ...stickerMessage,
            premium: 0,
            emojis: ['🔊'],
            audioMessage,
        },
        messageContextInfo: { messageSecret: crypto.randomBytes(32) },
    };
}

function quotedContextInfo(quoted, userJid) {
    if (!quoted || !quoted.key || !quoted.message) return null;
    const participant = quoted.key.fromMe
        ? userJid
        : quoted.participant || quoted.key.participant || quoted.key.remoteJid;
    if (!participant || !quoted.key.id) return null;
    return {
        participant: String(participant).replace(/:\d+(?=@)/, ''),
        stanzaId: quoted.key.id,
        quotedMessage: quoted.message,
    };
}

// Upload sticker + audio separately and relay the sound-sticker
// message. Throws on any failure so the caller can fall back to a
// silent sticker — the user must never lose the sticker.
async function sendSoundSticker(conn, jid, { sticker, audio, seconds, waveform, quoted, userJid } = {}, baileys) {
    if (!sticker?.length || !audio?.length) throw new Error('sound sticker needs sticker and audio buffers');
    if (sticker.length > STICKER_MAX_BYTES) throw new Error('sticker too large for sound sticker');
    if (audio.length > AUDIO_MAX_BYTES) throw new Error('audio too large for sound sticker');

    if (conn && typeof conn.sendAudioSticker === 'function') {
        await conn.sendAudioSticker(jid, sticker, audio, { quoted });
        return 'native';
    }
    if (conn && typeof conn.sendSoundSticker === 'function') {
        await conn.sendSoundSticker(jid, sticker, audio, { quoted });
        return 'native';
    }

    const b = baileys || loadBaileys();
    if (!b || typeof b.prepareWAMessageMedia !== 'function') {
        throw new Error('prepareWAMessageMedia unavailable');
    }
    if (!conn || typeof conn.waUploadToServer !== 'function' ||
        typeof conn.relayMessage !== 'function') {
        throw new Error('waUploadToServer/relayMessage unavailable on this connection');
    }
    ensurePatched(b);
    // EXIF sound-sha256 must match the exact audio bytes uploaded.
    try { sticker = addSoundStickerExif(sticker, audio); } catch (_) {}
    if (sticker.length > STICKER_MAX_BYTES) throw new Error('sticker too large for sound sticker');

    const me = userJid || conn.user?.id;
    const { audioMessage } = await b.prepareWAMessageMedia(
        {
            audio,
            mimetype: 'audio/ogg; codecs=opus',
            ptt: false,
            seconds: Math.max(1, Math.ceil(Number(seconds) || DEFAULT_SECONDS)),
            ...(waveform ? { waveform } : {}),
        },
        { upload: conn.waUploadToServer },
    );
    // Plain audio/ogg renders silently; the codec parameter is required.
    audioMessage.mimetype = 'audio/ogg; codecs=opus';
    audioMessage.ptt = false;
    if (waveform && !audioMessage.waveform) audioMessage.waveform = waveform;

    const { stickerMessage } = await b.prepareWAMessageMedia(
        { sticker, isAnimated: true, width: 512, height: 512, mimetype: 'image/webp' },
        { upload: conn.waUploadToServer },
    );
    stickerMessage.isAnimated = true;
    stickerMessage.width = 512;
    stickerMessage.height = 512;
    stickerMessage.mimetype = 'image/webp';
    if (!stickerMessage.stickerSentTs) stickerMessage.stickerSentTs = Date.now();
    const contextInfo = quotedContextInfo(quoted, me);
    if (contextInfo) {
        stickerMessage.contextInfo = {
            ...(stickerMessage.contextInfo || {}),
            ...contextInfo,
        };
    }

    const content = buildSoundStickerContent(stickerMessage, audioMessage);
    const messageId = typeof b.generateMessageIDV2 === 'function'
        ? b.generateMessageIDV2(me)
        : crypto.randomBytes(16).toString('hex').toUpperCase();
    await conn.relayMessage(jid, content, { messageId });
    return 'relay';
}

// Parse `.sticker` args: --full/--pad, --crop, --nosound/--silent,
// rest is the pack name.
function parseStickerArgs(q) {
    const text = String(q || '');
    return {
        crop: !/--(full|pad)\b/.test(text),
        sound: !/--(nosound|no-sound|silent)\b/.test(text),
        packName: text.replace(/--(crop|full|pad|nosound|no-sound|silent)\b/g, '').trim(),
    };
}

module.exports = {
    AUDIO_MAX_BYTES,
    STICKER_MAX_BYTES,
    DEFAULT_SECONDS,
    loadBaileys,
    hasNativeProtoFields,
    hasNativeSoundSticker,
    patchProto,
    ensurePatched,
    scanFields,
    extractStickerAudio,
    buildSoundStickerContent,
    addSoundStickerExif,
    extractSoundSticker,
    encodeVarint,
    toBuffer,
    quotedContextInfo,
    sendSoundSticker,
    parseStickerArgs,
};
