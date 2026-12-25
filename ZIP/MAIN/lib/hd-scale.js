// HD upscale scale parsing.
// Precise scales only: 2 = 2x, 4 = 4x. Bare `hd` defaults to 2x.
// Accepts: 2, 4, 2x, 4x, x2, x4, 2k, 4k, scale=2, scale:4
// Any other numeric scale token (1, 3, 5, 8, 2.5...) is an error,
// never silently remapped. Non-numeric words (assistant phrasing like
// "enhance this image") and image URLs are ignored.
function parseHdScale(q) {
    const tokens = String(q || "").trim().split(/\s+/).filter(Boolean);
    const found = [];
    for (const token of tokens) {
        if (/^https?:\/\//i.test(token)) continue;
        const m = token.match(/^(?:scale[=:]?)?x?(\d+(?:\.\d+)?)[xk]?$/i);
        if (m) found.push(m[1]);
    }
    if (!found.length) return { ok: true, scale: 2, explicit: false };
    const unique = [...new Set(found)];
    if (unique.length > 1) return { ok: false, error: "multiple", values: unique };
    const value = Number(unique[0]);
    if (value !== 2 && value !== 4) return { ok: false, error: "invalid", values: unique };
    return { ok: true, scale: value, explicit: true };
}

const HD_SCALE_USAGE =
    "🔍 Scale must be 2 or 4.\n" +
    "• Reply to an image: hd 2  (2x)\n" +
    "• Reply to an image: hd 4  (4x)\n" +
    "• Bare hd = 2x by default";

const HD_VIDEO_SCALE_USAGE =
    "🎬 Scale must be 2 or 4.\n" +
    "• Reply to a video: hdvideo 2  (2x)\n" +
    "• Reply to a video: hdvideo 4  (4x)\n" +
    "• Bare hdvideo = 2x by default\n" +
    "• Max 30 MB, 60 seconds, 1280x720";

module.exports = { parseHdScale, HD_SCALE_USAGE, HD_VIDEO_SCALE_USAGE };
