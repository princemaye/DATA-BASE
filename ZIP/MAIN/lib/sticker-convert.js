// Video/GIF -> animated WhatsApp sticker and sticker -> video conversion.
//
// V6 (Testm Cmds/Sticker.js) preprocesses a replied video with ffmpeg and
// lets wa-sticker-formatter build the animated WebP, retrying at lower
// fps/quality when the result is too large. V5 used to encode libwebp_anim
// itself and then feed that WebP back into wa-sticker-formatter, which
// cannot take WebP input reliably (animated stickers came out broken or
// flattened). Here the animated WebP from ffmpeg is sent as-is, with the
// pack/author EXIF chunk appended directly (same layout V6's take/repack
// helper writes), so frames are never re-encoded or lost.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execSync } = require('child_process');

function findFfmpeg() {
    try {
        const staticPath = require('ffmpeg-static');
        if (staticPath && fs.existsSync(staticPath)) return staticPath;
    } catch (_) {}
    if (fs.existsSync('/app/vendor/ffmpeg/ffmpeg')) return '/app/vendor/ffmpeg/ffmpeg';
    try { return execSync('which ffmpeg').toString().trim(); } catch (_) {}
    return 'ffmpeg';
}

function runFfmpeg(ffmpegBin, args, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
        const proc = spawn(ffmpegBin, args);
        let stderr = '';
        const timer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch (_) {}
            reject(new Error('ffmpeg timed out'));
        }, timeoutMs);
        if (proc.stderr) proc.stderr.on('data', (d) => { stderr += d; });
        proc.on('error', (err) => { clearTimeout(timer); reject(err); });
        proc.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0) return resolve();
            const tail = stderr.trim().split('\n').slice(-3).join(' ');
            reject(new Error(`ffmpeg exited ${code}${tail ? `: ${tail}` : ''}`));
        });
    });
}

function isAnimatedWebp(buffer) {
    if (!buffer || buffer.length < 50) return false;
    if (buffer.toString('ascii', 0, 4) !== 'RIFF' ||
        buffer.toString('ascii', 8, 12) !== 'WEBP') return false;
    return buffer.includes(Buffer.from('ANIM')) || buffer.includes(Buffer.from('ANMF'));
}

// Append/replace the WhatsApp sticker EXIF chunk (pack name + publisher)
// without touching image data, so animated stickers keep their frames.
// Read the WhatsApp EXIF JSON (tag 0x5741) from a sticker WebP, or null.
function readStickerExif(buffer) {
    try {
        if (!Buffer.isBuffer(buffer) || buffer.length < 12 ||
            buffer.toString('ascii', 0, 4) !== 'RIFF' ||
            buffer.toString('ascii', 8, 12) !== 'WEBP') return null;
        let offset = 12;
        while (offset + 8 <= buffer.length) {
            const fourcc = buffer.toString('ascii', offset, offset + 4);
            const size = buffer.readUInt32LE(offset + 4);
            const total = 8 + size + (size % 2);
            if (offset + total > buffer.length) return null;
            if (fourcc === 'EXIF') {
                const payload = buffer.subarray(offset + 8, offset + 8 + size);
                const start = payload.indexOf(0x7b); // '{'
                if (start < 0) return null;
                return JSON.parse(payload.subarray(start).toString('utf8').replace(/\0+$/, ''));
            }
            offset += total;
        }
    } catch (_) {}
    return null;
}

function repackStickerExif(buffer, packName, authorName, extra = {}) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12 ||
        buffer.toString('ascii', 0, 4) !== 'RIFF' ||
        buffer.toString('ascii', 8, 12) !== 'WEBP') {
        throw new Error('Not a WebP buffer');
    }
    const json = Buffer.from(JSON.stringify({
        'sticker-pack-id': `prince-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
        'sticker-pack-name': packName || 'Sticker',
        'sticker-pack-publisher': authorName || 'Bot',
        emojis: ['🤩', '🎉'],
        ...extra,
    }));
    const exifHeader = Buffer.from([
        0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00,
        0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
    ]);
    exifHeader.writeUInt32LE(json.length, 14);
    const exifPayload = Buffer.concat([exifHeader, json]);

    const chunks = [];
    let vp8xIndex = -1;
    let offset = 12;
    while (offset + 8 <= buffer.length) {
        const fourcc = buffer.toString('ascii', offset, offset + 4);
        const size = buffer.readUInt32LE(offset + 4);
        const total = 8 + size + (size % 2);
        if (offset + total > buffer.length) throw new Error('Corrupt WebP chunk');
        if (fourcc !== 'EXIF') {
            if (fourcc === 'VP8X') vp8xIndex = chunks.length;
            chunks.push(buffer.subarray(offset, offset + total));
        }
        offset += total;
    }
    if (!chunks.length) throw new Error('No WebP chunks found');
    // ffmpeg libwebp_anim output and WhatsApp stickers carry VP8X; without
    // it an EXIF chunk is not valid, so leave such buffers untouched.
    if (vp8xIndex < 0) return buffer;
    const vp8x = Buffer.from(chunks[vp8xIndex]);
    vp8x[8] = vp8x[8] | 0x08; // EXIF flag
    chunks[vp8xIndex] = vp8x;

    const exifChunkHeader = Buffer.alloc(8);
    exifChunkHeader.write('EXIF', 0, 'ascii');
    exifChunkHeader.writeUInt32LE(exifPayload.length, 4);
    chunks.push(exifPayload.length % 2
        ? Buffer.concat([exifChunkHeader, exifPayload, Buffer.from([0])])
        : Buffer.concat([exifChunkHeader, exifPayload]));

    const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), ...chunks]);
    const riffHeader = Buffer.alloc(8);
    riffHeader.write('RIFF', 0, 'ascii');
    riffHeader.writeUInt32LE(body.length, 4);
    return Buffer.concat([riffHeader, body]);
}

const STICKER_MAX_BYTES = 1024 * 1024; // fallback ceiling only (reference)
const STICKER_RETRY_BYTES = 500 * 1024; // reference target: animated sticker <500KB
// In-chat cap 40s (user: reference bot's max is 40s), auto-trim
// longer videos to the first 40s. The reference ladder targets
// <500KB and only accepts up to <1MB as a last fallback; our old
// ~950KB target shipped 17s stickers at ~895KB and clients showed
// them silent, so the 500KB target is part of the sound fix.
const STICKER_MAX_SECONDS = 40;

// Probe real duration via ffmpeg stderr (msg.seconds can be missing).
function probeSeconds(ffmpegBin, inputPath) {
    return new Promise((resolve) => {
        let stderr = '';
        let proc;
        try { proc = spawn(ffmpegBin, ['-i', inputPath]); } catch (_) { return resolve(0); }
        const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch (_) {} resolve(0); }, 15000);
        if (proc.stderr) proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
        proc.on('error', () => { clearTimeout(timer); resolve(0); });
        proc.on('close', () => {
            clearTimeout(timer);
            const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
            resolve(m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0);
        });
    });
}

// fps/quality ladder by clip length: longer clip, lower start, so a
// 30s sticker fits the size ceiling instead of failing. Last rungs
// shorten only as a size rescue for very busy video.
function stickerAttempts(secs) {
    // Reference ladder (Kerm), extended past its 20s for our 40s cap.
    const ladder = secs > 30
        ? [[5, 30], [4, 25], [3, 20], [2, 18], [2, 15]]
        : secs > 15
            ? [[6, 35], [5, 30], [4, 25], [3, 20], [2, 18]]
            : secs > 10
                ? [[8, 40], [6, 35], [5, 30], [4, 25], [3, 20]]
                : secs > 5
                    ? [[10, 50], [8, 40], [6, 35], [5, 30], [4, 25], [3, 20]]
                    : [[15, 70], [12, 60], [10, 50], [8, 45], [6, 40], [6, 30]];
    return ladder.map(([fps, quality]) => ({ fps, quality, seconds: secs }));
}

// Replied video/GIF -> animated sticker. Auto-trims to the first
// 40s (never rejects for length), 512x512, center-crop fills the
// square by default (crop:false pads the whole frame), retries at
// lower fps/quality until <500KB (reference target), accepting
// <1MB only as the reference's last fallback. The returned Buffer carries
// .durationSeconds (actual sticker length) so sound extraction
// can match it.
// Note: the WebP itself carries no audio; WhatsApp sound stickers
// link a separate Ogg/Opus upload in the message proto instead
// (lib/sound-sticker.js), so -an here is correct.
async function videoToAnimatedSticker(buffer, { pack, author, crop = true, ffmpegBin = findFfmpeg() } = {}) {
    if (!buffer?.length) throw new Error('Empty media buffer');
    const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const tmpIn = path.join(os.tmpdir(), `stk_in_${id}`);
    fs.writeFileSync(tmpIn, buffer);
    try {
        const probed = await probeSeconds(ffmpegBin, tmpIn);
        const secs = Math.min(STICKER_MAX_SECONDS, Math.max(1, probed || STICKER_MAX_SECONDS));
        const attempts = stickerAttempts(secs);
        let best = null;
        for (const { fps, quality, seconds } of attempts) {
            const tmpOut = path.join(os.tmpdir(), `stk_out_${id}_${fps}.webp`);
            const filter = crop
                ? `fps=${fps},scale=512:512:force_original_aspect_ratio=increase,crop=512:512`
                : `fps=${fps},scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;
            try {
                // Reference ffmpeg shape: -t before -i, -q:v,
                // -lossless 0, no preset/compression_level extras.
                await runFfmpeg(ffmpegBin, [
                    '-y', '-v', 'error', '-t', String(seconds), '-i', tmpIn, '-an',
                    '-vf', filter,
                    '-c:v', 'libwebp_anim', '-lossless', '0', '-q:v', String(quality),
                    '-loop', '0', '-f', 'webp',
                    tmpOut,
                ]);
                const webp = fs.readFileSync(tmpOut);
                if (!isAnimatedWebp(webp)) throw new Error('Conversion produced no animated WebP');
                best = repackStickerExif(webp, pack, author, { emojis: ['🔊'] });
                best.durationSeconds = Math.min(seconds, secs);
                if (best.length > 100 && best.length < STICKER_RETRY_BYTES) return best;
            } finally {
                try { fs.unlinkSync(tmpOut); } catch (_) {}
            }
        }
        if (best && best.length <= STICKER_MAX_BYTES) return best;
        throw new Error('Sticker too large. Try a shorter clip.');
    } finally {
        try { fs.unlinkSync(tmpIn); } catch (_) {}
    }
}

// Replied sticker -> video (animated) or image (static), V6 .tovideo
// behavior. ffmpeg decodes animated WebP directly, no frame extraction.
async function stickerToVideoOrImage(buffer, { ffmpegBin = findFfmpeg(), audioBuffer = null } = {}) {
    if (!buffer?.length) throw new Error('Empty media buffer');
    const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const tmpIn = path.join(os.tmpdir(), `tov_stk_${id}.webp`);
    fs.writeFileSync(tmpIn, buffer);
    const tmpAudio = audioBuffer?.length ? path.join(os.tmpdir(), `tov_aud_${id}.ogg`) : null;
    if (tmpAudio) fs.writeFileSync(tmpAudio, audioBuffer);
    try {
        if (!isAnimatedWebp(buffer) && !tmpAudio) {
            const tmpOut = path.join(os.tmpdir(), `tov_stk_${id}.png`);
            try {
                await runFfmpeg(ffmpegBin, ['-y', '-i', tmpIn, '-frames:v', '1', tmpOut]);
                return { kind: 'image', buffer: fs.readFileSync(tmpOut) };
            } finally {
                try { fs.unlinkSync(tmpOut); } catch (_) {}
            }
        }
        const tmpOut = path.join(os.tmpdir(), `tov_stk_${id}.mp4`);
        try {
            const animated = isAnimatedWebp(buffer);
            await runFfmpeg(ffmpegBin, [
                '-y',
                ...(animated ? ['-ignore_loop', '1'] : ['-loop', '1']),
                '-i', tmpIn,
                ...(tmpAudio ? ['-i', tmpAudio] : []),
                '-t', String(STICKER_MAX_SECONDS),
                '-vf', 'fps=15,scale=trunc(iw/2)*2:trunc(ih/2)*2',
                ...(tmpAudio
                    ? ['-map', '0:v:0', '-map', '1:a:0', '-c:a', 'aac', '-b:a', '96k', '-shortest']
                    : ['-an']),
                '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
                '-pix_fmt', 'yuv420p',
                '-movflags', '+faststart',
                tmpOut,
            ]);
            return { kind: 'video', buffer: fs.readFileSync(tmpOut) };
        } finally {
            try { fs.unlinkSync(tmpOut); } catch (_) {}
        }
    } finally {
        try { fs.unlinkSync(tmpIn); } catch (_) {}
        if (tmpAudio) { try { fs.unlinkSync(tmpAudio); } catch (_) {} }
    }
}

module.exports = {
    findFfmpeg,
    isAnimatedWebp,
    repackStickerExif,
    readStickerExif,
    videoToAnimatedSticker,
    stickerToVideoOrImage,
    STICKER_MAX_BYTES,
    STICKER_RETRY_BYTES,
    STICKER_MAX_SECONDS,
    stickerAttempts,
    probeSeconds,
};
