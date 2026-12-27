// ============================= PRINCE API COMMANDS =============================
// Commands powered by PrinceTech API (https://api.princetechn.com):
// anime data + reaction images, audio editing, image enhancement.
const { cmd } = require("../command");
const config = require("../config");
const axios = require("axios");
const { PRINCE_API_KEY } = require("../lib/prince-api");
const { PRESETS: IDE_PRESETS, parseIdeLyricsArgs, menuText: ideMenuText, encodePayload: ideEncode, decodePayload: ideDecode } = require("../lib/ide-lyrics-menu");
let storenumrepdata = null;
try { ({ storenumrepdata } = require("../lib/numreply-db")); } catch (_) {}
const { uploadToCatbox } = require("../lib/functions");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const API = "https://api.princetechn.com/api";

async function princeApi(path, params = {}, timeout = 180000) {
    const { data } = await axios.get(`${API}${path}`, {
        params: { apikey: PRINCE_API_KEY, ...params },
        timeout,
    });
    if (!data?.success) throw new Error(data?.error || data?.message || "Prince API returned no result");
    return data.result;
}

// AI generation (music/video) takes 1-3 minutes in ONE call — the request
// must stay open, so these get a 15-minute timeout, not the default 3.
const GEN_TIMEOUT = 900000;

function apiError(e) {
    if (e.code === "ECONNABORTED") return "Generation took too long and timed out. Try again.";
    return e.response?.data?.error || e.response?.data?.message || e.message;
}

// Resolve media input: a URL in the args, or the quoted media uploaded
// to a public URL the API can fetch.
async function mediaInputUrl(q, quoted, m, kind) {
    const urlArg = String(q || "").split(/\s+/).find((arg) => /^https?:\/\//i.test(arg));
    if (urlArg) return urlArg;
    const target = quoted?.download ? quoted : (m?.quoted?.download ? m.quoted : null);
    if (!target) return null;
    const type = target.type || target.mtype || "";
    const mime = target.mimetype || target.msg?.mimetype || "";
    if (!type.includes(kind) && !mime.startsWith(`${kind}/`)) return null;
    const buffer = await target.download();
    if (!buffer?.length) return null;
    const ext = (mime.split("/")[1] || (kind === "audio" ? "mp3" : "jpg")).split(";")[0];
    return uploadToCatbox(buffer, `prince-${kind}-${Date.now()}.${ext}`);
}


// WhatsApp cannot play a raw .gif sent as video (shows blank), so convert
// reaction GIFs to MP4 with ffmpeg before sending with gifPlayback.
function findFfmpeg() {
    try {
        const staticPath = require("ffmpeg-static");
        if (staticPath && fs.existsSync(staticPath)) return staticPath;
    } catch (_) {}
    if (fs.existsSync("/app/vendor/ffmpeg/ffmpeg")) return "/app/vendor/ffmpeg/ffmpeg";
    return "ffmpeg";
}

async function gifToMp4(gifBuffer) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prince-gif-"));
    const input = path.join(dir, "in.gif");
    const output = path.join(dir, "out.mp4");
    try {
        fs.writeFileSync(input, gifBuffer);
        await new Promise((resolve, reject) => {
            const proc = spawn(findFfmpeg(), [
                "-y", "-i", input,
                "-movflags", "faststart",
                "-pix_fmt", "yuv420p",
                "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
                output,
            ]);
            let stderr = "";
            proc.stderr.on("data", (d) => { stderr += d; });
            proc.on("error", reject);
            proc.on("close", (code) => code === 0
                ? resolve()
                : reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-200)}`)));
        });
        return fs.readFileSync(output);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function animeCard(a) {
    const title = a.title?.english || a.title?.romaji || "Unknown";
    const lines = [
        `🎌 *${title}*`,
        a.title?.romaji && a.title.romaji !== title ? `🇯🇵 ${a.title.romaji}` : "",
        `⭐ Score: ${a.score ?? "?"}/100`,
        `📺 ${a.format || "?"} · ${a.episodes ?? "?"} episodes · ${a.status || "?"}`,
        a.seasonYear ? `📅 ${a.season || ""} ${a.seasonYear}` : "",
        a.genres?.length ? `🏷️ ${a.genres.join(", ")}` : "",
        a.synopsis ? `\n${String(a.synopsis).slice(0, 400)}${a.synopsis.length > 400 ? "…" : ""}` : "",
        a.url ? `\n🔗 ${a.url}` : "",
        `\n> ${config.FOOTER}`,
    ].filter(Boolean);
    return lines.join("\n");
}

// ============================= ANIME DATA =============================
cmd({
    pattern: "anime",
    alias: ["animesearch", "animeinfo"],
    react: "🎌",
    desc: "Search anime info by name",
    category: "anime",
    use: "anime <name>",
    filename: __filename
}, async (conn, mek, m, { from, q, reply }) => {
    try {
        if (!q) return reply("🎌 Give me an anime name.\nExample: .anime naruto");
        const result = await princeApi("/anime/search", { q });
        const top = result?.results?.[0];
        if (!top) return reply(`❌ No anime found for "${q}".`);
        if (top.cover) {
            return conn.sendMessage(from, { image: { url: top.cover }, caption: animeCard(top) }, { quoted: mek });
        }
        return reply(animeCard(top));
    } catch (e) {
        console.error("anime cmd error:", e.message);
        return reply(`❌ Failed: ${e.message}`);
    }
});

const animeLists = [
    ["trendinganime", ["animetrending"], "trending", "🔥 Trending Anime"],
    ["popularanime", ["animepopular"], "popular", "🏆 Popular Anime"],
    ["upcominganime", ["animeupcoming"], "upcoming", "🔜 Upcoming Anime"],
    ["seasonalanime", ["animeseasonal"], "seasonal", "🌸 Seasonal Anime"],
];
for (const [pattern, alias, endpoint, heading] of animeLists) {
    cmd({
        pattern, alias, react: "🎌",
        desc: `Show ${heading.replace(/^\S+\s/, "").toLowerCase()}`,
        category: "anime", use: pattern, filename: __filename
    }, async (conn, mek, m, { from, reply }) => {
        try {
            const list = await princeApi(`/anime/${endpoint}`);
            const items = (Array.isArray(list) ? list : list?.results || []).slice(0, 10);
            if (!items.length) return reply("❌ Nothing found right now.");
            let text = `${heading}\n`;
            items.forEach((a, i) => {
                const title = a.title?.english || a.title?.romaji || "Unknown";
                text += `\n${i + 1}. *${title}* ⭐${a.score ?? "?"} · ${a.format || "?"} · ${a.episodes ?? "?"} eps`;
            });
            text += `\n\n> ${config.FOOTER}`;
            const cover = items[0]?.cover;
            if (cover) return conn.sendMessage(from, { image: { url: cover }, caption: text }, { quoted: mek });
            return reply(text);
        } catch (e) {
            console.error(`${pattern} error:`, e.message);
            return reply(`❌ Failed: ${e.message}`);
        }
    });
}

cmd({
    pattern: "animechar",
    alias: ["animecharacter"],
    react: "🎌",
    desc: "Search an anime character",
    category: "anime",
    use: "animechar <name>",
    filename: __filename
}, async (conn, mek, m, { from, q, reply }) => {
    try {
        if (!q) return reply("🎌 Give me a character name.\nExample: .animechar naruto uzumaki");
        const result = await princeApi("/anime/character", { q });
        const top = (Array.isArray(result) ? result : result?.results || [])[0] || result;
        if (!top?.name) return reply(`❌ No character found for "${q}".`);
        const name = top.name?.full || top.name;
        let text = `🎌 *${name}*`;
        if (top.description) text += `\n\n${String(top.description).slice(0, 500)}${top.description.length > 500 ? "…" : ""}`;
        if (top.url) text += `\n\n🔗 ${top.url}`;
        text += `\n\n> ${config.FOOTER}`;
        const image = top.image?.large || top.image?.medium || top.image;
        if (image) return conn.sendMessage(from, { image: { url: image }, caption: text }, { quoted: mek });
        return reply(text);
    } catch (e) {
        console.error("animechar error:", e.message);
        return reply(`❌ Failed: ${e.message}`);
    }
});

// ============================= ANIME REACTIONS / IMAGES =============================
const reactions = [
    ["hug", "🤗", "hugs"], ["kiss", "😘", "kisses"], ["pat", "🥰", "pats"],
    ["slap", "👋", "slaps"], ["poke", "👉", "pokes"], ["cuddle", "🫂", "cuddles"],
    ["wave", "👋", "waves at"], ["wink", "😉", "winks at"], ["dance", "💃", "dances"],
    ["cry", "😢", "cries"], ["blush", "😊", "blushes"], ["happy", "😄", "is happy"],
    ["smile", "😁", "smiles"], ["husbando", "💙", ""], ["kitsune", "🦊", ""],
];
for (const [pattern, react, verb] of reactions) {
    cmd({
        pattern, react,
        desc: verb ? `Send a ${pattern} anime reaction` : `Get a random ${pattern} image`,
        category: "anime", use: pattern, filename: __filename
    }, async (conn, mek, m, { from, reply, sender }) => {
        try {
            const url = await princeApi(`/anime/${pattern}`);
            if (!url || typeof url !== "string") return reply("❌ No image returned, try again.");
            const mentioned = m.mentionedJid?.[0];
            const caption = verb
                ? `${react} @${(sender || "").split("@")[0]} ${verb}${mentioned ? ` @${mentioned.split("@")[0]}` : ""}`
                : `${react} *${pattern}*\n> ${config.FOOTER}`;
            const mentions = [sender, mentioned].filter(Boolean);
            const isGif = /\.gif($|\?)/i.test(url);
            if (isGif) {
                const { data: gifBuffer } = await axios.get(url, {
                    responseType: "arraybuffer", timeout: 60000,
                });
                try {
                    const mp4 = await gifToMp4(Buffer.from(gifBuffer));
                    return conn.sendMessage(from, {
                        video: mp4, gifPlayback: true, caption, mentions
                    }, { quoted: mek });
                } catch (convErr) {
                    console.error(`${pattern} gif convert failed:`, convErr.message);
                    return conn.sendMessage(from, {
                        image: Buffer.from(gifBuffer), caption, mentions
                    }, { quoted: mek });
                }
            }
            return conn.sendMessage(from, { image: { url }, caption, mentions }, { quoted: mek });
        } catch (e) {
            console.error(`${pattern} error:`, e.message);
            return reply(`❌ Failed: ${e.message}`);
        }
    });
}

// ============================= AUDIO EDITING =============================
// Reply to an audio/voice note (or pass an audio URL).
const audioTools = [
    ["bassboost", [], "🔊", "bassboost", "Boost the bass of an audio"],
    ["basscut", [], "🔉", "basscut", "Cut the bass of an audio"],
    ["vocalremove", ["instrumental", "novocals"], "🎤", "vocal-remove", "Remove vocals (instrumental)"],
    ["vocals", ["acapella", "vocalisolate"], "🎙️", "vocal-isolate", "Isolate vocals (acapella)"],
    ["nightcore", [], "🌙", "nightcore", "Nightcore version of an audio"],
    ["slowed", ["slowedreverb"], "🐌", "slowed-reverb", "Slowed + reverb version"],
    ["reverseaudio", ["reverse"], "⏪", "reverse", "Reverse an audio"],
    ["audio8d", ["8d"], "🎧", "8d", "8D audio effect"],
    ["reverb", [], "🏛️", "reverb", "Add reverb to an audio"],
];
for (const [pattern, alias, react, endpoint, desc] of audioTools) {
    cmd({
        pattern, alias, react, desc,
        category: "convert", use: `${pattern} (reply to audio)`, filename: __filename
    }, async (conn, mek, m, { from, q, quoted, reply }) => {
        try {
            const inputUrl = await mediaInputUrl(q, quoted, m, "audio");
            if (!inputUrl) return reply(`📌 Reply to an audio with .${pattern}, or pass an audio URL.`);
            await m.react("⏳");
            const result = await princeApi(`/tools/audio/${endpoint}`, { url: inputUrl });
            const outputUrl = result?.audio_url || result?.url;
            if (!outputUrl) throw new Error("API returned no audio");
            await m.react("✅");
            return conn.sendMessage(from, {
                audio: { url: outputUrl },
                mimetype: "audio/mpeg",
                fileName: result.filename || `${pattern}.mp3`,
            }, { quoted: mek });
        } catch (e) {
            console.error(`${pattern} error:`, e.message);
            try { await m.react("❌"); } catch (_) {}
            return reply(`❌ Failed: ${e.response?.data?.message || e.message}`);
        }
    });
}

// ============================= IMAGE ENHANCE TOOLS =============================
// Reply to an image (or pass an image URL). HD/upscale lives in convert_cmd.
const imageTools = [
    ["faceenhance", [], "😊", "face-enhance", "Enhance faces in an image"],
    ["facerestore", [], "🪄", "face-restore", "Restore a blurry face"],
    ["colorize", [], "🎨", "colorize", "Colorize a black & white image"],
    ["deblur", [], "🔍", "deblur", "Remove blur from an image"],
    ["lowlight", ["brighten"], "💡", "lowlight", "Brighten a dark image"],
    ["animeenhance", [], "🎌", "anime-enhance", "Enhance an anime image"],
];
for (const [pattern, alias, react, endpoint, desc] of imageTools) {
    cmd({
        pattern, alias, react, desc,
        category: "convert", use: `${pattern} (reply to image)`, filename: __filename
    }, async (conn, mek, m, { from, q, quoted, reply }) => {
        try {
            const inputUrl = await mediaInputUrl(q, quoted, m, "image");
            if (!inputUrl) return reply(`📌 Reply to an image with .${pattern}, or pass an image URL.`);
            await m.react("⏳");
            const result = await princeApi(`/tools/image/${endpoint}`, { url: inputUrl });
            const outputUrl = result?.image_url || result?.url;
            if (!outputUrl) throw new Error("API returned no image");
            await m.react("✅");
            return conn.sendMessage(from, {
                image: { url: outputUrl },
                caption: `${react} *${desc}*\n> ${config.FOOTER}`,
            }, { quoted: mek });
        } catch (e) {
            console.error(`${pattern} error:`, e.message);
            try { await m.react("❌"); } catch (_) {}
            return reply(`❌ Failed: ${e.response?.data?.message || e.message}`);
        }
    });
}

// ============================= AI MUSIC / VIDEO =============================
// One call returns the finished file; generation takes 1-3 minutes.
cmd({
    pattern: "aimusic",
    alias: ["aisong", "musicgen"],
    react: "🎵",
    desc: "Generate an AI song from a prompt",
    category: "ai",
    use: "aimusic <prompt> | <style>",
    filename: __filename
}, async (conn, mek, m, { from, q, reply }) => {
    try {
        if (!q) return reply("🎵 Describe your song.\nExample: .aimusic happy song about sunshine | afrobeats\nAdd 'instrumental' for a beat with no vocals.");
        const instrumental = /\binstrumental\b/i.test(q);
        const [promptPart, stylePart] = q.split("|").map((s) => s.trim());
        const prompt = promptPart.replace(/\binstrumental\b/i, "").trim() || promptPart;
        await reply(`🎵 Generating your ${instrumental ? "instrumental" : "song"}... takes 1-3 minutes, please wait.`);
        await m.react("⏳");
        const result = instrumental
            ? await princeApi("/ai/music/instrumental", { prompt, duration: 15 }, GEN_TIMEOUT)
            : await princeApi("/ai/music/song", { prompt, style: stylePart || undefined }, GEN_TIMEOUT);
        const audioUrl = result?.audio_url || result?.url;
        if (!audioUrl) throw new Error("API returned no audio");
        await m.react("✅");
        await conn.sendMessage(from, {
            audio: { url: audioUrl },
            mimetype: "audio/mpeg",
            fileName: result.filename || `${(result.title || "ai-music").replace(/[^\w -]/g, "")}.mp3`,
        }, { quoted: mek });
        const title = result.title ? `🎵 *${result.title}*` : "🎵 *Your AI song*";
        const lyrics = result.lyrics ? `\n\n${String(result.lyrics).slice(0, 800)}${result.lyrics.length > 800 ? "…" : ""}` : "";
        return reply(`${title}${lyrics}\n\n> ${config.FOOTER}`);
    } catch (e) {
        console.error("aimusic error:", e.message);
        try { await m.react("❌"); } catch (_) {}
        return reply(`❌ Failed: ${apiError(e)}`);
    }
});

cmd({
    pattern: "aivideo",
    alias: ["videogen", "texttovideo"],
    react: "🎬",
    desc: "Generate an AI video from a prompt, 30s by default (or reply to an image to animate it)",
    category: "ai",
    use: "aivideo [seconds] <prompt>  e.g. aivideo 60 a red car at sunset",
    filename: __filename
}, async (conn, mek, m, { from, q, quoted, reply }) => {
    try {
        if (!q) return reply("🎬 Describe your video.\nExample: .aivideo a red car driving at sunset\nLonger: .aivideo 60 a red car driving at sunset (30s by default, up to 120s)\nReply to an image to animate it.");
        // Optional duration: leading number ("aivideo 60 prompt"),
        // trailing "| 60", or "60s" anywhere. Default 30 seconds.
        let duration = 30;
        let prompt = q.trim();
        const pipe = prompt.match(/\|\s*(\d{1,3})\s*s?\s*$/i);
        const lead = prompt.match(/^(\d{1,3})\s*s?\s+(.+)$/is);
        const inline = prompt.match(/\b(\d{1,3})\s*(?:s|sec|secs|seconds)\b/i);
        if (pipe) { duration = parseInt(pipe[1], 10); prompt = prompt.slice(0, pipe.index).trim(); }
        else if (lead && parseInt(lead[1], 10) >= 2) { duration = parseInt(lead[1], 10); prompt = lead[2].trim(); }
        else if (inline) { duration = parseInt(inline[1], 10); prompt = prompt.replace(inline[0], " ").replace(/\s+/g, " ").trim(); }
        duration = Math.min(120, Math.max(2, duration || 30));
        if (!prompt) return reply("🎬 Describe your video.\nExample: .aivideo 60 a red car driving at sunset");
        const imageUrl = await mediaInputUrl("", quoted, m, "image");
        await reply(`🎬 Generating your ${duration}s video... takes a few minutes, please wait.`);
        await m.react("⏳");
        const result = imageUrl
            ? await princeApi("/ai/video/image-to-video", { url: imageUrl, prompt, duration }, GEN_TIMEOUT)
            : await princeApi("/ai/video/text-to-video", { prompt, duration }, GEN_TIMEOUT);
        const videoUrl = result?.video_url || result?.url;
        if (!videoUrl) throw new Error("API returned no video");
        await m.react("✅");
        return conn.sendMessage(from, {
            video: { url: videoUrl },
            caption: `🎬 *${prompt.slice(0, 100)}* (${Math.round(result?.duration || duration)}s)\n> ${config.FOOTER}`,
        }, { quoted: mek });
    } catch (e) {
        console.error("aivideo error:", e.message);
        try { await m.react("❌"); } catch (_) {}
        return reply(`❌ Failed: ${apiError(e)}`);
    }
});


// ============================= IDE LYRICS =============================
// Song name -> menu (orientation / language / style, reply a number),
// or direct option tokens -> lyrics typed as code, synced to music.
// Default design is the first one: plain typing.
async function renderIdeLyrics(conn, mek, m, from, reply, opts) {
    const { title, artist, duration, orientation, language, style } = opts;
    await reply(`💻 Making your IDE lyrics video for *${title}*... takes a minute, please wait.`);
    try { await m.react("⏳"); } catch (_) {}
    const result = await princeApi("/tools/ide-lyrics", {
        title,
        artist: artist || undefined,
        duration,
        orientation,
        language,
        style,
    }, GEN_TIMEOUT);
    const videoUrl = result?.video_url || result?.url;
    if (!videoUrl) throw new Error("API returned no video");
    try { await m.react("✅"); } catch (_) {}
    const caption = `💻 *${result.title || title}*${result.artist ? ` — ${result.artist}` : ""} (${Math.round(result.duration || duration)}s)\n> ${config.FOOTER}`;
    await conn.sendMessage(from, { video: { url: videoUrl }, caption }, { quoted: mek });
    const fileName = `${(result.title || title).replace(/[^\w -]/g, "").trim() || "ide-lyrics"}-ide-lyrics.mp4`;
    return conn.sendMessage(from, {
        document: { url: videoUrl },
        mimetype: "video/mp4",
        fileName,
    }, { quoted: mek });
}

cmd({
    pattern: "idelyrics",
    alias: ["idelyric", "codelyrics", "lyricscode"],
    react: "💻",
    desc: "IDE lyrics video: song lyrics typed as code, synced to the music",
    category: "convert",
    use: "idelyrics <song> | <artist>",
    filename: __filename
}, async (conn, mek, m, { from, q, reply, prefix }) => {
    try {
        if (!q) return reply("💻 *IDE Lyrics*\nSong lyrics typed as code in a dark IDE video, synced to the music.\n\nHow to use:\nidelyrics <song> | <artist>\nExample:\nidelyrics Shape of You | Ed Sheeran\n\nA menu will show: reply with a number to choose portrait/landscape, programming language and style.\n\nDirect (no menu):\nidelyrics landscape python typing Shape of You | Ed Sheeran\nidelyrics 30 portrait js Shape of You | Ed Sheeran\nidelyrics portrait karaoke Shape of You | Ed Sheeran\nLanguages: js, ts, python, rust, java, cpp\nStyles: typing (first design), autocomplete, error, black, pro, cinematic\nMore styles: karaoke, vinyl, imessage, whatsapp (chat), terminal (hacker), neon, album, typewriter, retro (vhs), wave, minimal");
        const parsed = parseIdeLyricsArgs(q);
        const [titlePart, artistPart] = parsed.query.split("|").map((part) => part.trim());
        if (!titlePart) return reply("💻 Give me a song name.\nExample: idelyrics Shape of You | Ed Sheeran");
        if (parsed.direct) {
            return await renderIdeLyrics(conn, mek, m, from, reply, {
                title: titlePart, artist: artistPart,
                duration: parsed.duration, orientation: parsed.orientation,
                language: parsed.language, style: parsed.style,
            });
        }
        // Menu: reply to this message with a number.
        const sentMsg = await conn.sendMessage(from, {
            text: ideMenuText(titlePart, artistPart, config.FOOTER),
        }, { quoted: mek });
        if (storenumrepdata && sentMsg?.key) {
            const numrep = IDE_PRESETS.map((preset) => {
                const payload = ideEncode({
                    title: titlePart, artist: artistPart || "",
                    duration: parsed.duration,
                    orientation: preset.orientation,
                    language: preset.language,
                    style: preset.style,
                });
                return `${prefix || ""}idelyrics_dl ${payload}`;
            });
            await storenumrepdata({ key: sentMsg.key, numrep, method: "nondecimal" });
        }
        return sentMsg;
    } catch (e) {
        console.error("idelyrics error:", e.message);
        try { await m.react("❌"); } catch (_) {}
        return reply(`❌ Failed: ${apiError(e)}`);
    }
});

cmd({
    pattern: "idelyrics_dl",
    react: "💻",
    dontAddCommandList: true,
    filename: __filename
}, async (conn, mek, m, { from, q, reply }) => {
    try {
        const opts = ideDecode(q);
        if (!opts?.title) return reply("💻 That menu choice expired. Send idelyrics <song> again.");
        return await renderIdeLyrics(conn, mek, m, from, reply, {
            title: opts.title, artist: opts.artist,
            duration: opts.duration || 60,
            orientation: opts.orientation || "portrait",
            language: opts.language || "js",
            style: opts.style || "typing",
        });
    } catch (e) {
        console.error("idelyrics_dl error:", e.message);
        try { await m.react("❌"); } catch (_) {}
        return reply(`❌ Failed: ${apiError(e)}`);
    }
});


// ============================= NEWS / OCR / VOICES =============================
const NEWS_CATEGORIES = ["world", "africa", "technology", "football", "sports",
    "business", "entertainment", "health", "science", "politics"];
function parseNewsArgs(q) {
    let category = "world", country = "CM";
    for (const token of String(q || "").trim().toLowerCase().split(/\s+/).filter(Boolean)) {
        if (/^[a-z]{2}$/.test(token) && !NEWS_CATEGORIES.includes(token)) country = token.toUpperCase();
        else category = token;
    }
    return { category, country };
}
function formatNews(result) {
    const articles = (result?.articles || []).slice(0, 10);
    let text = `📰 *${String(result?.category || "news").toUpperCase()} NEWS*${result?.country ? ` · ${result.country}` : ""}`;
    articles.forEach((a, i) => {
        const title = String(a.title || "").trim();
        text += `\n${i + 1}. ${title.length > 120 ? title.slice(0, 120) + "…" : title}`;
    });
    return text + `\n\n> ${config.FOOTER}`;
}

cmd({
    pattern: "news",
    alias: ["headlines", "topnews"],
    react: "📰",
    desc: "Latest headlines (category + country code)",
    category: "other",
    use: "news [world|africa|technology|football] [CM]",
    filename: __filename
}, async (conn, mek, m, { from, q, reply }) => {
    try {
        const { category, country } = parseNewsArgs(q);
        await m.react("⏳");
        const result = await princeApi("/tools/news", { category, country }, 30000);
        if (!result?.articles?.length) {
            await m.react("❌");
            return reply(`📰 No ${category} headlines right now.\nTry: .news africa · .news technology · .news football`);
        }
        await m.react("✅");
        return reply(formatNews(result));
    } catch (e) {
        console.error("news error:", e.message);
        try { await m.react("❌"); } catch (_) {}
        return reply(`❌ News failed: ${apiError(e)}`);
    }
});

cmd({
    pattern: "ocr",
    alias: ["readimage", "imagetotext", "extracttext"],
    react: "🔤",
    desc: "Extract text from an image (reply to image or pass URL)",
    category: "convert",
    use: "ocr (reply to image) [fra]",
    filename: __filename
}, async (conn, mek, m, { from, q, quoted, reply }) => {
    try {
        const langToken = String(q || "").toLowerCase().match(/\b(eng|fra|en|fr)\b/)?.[1];
        const lang = langToken === "fr" ? "fra" : langToken === "en" ? "eng" : (langToken || "eng");
        const inputUrl = await mediaInputUrl(q, quoted, m, "image");
        if (!inputUrl) return reply("📌 Reply to an image with .ocr, or pass an image URL.\nFrench text: .ocr fra");
        await m.react("⏳");
        const result = await princeApi("/tools/ocr", { url: inputUrl, lang }, 120000);
        const text = typeof result === "string" ? result : (result?.text || result?.ocr_text || "");
        if (!text.trim()) throw new Error("No text found in the image");
        await m.react("✅");
        return reply(`🔤 *Extracted text*\n\n${text.slice(0, 3500)}${text.length > 3500 ? "\n…" : ""}\n\n> ${config.FOOTER}`);
    } catch (e) {
        console.error("ocr error:", e.message);
        try { await m.react("❌"); } catch (_) {}
        return reply(`❌ OCR failed: ${apiError(e)}`);
    }
});

cmd({
    pattern: "voices",
    alias: ["ttsvoices", "voicelist"],
    react: "🔊",
    desc: "List voices for .tts",
    category: "ai",
    use: "voices",
    filename: __filename
}, async (conn, mek, m, { from, reply }) => {
    try {
        const result = await princeApi("/ai/tts/voices", {}, 30000);
        const voices = result?.voices || [];
        if (!voices.length) return reply("❌ No voices returned, try again.");
        const byLang = {};
        for (const v of voices) (byLang[v.lang || "?"] ||= []).push(v.voice);
        let text = `🔊 *TTS voices (${voices.length})*\nUse: .tts hello | <voice>`;
        for (const [lang, list] of Object.entries(byLang)) {
            text += `\n\n*${lang}:* ${list.join(", ")}`;
        }
        return reply(text + `\n\n> ${config.FOOTER}`);
    } catch (e) {
        console.error("voices error:", e.message);
        return reply(`❌ Failed: ${apiError(e)}`);
    }
});


// ============================= LOGO MAKER =============================
// Every style is its own command (.hacker Prince, .gold Prince) so users
// see each logo singularly in the menu instead of needing to know style
// names for .logo <style> <text> (kept working too).
const { LOGO_STYLES } = require("../lib/logo-styles");
const LOGO_POPULAR = ["hacker", "neon-light", "gold", "galaxy", "mascot",
    "glitch", "flame", "dragonball", "naruto", "footballlogo", "royal", "chrome"];
let logoStylesCache = null;

async function fetchLogoStyles() {
    if (logoStylesCache) return logoStylesCache;
    const result = await princeApi("/logo/list", {}, 30000);
    logoStylesCache = result?.styles || [];
    return logoStylesCache;
}

function parseLogoArgs(q) {
    const parts = String(q || "").split("|").map((x) => x.trim());
    const head = (parts[0] || "").split(/\s+/).filter(Boolean);
    const style = (head.shift() || "").toLowerCase();
    return { style, text: head.join(" "), text2: parts[1] || "" };
}

// Command name for a style: same as the style except collisions
// (football -> footballlogo). Live-list styles not in the static
// registry fall back to their style name.
function logoCommandName(style) {
    const known = LOGO_STYLES.find((s) => s.name === style?.name);
    return known ? known.command : style?.name;
}

function formatLogoList(styles) {
    const groups = {};
    for (const s of styles) (groups[s.group || "other"] ||= []).push(logoCommandName(s));
    let text = `🎨 *LOGO COMMANDS (${styles.length})*\nEach style is its own command: .<style> <text>`;
    for (const [group, names] of Object.entries(groups)) {
        text += `\n\n*${group.toUpperCase()}*\n${names.map((n) => `.${n}`).join(", ")}`;
    }
    return text + `\n\nExample: .hacker Prince\nTwo lines: .mascot Prince | Tech\n> ${config.FOOTER}`;
}

async function sendLogo(conn, mek, m, { from, reply }, style, text, text2) {
    await m.react("⏳");
    const result = await princeApi(`/logo/${encodeURIComponent(style)}`,
        { text, ...(text2 ? { text2 } : {}) }, 120000);
    if (!result?.image_url) throw new Error("API returned no image");
    await m.react("✅");
    return conn.sendMessage(from, {
        image: { url: result.image_url },
        caption: `🎨 *${result.title || style}*\n> ${config.FOOTER}`,
    }, { quoted: mek });
}

cmd({
    pattern: "logo",
    alias: ["logomaker"],
    react: "🎨",
    desc: "Create a logo: .logo <style> <text> (or .<style> <text>, list: .logos)",
    category: "logo",
    use: "logo hacker Prince",
    filename: __filename
}, async (conn, mek, m, { from, q, reply }) => {
    try {
        const { style, text, text2 } = parseLogoArgs(q);
        if (!style || !text) {
            return reply(`🎨 *Logo Maker*\nEach style is its own command:\n.hacker Prince\n.gold Prince\n.mascot Prince | Tech\n\nOr: .logo <style> <text>\nPopular: ${LOGO_POPULAR.map((n) => `.${n}`).join(", ")}\nAll logo commands: .logos`);
        }
        return await sendLogo(conn, mek, m, { from, reply }, style, text, text2);
    } catch (e) {
        console.error("logo error:", e.message);
        try { await m.react("❌"); } catch (_) {}
        const msg = apiError(e);
        if (/unknown logo style/i.test(msg)) {
            let similar = "";
            try {
                const styles = await fetchLogoStyles();
                const { style } = parseLogoArgs(q);
                const hits = styles.map((s) => logoCommandName(s))
                    .filter((n) => n.includes(style) || style.includes(n)).slice(0, 8);
                if (hits.length) similar = `\nSimilar: ${hits.map((n) => `.${n}`).join(", ")}`;
            } catch (_) {}
            return reply(`❌ Unknown style.${similar}\nAll logo commands: .logos`);
        }
        return reply(`❌ Logo failed: ${msg}`);
    }
});

cmd({
    pattern: "logos",
    alias: ["logolist", "logostyles"],
    react: "🎨",
    desc: "List all logo commands",
    category: "logo",
    use: "logos",
    filename: __filename
}, async (conn, mek, m, { from, reply }) => {
    try {
        const styles = await fetchLogoStyles();
        if (!styles.length) return reply("❌ No styles returned, try again.");
        return reply(formatLogoList(styles));
    } catch (e) {
        console.error("logos error:", e.message);
        return reply(`❌ Failed: ${apiError(e)}`);
    }
});

// One command per style, all sharing sendLogo. Two/three-line styles
// take extra lines after a pipe: .mascot Prince | Tech
for (const style of LOGO_STYLES) {
    cmd({
        pattern: style.command,
        react: "🎨",
        desc: `Create ${style.title} logo`,
        category: "logo",
        use: style.texts > 1 ? `${style.command} Prince | Tech` : `${style.command} Prince`,
        filename: __filename
    }, async (conn, mek, m, { from, q, reply }) => {
        try {
            const parts = String(q || "").split("|").map((x) => x.trim());
            const text = parts[0] || "";
            const text2 = parts[1] || "";
            if (!text) {
                return reply(style.texts > 1
                    ? `🎨 *${style.title}*\nUse: .${style.command} <text> | <text2>\nExample: .${style.command} Prince | Tech`
                    : `🎨 *${style.title}*\nUse: .${style.command} <text>\nExample: .${style.command} Prince`);
            }
            return await sendLogo(conn, mek, m, { from, reply }, style.name, text, text2);
        } catch (e) {
            console.error(`${style.command} logo error:`, e.message);
            try { await m.react("❌"); } catch (_) {}
            return reply(`❌ Logo failed: ${apiError(e)}`);
        }
    });
}

module.exports = { parseNewsArgs, formatNews, parseLogoArgs, formatLogoList, logoCommandName };
