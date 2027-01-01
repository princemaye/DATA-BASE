// ============================= R E Q U E S T =============================
const config = require('../config');
const { cmd, commands } = require('../command');
const {getBuffer, getGroupAdmins, getRandom, h2k, isUrl, Json, runtime, sleep, fetchJson, checkDailymotionLink, checkGDriveLink, getThumbnailFromUrl, resizeThumbnail, formatMessage} = require('../lib/functions')

const fg = require('api-dylux');
const DY_SCRAP = require('@dark-yasiya/scrap');
const dy_scrap = new DY_SCRAP();
const { tiktok, ytmp3_v2, fbdownload, ytmp4_v2, mediaFire, apkSearch, apkDownload, twitter, xvideosSearch } = require("../lib/scraper");
const { storenumrepdata } = require('../lib/numreply-db')
const deneth = require('denethdev-ytmp3');
const { igdl } = require('ruhend-scraper')
const { File } = require('megajs');
const axios = require('axios'); 
const { getKeithApiBase } = require('../lib/keithApiBase');
const { PRINCE_API_KEY } = require('../lib/prince-api');
const autoAlldl = require('../lib/auto-alldl');
const DBM = require('../lib/user-db');
const dbData = require('../lib/config');
const ymd_db = new DBM(dbData.TOKEN, dbData.USER_NAME, dbData.REPO_NAME);
// Downloader integration adapted from the code supplied by KermHackTools (GitHub: Kgtech-cmr).
const KERM_API_URL = 'https://kerm-api.vercel.app';
const KERM_API_KEY = process.env.KERM_API_KEY || 'kerm_bIRDZaw4V-bXg-adu_f8v7Cz';
const PRINCE_DOWNLOADER_API = 'https://api.princetechn.com/downloader';
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const cheerio = require("cheerio");
const iconv = require("iconv-lite");
const gis = require('async-g-i-s');

async function searchYoutubeFromKeithApi(query) {
    const apiBase = await getKeithApiBase();
    const { data } = await axios.get(
        `${apiBase}/search/yts?query=${encodeURIComponent(query)}`,
        { timeout: 30000 },
    );
    const video = data?.result?.[0];

    if (!data?.status || !video?.url) {
        throw new Error(data?.error || "No YouTube search results were returned.");
    }

    return { apiBase, video };
}

async function downloadYoutubeFromKermApi(url, kind, requestedQuality) {
    const isAudio = kind === 'audio';
    const endpoint = isAudio ? 'youtube-mp3' : 'youtube-video';
    const qualities = isAudio ? ['320'] : (requestedQuality ? [requestedQuality] : ['1080', '720']);
    let lastError = 'The Kerm API did not return a download URL.';

    for (let index = 0; index < qualities.length; index++) {
        const quality = qualities[index];
        try {
            const response = await axios.get(`${KERM_API_URL}/api/downloader/${endpoint}`, {
                params: { url, quality, apikey: KERM_API_KEY },
                timeout: 90000,
                validateStatus: () => true,
            });
            const data = response.data;
            const result = data?.result;
            const downloadUrl = result?.download;

            if (data?.success && downloadUrl) {
                return { downloadUrl, title: result.title, quality };
            }

            lastError = data?.error?.message || data?.error || `HTTP ${response.status}`;
        } catch (error) {
            // Do not retain Axios config here; it contains the API key in request params.
            lastError = error?.response?.data?.error?.message || error?.message || 'Request failed.';
        }

        if (!isAudio && index === 0) {
            console.warn(`Kerm video ${quality}p request failed; trying 720p.`);
        }
    }

    const safeError = String(lastError).replaceAll(KERM_API_KEY, '[redacted]');
    throw new Error(`Kerm ${endpoint} failed: ${safeError}`);
}

// Stream media straight from the host into Baileys ({ audio: { stream } })
// instead of downloading the whole file into server memory first. Buffering
// full songs/videos caused memory-exceed crashes on small hosts; streaming
// keeps only small chunks in RAM, same as the movie downloader (mv2.js).
const MEDIA_STREAM_HEADERS = {
    // The signed Zeta media links return 403/404 for Axios' default User-Agent.
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    Accept: "audio/*,video/*,application/octet-stream,*/*",
};

async function openMediaStream(url, headers = MEDIA_STREAM_HEADERS, timeout = 120000) {
    const response = await axios.get(url, {
        responseType: "stream",
        timeout,
        maxContentLength: Infinity,
        maxBodyLength: Infinity,
        headers,
    });
    const stream = response.data;
    const contentLength = parseInt(response.headers?.["content-length"], 10) || 0;
    const contentType = String(response.headers?.["content-type"] || "");
    if (!stream || contentLength === 0 && response.headers?.["content-length"] === "0") {
        stream?.destroy?.();
        throw new Error("The media host returned an empty file.");
    }
    // An HTML/JSON body here is an error page, not media; fail before
    // streaming it to WhatsApp as a broken audio/video file.
    if (/text\/html|application\/json/i.test(contentType)) {
        stream.destroy?.();
        const error = new Error(`The media host returned ${contentType} instead of a media file.`);
        error.response = { status: response.status };
        throw error;
    }
    return { stream, contentLength, contentType };
}

// Opens a fresh stream per send (a stream can only be consumed once, so
// audio + document each get their own). If the signed link is rejected
// before streaming starts, fall over to the other download lane, then
// re-resolve the first lane once. A resolver returning a URL is not proof
// the file streams, so the stream open itself is the validation.
function createYoutubeMediaOpener(sourceUrl, kind, quality, initialDownloadUrl, initialLane = 'prince') {
    let downloadUrl = initialDownloadUrl;
    let lane = initialLane;
    return {
        get downloadUrl() { return downloadUrl; },
        async open() {
            try {
                return await openMediaStream(downloadUrl);
            } catch (error) {
                error.response?.data?.destroy?.();
                const status = error?.response?.status;
                if (status && ![403, 404, 410, 429, 500, 502, 503, 504].includes(status)) throw error;
                const lanesToTry = lane === 'prince' ? ['keith', 'prince'] : ['prince', 'keith'];
                let lastError = error;
                for (const nextLane of lanesToTry) {
                    try {
                        const refreshed = await resolveYoutubeDownload(sourceUrl, kind, quality, nextLane);
                        const opened = await openMediaStream(refreshed.downloadUrl);
                        downloadUrl = refreshed.downloadUrl;
                        lane = refreshed.lane;
                        return opened;
                    } catch (laneError) {
                        laneError.response?.data?.destroy?.();
                        lastError = laneError;
                    }
                }
                throw lastError;
            }
        },
    };
}

// Send one streamed payload; destroy the stream if the send fails so the
// host connection does not linger.
async function sendStreamed(conn, from, payload, quoted) {
    const media = payload.audio || payload.video || payload.document || payload.image;
    try {
        return await conn.sendMessage(from, payload, { quoted });
    } catch (error) {
        media?.stream?.destroy?.();
        throw error;
    }
}

async function downloadYoutubeFromPrinceApi(url, kind, quality) {
    const endpoint = kind === 'audio' ? 'mp3' : 'mp4';
    const response = await axios.get(`${PRINCE_DOWNLOADER_API}/${endpoint}`, {
        params: {
            apikey: PRINCE_API_KEY,
            url,
            quality: String(quality)
        },
        timeout: 120000,
        validateStatus: () => true
    });

    const data = response.data;
    const result = data?.result;
    const downloadUrl = result?.download_url;
    if (response.status < 200 || response.status >= 300 || !data?.success || !downloadUrl) {
        const apiError = typeof data?.error === 'string'
            ? data.error
            : data?.message || `HTTP ${response.status}`;
        throw new Error(`PrinceTech ${endpoint} downloader failed: ${apiError}`);
    }

    return {
        downloadUrl,
        title: result.title,
        thumbnail: result.thumbnail,
        quality: result.quality,
        lane: 'prince'
    };
}

// Fallback lane: the same service that already powers song search in this
// file. Its yta/ytv routes return a direct media URL string.
async function downloadYoutubeFromKeithApi(url, kind) {
    const apiBase = await getKeithApiBase();
    const endpoint = kind === 'audio' ? 'yta' : 'ytv';
    const response = await axios.get(`${apiBase}/download/${endpoint}`, {
        params: { url },
        timeout: 90000,
        validateStatus: () => true
    });
    const data = response.data;
    const downloadUrl = typeof data?.result === 'string'
        ? data.result
        : data?.result?.download_url || data?.result?.url;
    if (response.status < 200 || response.status >= 300 || !downloadUrl) {
        throw new Error(`Fallback ${endpoint} downloader failed: HTTP ${response.status}`);
    }
    return { downloadUrl, title: data?.result?.title, lane: 'keith' };
}

// Prince API first, fallback lane second. With `onlyLane` set, resolve just
// that lane (used by the media opener when a stream fails mid-delivery).
async function resolveYoutubeDownload(url, kind, quality, onlyLane) {
    const lanes = onlyLane
        ? [onlyLane]
        : ['prince', 'keith'];
    let lastError;
    for (const lane of lanes) {
        try {
            return lane === 'prince'
                ? await downloadYoutubeFromPrinceApi(url, kind, quality)
                : await downloadYoutubeFromKeithApi(url, kind);
        } catch (error) {
            lastError = error;
            console.warn(`YouTube ${kind} lane ${lane} failed: ${error.message}`);
        }
    }
    throw lastError || new Error('No download lane returned a file.');
}

const mime = require('mime-types');

const PIXABAY_API_KEY = '41400543-cbba021cd3b6a727f4d9f07ea';
const PIXABAY_API_URL = 'https://pixabay.com/api/';
const UNSPLASH_ACCESS_KEY = "BYgvJYrD82nWIhbsB_VnhbxDydTuZRG3fiNYdkzq6oU";
const UNSPLASH_API_URL = "https://api.unsplash.com/photos/random";
const genuxApikey = "GENUX-CWWT9CW";
const fgapikey = "fg_O92PDkFv";
const PEXELS_KEYS = [
    "FvX2AuANrkfYcN45n0FOChXVyuK3zRL51gM5SZuAERoRxB1CDLCJLy4l",
    "62IJ8dWHipKEAg8Zs5CjACVYiyrJdGL2wQl88UV4uQPn3bYE6ySG4jcU",
    "jIHcJCGoMjXSrGNO3RJz3aLWBGClmLzZEbtawDe6XO8rfCshsG8LTSKl"
  ];
const PEXELS_API_KEY = PEXELS_KEYS[Math.floor(Math.random() * PEXELS_KEYS.length)];
const folderMap = {
  boot: "17Qe6Hf0SkE1MwpereiineV52rl1c20XF",
  love: "1LW0vT9DQBlpFHxrIbjeK1p3mDcUqtKu4",
  sigma: "1xne5ulmAEYWS1G36yujaFXpCsINLI0AT",
  joke: "1otowJR67KFK7ljmK2UO99syoKAIRnlba"
};

const API_KEY = "AIzaSyDWPxRtg3qpGZrnzyImlTqA_LsZOuuGXv4";
const apilink = "https://darkyasiya-new-movie-api.vercel.app/";
const apikey = '';
const API_SITE = "https://ymd-apis.vercel.app";

const getBotName = () =>
    config.BOT_NAME && config.BOT_NAME !== "default" ? config.BOT_NAME : null;

// ============================= F U N C T I O N S =============================
function replaceYouTubeID(url) {
    const regex = /(?:youtube\.com\/(?:.*v=|.*\/)|youtu\.be\/|youtube\.com\/embed\/|youtube\.com\/shorts\/)([a-zA-Z0-9_-]{11})/;
    const match = url.match(regex);
    return match ? match[1] : null;
}

function formatNumber(num) {
    return String(num).padStart(2, '0');
} 

function capitalizeFirst(text) {
    if (!text) return '';
    return text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();
}

// ============================= L A N G U A G E =============================
var allLangs = require("../lib/language.json");
var LANG = config.LANG === 'EN' ? 'EN' 
         : config.LANG === 'FR' ? 'FR' 
         : 'EN';

var lang = allLangs[LANG];
var { needUrl, errorMg, numreplyMg, tiktokMg, tiktokFailMg, ytMg, fbMg, fbFailMg, twMg, twFailMg, mfireMg, igMg, githubMg, gdMg, apkMg, megaMg, mediaMg, notFoundMg, invalidReply, imgUsage, imgNotFound, imgFetchError, wallUsage, wallNotFound, wallFetchError, wallInvalidType, validUrlMg, downMg, downUrlNotfound, buttonTitle, pageUrlError, fetchPageError, fetchPageSourceError, fetchRomanticVideoError, fetchRomanticImagesError, fetchMediaError, fetchMediaApiError, noMediaFoundError, needText, disXvdl } = lang;

//============================ TIK TOK ============================

cmd({
    pattern: "tiktok",
    alias: ["tt", "ttdl"],
    react: "🎵",
    desc: "Download TikTok videos",
    category: "download",
    use: "tiktok < TikTok URL >",
    filename: __filename
}, async (conn, m, mek, { from, q, reply, prefix }) => {
    try {
        if (!q) return await reply(tiktokMg, "❓");

        const url = q.trim().split(" ")[0];
        if (!url.includes("tiktok.com")) return await reply("❌ Please provide a valid TikTok URL.", "❌");

        // Try endpoints in order, stop at first success
        const endpoints = ["tiktok", "tiktokdlv2", "tiktokdlv3", "tiktokdlv4"];
        let result = null;
        for (const ep of endpoints) {
            try {
                const apiUrl = `https://api.princetechn.com/api/download/${ep}?apikey=${encodeURIComponent(PRINCE_API_KEY)}&url=${encodeURIComponent(url)}`;
                const res = await axios.get(apiUrl, { timeout: 25000 });
                if (res.data?.success && res.data?.result) { result = res.data.result; break; }
            } catch (_) { continue; }
        }

        if (!result) return await reply(tiktokFailMg, "❌");

        // Normalize fields — each endpoint uses different key names
        const title      = result.title || "TikTok";
        const duration   = result.duration;
        const cover      = result.cover || result.thumbnailUrl || config.LOGO;
        const videoSD    = result.video || result.videoUrl || null;
        const videoHD    = result.video_hd || null;
        const music      = result.music || result.audioUrl || null;
        const authorName = result.author?.name || result.username || "Unknown";
        const durationStr = duration ? `${duration}s` : "Unknown";

        let info = (config.TIKTOK_DETAILS_MESSAGE && config.TIKTOK_DETAILS_MESSAGE !== "default")
            ? formatMessage(config.TIKTOK_DETAILS_MESSAGE, { title, duration: durationStr, author: authorName })
            : `\`${getBotName() || "PRINCE-MDX"} TIKTOK\`\n\n` +
`┏━━━━━━━━━━━━━━━━┓
➠ Title   : ${title}
➠ Duration: ${durationStr}
➠ Author  : ${authorName}
┗━━━━━━━━━━━━━━━━┛\n`;

        const numrep = [];
        let idx = 1;

        if (videoSD || videoHD) {
            info += `\n${numreplyMg}\n\n➠ *[${idx}] Video*\n`;
            if (videoSD && videoHD) {
                info += `${idx}.1  SD Video (mp4)\n${idx}.2  SD Document (mp4)\n${idx}.3  HD Video (mp4)\n${idx}.4  HD Document (mp4)\n`;
                numrep.push(`${idx}.1 ${prefix}tt_dl ${videoSD} SD VIDEO=${title}`);
                numrep.push(`${idx}.2 ${prefix}tt_dl ${videoSD} SD DOC=${title}`);
                numrep.push(`${idx}.3 ${prefix}tt_dl ${videoHD} HD VIDEO=${title}`);
                numrep.push(`${idx}.4 ${prefix}tt_dl ${videoHD} HD DOC=${title}`);
            } else {
                const vid = videoHD || videoSD;
                const label = videoHD ? "HD" : "SD";
                info += `${idx}.1  Video (mp4)\n${idx}.2  Document (mp4)\n`;
                numrep.push(`${idx}.1 ${prefix}tt_dl ${vid} ${label} VIDEO=${title}`);
                numrep.push(`${idx}.2 ${prefix}tt_dl ${vid} ${label} DOC=${title}`);
            }
            idx++;
        }

        if (music) {
            info += `➠ *[${idx}] Music*\n${idx}.1  Audio\n${idx}.2  Document\n${idx}.3  Voice Note\n`;
            numrep.push(`${idx}.1 ${prefix}tt_dl ${music} MUSIC AUDIO=${title}`);
            numrep.push(`${idx}.2 ${prefix}tt_dl ${music} MUSIC DOC=${title}`);
            numrep.push(`${idx}.3 ${prefix}tt_dl ${music} MUSIC VOICE=${title}`);
        }

        info += `\n> ${config.FOOTER}`;

        const sentMsg = await conn.sendMessage(from, {
            image: { url: cover },
            caption: info
        }, { quoted: mek });

        await conn.sendMessage(from, { react: { text: "🎵", key: sentMsg.key } });
        await storenumrepdata({ key: sentMsg.key, numrep, method: "decimal" });

    } catch (e) {
        console.log(e);
        await reply(errorMg, "❌");
    }
});

cmd({
    pattern: "tt_dl",    
    react: "⬇️",
    dontAddCommandList: true,
    filename: __filename
}, async (conn, m, mek, { from, q, reply }) => {
    try {
        
        if (!q || !q.includes("https")) {
            return await reply(notFoundMg, "📛");
        }

        const url = q.split(" ")[0];
        const quality = q.split(" ")[1];
        const type = q.split(" ")[2].split("=")[0].toLowerCase() || 'video';
        const title = q.split("=")[1] || '';

        if(quality === "MUSIC"){
                
                if(type === "audio"){
        await conn.sendMessage(from, { audio: { url }, mimetype: "audio/mpeg" }, { quoted: mek });
        await m.react("✅");
                        
                } else if(type === "doc"){
        await conn.sendMessage(from, { document: { url }, fileName: `${title}.mp3`, mimetype: "audio/mpeg", caption: `${title}\n\n> ${config.FOOTER}` }, { quoted: mek });
        await m.react("✅");
                        
                } else if(type === "voice"){
        await conn.sendMessage(from, { audio: { url }, mimetype: "audio/mpeg", ptt: false }, { quoted: mek }); // MP3 cannot be a WhatsApp voice note (needs OGG/Opus)
        await m.react("✅");
                        
            }  
                
        } else if(type === "video"){
        const msg = await conn.sendMessage(from, { text: `📥 Downloading ${quality} Video...` }, { quoted: mek });
        await conn.sendMessage(from, { video: { url }, fileName: `${title}.mp4`, caption: `🎥 *Here is your TikTok Video!*\n\n_${title}_\n\n> ${config.FOOTER}` }, { quoted: mek });
        await m.react("✅");
        await conn.sendMessage(from, { text: mediaMg , edit : msg.key })
            
        } else if(type === "doc"){
        const msg = await conn.sendMessage(from, { text: `📥 Downloading ${quality} Video...` }, { quoted: mek });
        await conn.sendMessage(from, { document: { url }, fileName: `${title}.mp4`, mimetype: "video/mp4", caption: `🎥 *Here is your TikTok Video!*\n\n_${title}_\n\n> ${config.FOOTER}` }, { quoted: mek });
        await m.react("✅");
        await conn.sendMessage(from, { text: mediaMg , edit : msg.key })
            
        }
        
    } catch (e) {
        console.log(e);
        await reply(errorMg, "❌");
    }
});

//============================ SONG & VIDEO ============================

cmd({
    pattern: "play1",
    alias: ["ytmp3", "ytmp3dl"],
    react: "🎵",
    desc: "Download song (choose type)",
    category: "download",
    use: "play1 < Text or YT URL >",
    filename: __filename
}, async (conn, m, mek, { from, q, reply, prefix, assistantRequest }) => {
    try {
        
        if (!q) return await reply(ytMg, "❓");

        const { video } = await searchYoutubeFromKeithApi(q.trim());
        const url = video.url;
        const title = video.title || "YouTube";

        // Natural-language assistant requests should deliver the audio directly.
        // .play1 is the interactive menu version; .play sends directly.
        if (assistantRequest) {
            const directDownloader = commands.find((candidate) => candidate.pattern === "ytmp3_dl");
            if (!directDownloader) throw new Error("The direct audio downloader is unavailable.");
            return await directDownloader.function(conn, m, mek, {
                from,
                q: `${url} AUDIO ${title}`,
                reply
            });
        }

        const image = video.thumbnail || "";
        const timestamp = video.duration || "Unknown";
        const ago = video.published || "Unknown";
        const views = video.views || "Unknown";
        const author = { name: video.author?.name || video.channel?.name || "Unknown" };

        let info = 
`\`${getBotName() || "PRINCE MDX"} SONG \`\n\n` +
`┏━━━━━━━━━━━━━━━━━┓
➠ Title: ${title || "Unknown"}
➠ Duration: ${timestamp || "Unknown"}
➠ Views: ${views || "Unknown"}
➠ Release Ago: ${ago || "Unknown"}
➠ Author: ${author?.name || "Unknown"}
➠ Url: ${url || "Unknown"}
┗━━━━━━━━━━━━━━━━━┛
`;
            
            info += `\n${numreplyMg}\n` +
`1.1  Audio Type
1.2  Document Type
1.3  Voice Type

> ${config.FOOTER}`;

            const numrep = [];
            numrep.push(`1.1 ${prefix}ytmp3_dl ${url} AUDIO ${title}`);
            numrep.push(`1.2 ${prefix}ytmp3_dl ${url} DOC ${title}`);
            numrep.push(`1.3 ${prefix}ytmp3_dl ${url} VOICE ${title}`);
            const sentMsg = await conn.sendMessage(from, { 
                image: { url: image }, 
                caption: info
            }, { quoted: mek });
        
            const messageKey = sentMsg.key;
            await conn.sendMessage(from, { react: { text: '🎶', key: messageKey } });
            const jsonmsg = {
                key : messageKey,
                numrep,
                method : 'decimal'
            }
            await storenumrepdata(jsonmsg) 

    } catch (error) {
        console.error(error);
        await reply("❌ Could not find or download that song. Check the name and try again in a few minutes.", "❌");
    }
});


cmd({
    pattern: "ytmp3_dl",    
    react: "⬇️",
    dontAddCommandList: true,
    filename: __filename
}, async (conn, m, mek, { from, q, reply }) => {
    try {

        if (!q || !q.includes("https")) {
            return await reply(notFoundMg, "📛");
        }

        const parts = q.split(" ");
        const url = parts[0];
        const type = parts[1]?.trim().toLowerCase() || 'audio';
        const title = parts.slice(2).join(" ") || 'Unknown Title';

        const { downloadUrl, title: apiTitle, lane } = await resolveYoutubeDownload(url, "audio", 128);

        if(!downloadUrl){
            reply(downUrlNotfound, "⁉️");
            return;
        }

        // Stream host -> Baileys -> WhatsApp; never buffer the whole song.
        const media = createYoutubeMediaOpener(url, "audio", 128, downloadUrl, lane);
        const sanitizedTitle = (apiTitle || title).replace(/[<>:\"/\\|?*]/g, '').substring(0, 100);
        const audioPayload = (stream) => ({
            audio: { stream },
            mimetype: "audio/mpeg",
            fileName: `${sanitizedTitle}.mp3`
        });
        const documentPayload = (stream) => ({
            document: { stream },
            fileName: `${sanitizedTitle}.mp3`,
            mimetype: "audio/mpeg",
            caption: `${sanitizedTitle}\n\n> ${config.FOOTER}`
        });

        if(type === "audio"){
            const { stream } = await media.open();
            await m.react("⬆️");
            await sendStreamed(conn, from, audioPayload(stream), mek);
            await m.react("✅");

        } else if(type === "doc"){
            const { stream } = await media.open();
            await m.react("⬆️");
            await sendStreamed(conn, from, documentPayload(stream), mek);
            await m.react("✅");

        } else if(type === "voice"){
            const { stream } = await media.open();
            await m.react("⬆️");
            await sendStreamed(conn, from, {
                ...audioPayload(stream),
                ptt: false, // MP3 cannot be a WhatsApp voice note (needs OGG/Opus)
            }, mek);
            await m.react("✅");

        } else if(type === "both"){
            // .play: audio first, then document from a fresh stream. No menu.
            const first = await media.open();
            await m.react("⬆️");
            await sendStreamed(conn, from, audioPayload(first.stream), mek);
            try {
                const second = await media.open();
                await sendStreamed(conn, from, documentPayload(second.stream), mek);
            } catch (docError) {
                console.log(docError);
                await reply("⚠️ Audio sent, but the document copy failed.", "⚠️");
            }
            await m.react("✅");
        }
    } catch (e) {
        console.log(e);
        await reply("❌ Could not download that song. The download service failed — please try again in a few minutes.", "❌");
    }
});

cmd({
    pattern: "video1",
    alias: ["ytmp4", "ytmp4dl"],
    react: "🎥",
    desc: "Download video (choose type)",
    category: "download",
    use: "video1 < Text or YT URL >",
    filename: __filename
}, async (conn, m, mek, { from, q, reply, prefix, assistantRequest }) => {
    try {
        
        if (!q) return await reply(ytMg, "❓");

        const { video } = await searchYoutubeFromKeithApi(q.trim());
        const url = video.url;
        const title = video.title || "YouTube";

        // Natural-language assistant requests deliver the video directly
        // at the default quality. No quality/format menu, no extra messages.
        // .video1 is the interactive menu version; .video sends directly.
        if (assistantRequest) {
            const directDownloader = commands.find((candidate) => candidate.pattern === "ytmp4_dl");
            if (!directDownloader) throw new Error("The direct video downloader is unavailable.");
            return await directDownloader.function(conn, m, mek, {
                from,
                q: `${url} VIDEO`,
                reply
            });
        }

        const image = video.thumbnail || "";
        const timestamp = video.duration || "Unknown";
        const ago = video.published || "Unknown";
        const views = video.views || "Unknown";
        const author = { name: video.author?.name || video.channel?.name || "Unknown" };

        let info = 
`\`${getBotName() || "PRINCE-MDX"} YTMP4\`\n\n` +
`┏━━━━━━━━━━━━━━━━━┓
➠ Title: ${title || "Unknown"}
➠ Duration: ${timestamp || "Unknown"}
➠ Views: ${views || "Unknown"}
➠ Release Ago: ${ago || "Unknown"}
➠ Author: ${author?.name || "Unknown"}
➠ Url: ${url || "Unknown"}
┗━━━━━━━━━━━━━━━━━┛
`;
            
            info += `\n${numreplyMg}\n\n` +
` ➠ *[1] Video Type*
1.1  Video
➠ *[2] Document Type*
2.1  Document

> ${config.FOOTER}`;

        const numrep = [];
        numrep.push(`1.1 ${prefix}ytmp4_dl ${url} VIDEO`);
        numrep.push(`2.1 ${prefix}ytmp4_dl ${url} DOC`);
        const sentMsg = await conn.sendMessage(from, { image: { url: image }, caption: info }, { quoted: mek });

        
        const messageKey = sentMsg.key;
        await conn.sendMessage(from, { react: { text: '🎬', key: messageKey } });
        const jsonmsg = {
                          key : messageKey,
                          numrep,
                          method : 'decimal'
                          }
                        await storenumrepdata(jsonmsg)

        
    } catch (error) {
        console.error(error);
        await reply("❌ Could not find or download that video. Check the name and try again in a few minutes.", "❌");
    }
});

cmd({
    pattern: "ytmp4_dl",    
    react: "⬇️",
    dontAddCommandList: true,
    filename: __filename
}, async (conn, m, mek, { from, q, reply }) => {
    try {
        
        if (!q || !q.includes("https")) {
            return await reply(notFoundMg, "📛");
        }

        const parts = q.trim().split(/\s+/);
        const url = parts[0];
        // Previously saved replies may include a quality token; the API chooses quality itself.
        const type = parts.find((part) => ["video", "doc", "both"].includes(part.toLowerCase()))?.toLowerCase() || "doc";
        const durationSec = parseInt(parts[parts.findIndex((part) => part.toLowerCase() === "both") + 1], 10) || 0;
        const { downloadUrl, title: apiTitle, lane } = await resolveYoutubeDownload(url, "video", 720);

        if(!downloadUrl){
                reply(downUrlNotfound, "⁉️");
                return
        }

        // Stream host -> Baileys -> WhatsApp; never buffer the whole video.
        const media = createYoutubeMediaOpener(url, "video", 720, downloadUrl, lane);
        const safeTitle = (apiTitle || 'YouTube Video').replace(/[<>:\"/\\|?*]/g, '').substring(0, 100);
        const videoPayload = (stream) => ({ video: { stream }, caption: `${apiTitle || 'YouTube Video'}\n\n> ${config.FOOTER}` });
        const documentPayload = (stream, title) => ({ document: { stream }, fileName: `${title}.mp4`, mimetype: "video/mp4", caption: `${title}\n\n> ${config.FOOTER}` });

        if(type === "video"){
            const { stream } = await media.open();
            await m.react("⬆️");
            await sendStreamed(conn, from, videoPayload(stream), mek);
            await m.react("✅");

        } else if(type === "doc"){
            const { stream } = await media.open();
            await m.react("⬆️");
            await sendStreamed(conn, from, documentPayload(stream, apiTitle || 'YouTube Video'), mek);
            await m.react("✅");

        } else if(type === "both"){
            // .video: video first, then document from a fresh stream. No menu.
            // Very long/large videos: document only, avoid double huge upload.
            // Size comes from the stream's content-length, no buffering.
            const first = await media.open();
            await m.react("⬆️");
            if (durationSec > 1200 || first.contentLength > 64 * 1024 * 1024) {
                await sendStreamed(conn, from, documentPayload(first.stream, safeTitle), mek);
                await reply("📄 Sent as document only (large video). Use .video1 for options.", "📄");
                await m.react("✅");
            } else {
                await sendStreamed(conn, from, { video: { stream: first.stream }, caption: `${safeTitle}\n\n> ${config.FOOTER}` }, mek);
                try {
                    const second = await media.open();
                    await sendStreamed(conn, from, documentPayload(second.stream, safeTitle), mek);
                } catch (docError) {
                    console.log(docError);
                    if (!silent) await reply("⚠️ Video sent, but the document copy failed.", "⚠️");
                }
                await m.react("✅");
            }
        }
    } catch (e) {
        console.log(e);
        await reply("❌ Could not download that video. The download service failed — please try again in a few minutes.", "❌");
    }
});


// Direct send: no menu, no info card. Audio/video + document, each streamed.
function parseDurationSeconds(value) {
    if (typeof value === "number") return value;
    const text = String(value || "").trim();
    if (/^\d+$/.test(text)) return parseInt(text, 10);
    const parts = text.split(":").map((part) => parseInt(part, 10));
    if (parts.some(Number.isNaN)) return 0;
    return parts.reduce((total, part) => total * 60 + part, 0);
}

cmd({
    pattern: "play",
    alias: ["song", "mp3"],
    react: "🎵",
    desc: "Download song directly (audio + document)",
    category: "download",
    use: "play < Text or YT URL >",
    filename: __filename
}, async (conn, m, mek, { from, q, reply, assistantRequest }) => {
    try {
        if (!q) return await reply(ytMg, "❓");
        const { video } = await searchYoutubeFromKeithApi(q.trim());
        const directDownloader = commands.find((candidate) => candidate.pattern === "ytmp3_dl");
        if (!directDownloader) throw new Error("The direct audio downloader is unavailable.");
        // Assistant requests stay single-type; humans get both types.
        const type = assistantRequest ? "AUDIO" : "BOTH";
        return await directDownloader.function(conn, m, mek, {
            from,
            q: `${video.url} ${type} ${video.title || "YouTube"}`,
            reply
        });
    } catch (error) {
        console.error(error);
        await reply("❌ Could not find or download that song. Check the name and try again in a few minutes.", "❌");
    }
});

cmd({
    pattern: "video",
    alias: ["mp4"],
    react: "🎥",
    desc: "Download video directly (video + document)",
    category: "download",
    use: "video < Text or YT URL >",
    filename: __filename
}, async (conn, m, mek, { from, q, reply, assistantRequest }) => {
    try {
        if (!q) return await reply(ytMg, "❓");
        const { video } = await searchYoutubeFromKeithApi(q.trim());
        const directDownloader = commands.find((candidate) => candidate.pattern === "ytmp4_dl");
        if (!directDownloader) throw new Error("The direct video downloader is unavailable.");
        const type = assistantRequest ? "VIDEO" : `BOTH ${parseDurationSeconds(video.duration)}`;
        return await directDownloader.function(conn, m, mek, {
            from,
            q: `${video.url} ${type}`,
            reply
        });
    } catch (error) {
        console.error(error);
        await reply("❌ Could not find or download that video. Check the name and try again in a few minutes.", "❌");
    }
});

//============================ FACEBOOK ============================

cmd({
    pattern: "fb",
    alias: ["fbdl", "facebook"],
    react: "🏓",
    desc: "Download Fb videos",
    category: "download",
    use: "fb < Fb URL >",
    filename: __filename
}, async (conn, m, mek, { from, q, reply, prefix }) => {
    try {

        if (!q || !isUrl(q)) {
            return await reply(fbMg, "❓");
        }

        const response = await fetchJson(
            `https://api.princetechn.com/api/download/facebookv2?apikey=${encodeURIComponent(PRINCE_API_KEY)}&url=${encodeURIComponent(q)}`
        );

        const result = response?.result;
        if (!result?.links?.length) {
            return await reply(fbFailMg, "❌");
        }

        const { title, thumbnail, duration, uploader } = result;

        let info =
            `\` ${getBotName() || "PRINCE-𝖬𝖣X"} 𝖥𝖡 DOWNLO..\`\n\n` +
            `┏━━━━━━━━━━━━━━━━━┓\n` +
            `┣ 🎵 *Title:* ${title || 'Facebook Video'}\n` +
            (uploader ? `┣ 👤 *By:* ${uploader}\n` : '') +
            (duration  ? `┣ ⏱️ *Duration:* ${duration}\n` : '') +
            `┗━━━━━━━━━━━━━━━━━┛\n\n`;

        const numrep = [];
        const qualityIcons = { '1920p': '🎬', '1280p': '🎬', '960p': '📹', '640p': '📹' };

        for (const link of result.links) {
            const icon = qualityIcons[link.quality] || '📹';
            const optNum = numrep.length + 1;
            info += `*${formatNumber(optNum)}.* ${icon} Download ${link.quality} Video\n`;
            numrep.push(`${prefix}fb_dl ${link.url} ${link.quality} video=${title || 'FB_Video'}`);
        }

        info += `\n> ${config.FOOTER}`;

        const sentMsg = await conn.sendMessage(from, {
            image: { url: thumbnail || config.LOGO },
            caption: info,
        }, { quoted: mek });

        await storenumrepdata({
            key: sentMsg.key,
            numrep,
            method: "nondecimal",
        });

    } catch (e) {
        console.log(e);
        await reply(errorMg, "❌");
    }
});

cmd({
    pattern: "fb_dl",    
    react: "⬇️",
    dontAddCommandList: true,
    filename: __filename
}, async (conn, m, mek, { from, q, reply }) => {
    try {
        
        if (!q || !q.includes("https")) {
            return await reply(notFoundMg, "📛");
        }

        const url = q.split(" ")[0];
        const quality = q.split(" ")[1];
        const type = q.split(" ")[2].split("=")[0].toLowerCase() || 'video';
        const title = q.split("=")[1] || '';

        if(type === "video"){
        const msg = await conn.sendMessage(from, { text: `📥 Downloading ${quality} Video...` }, { quoted: mek });
        await conn.sendMessage(from, { video: { url }, fileName: `${title}.mp4`, caption: `🎥 *Here is your FB Video!*\n\n> ${config.FOOTER}` }, { quoted: mek });
        await m.react("✅");
        await conn.sendMessage(from, { text: mediaMg , edit : msg.key })
            
        } else {
        const msg = await conn.sendMessage(from, { text: `📥 Downloading ${quality} Video...` }, { quoted: mek });
        await conn.sendMessage(from, { document: { url }, fileName: `${title}.mp4`, mimetype: "video/mp4", caption: `🎥 *Here is your FB Video!*\n\n> ${config.FOOTER}` }, { quoted: mek });
        await m.react("✅");
        await conn.sendMessage(from, { text: mediaMg , edit : msg.key })
            
        }
        
    } catch (e) {
        console.log(e);
        await reply(errorMg, "❌");
    }
});

//============================ APK ============================
cmd({
    pattern: "apk",
    alias: ["app", "apps", "application"],
    react: "📦",
    desc: "Download Apps",
    category: "download",
    use: "apk < App name >",
    filename: __filename
}, async (conn, m, mek, { from, q, reply, prefix }) => {
    try {
        
        if (!q) {
            return await reply(apkMg, "❓");
        }

        const response = await apkSearch(q);
        if(!response || response.length === 0) return await reply(notFoundMg, "📛");
        const numrep = [];
        let info = `\`${getBotName() || "PRINCE-𝖬𝖣X"} 𝖠𝖯𝖪 \`\n\n`;
        info += `📦 *Results for:* _${q}_\n\n`;

        const maxResults = Math.min(response.length, 15);
        for (let i = 0; i < maxResults; i++) {
            info += `*${formatNumber(i + 1)}.* ${response[i].name}\n`;
            numrep.push(`${prefix}apk_dl ${response[i].id}`);
        }

        info += `\n> ${config.FOOTER}`;

        const sentMsg = await conn.sendMessage(from, { image: { url: config.LOGO }, caption: info },
            { quoted: mek },
        );

        await storenumrepdata({
            key: sentMsg.key,
            numrep,
            method: "nondecimal",
        });
        
    } catch (e) {
        console.log(e);
        await reply(errorMg, "❌");
    }
});

cmd({
    pattern: "apk_dl",    
    react: "⬇️",
    dontAddCommandList: true,
    filename: __filename
}, async (conn, m, mek, { from, q, reply }) => {
    try {
        
        if (!q) {
            return await reply(notFoundMg, "📛");
        }
        
        const apkdl = await apkDownload(q);
        await conn.sendMessage(from, { react: { text: '⬆', key: mek.key } })
        if (!apkdl) return reply(notFoundMg)
        
        let msg = 
`APK NAME: ${apkdl.name}
➠ Package: ${apkdl.package}
➠ Size: ${apkdl.size}
➠ Last Update: ${apkdl.lastUpdate}

${config.FOOTER}`;
        
        await conn.sendMessage(from, { image: { url: apkdl.image || config.LOGO }, caption: `${msg}` }, { quoted: mek })
        const dom = await conn.sendMessage(from, { document: { url: apkdl.dl_link }, mimetype: "application/vnd.android.package-archive", fileName: apkdl.name + '.apk', caption: `${apkdl.name}\n\n${config.FOOTER}` }, { quoted: mek })
        await conn.sendMessage(from, { react: { text: '📦', key: dom.key } })
        await conn.sendMessage(from, { react: { text: `✅`, key: mek.key } })
        
    } catch (e) {
        console.log(e);
        await reply(errorMg, "❌");
    }
});

//============================ PORNHUB (XNXX) ============================
cmd({
    pattern: "pornhub",
    alias: ["ph", "phdl", "porndl", "xnxx"],
    react: "🔞",
    desc: "Search & Download Pornhub/XNXX Video",
    category: "download",
    use: "pornhub <query or url>",
    filename: __filename
}, async (conn, m, mek, { from, q, reply, prefix, isDev }) => {
    try {
        if(config?.XVIDEO_DL !== 'true' && !isDev){
            return await reply(disXvdl, "");
        }

        if (!q) {
            return await reply(`🔞 *Pornhub/XNXX Downloader*\n\nSearch or send a URL.\n\n*Usage:*\n${prefix}pornhub <search query>\n${prefix}pornhub <url>`, "❓");
        }

        if (q.startsWith("http")) {
            await reply("⏳ *Fetching video info...*");
            const res = await fetchJson(`https://api.princetechn.com/api/download/xnxxdl?apikey=${encodeURIComponent(PRINCE_API_KEY)}&url=${encodeURIComponent(q)}`);

            if (!res?.success || !res?.result) {
                return await reply("❌ Failed to fetch video. Check the URL and try again.");
            }

            const { title, image, info, duration, files } = res.result;
            if (!files?.low && !files?.high) return await reply("❌ No download URLs found.");

            let infoText = `\`${getBotName() || "PRINCE-MDX"} 𝖯𝖮𝖱𝖭𝖧𝖴𝖡\`\n\n` +
`┏━━━━━━━━━━━━━━━━━┓\n` +
`➠ Title: ${title || "Unknown"}\n` +
`➠ Duration: ${duration || "N/A"}s\n` +
`➠ Info: ${info || "N/A"}\n` +
`┗━━━━━━━━━━━━━━━━━┛\n\n` +
`${numreplyMg}\n`;

            const numrep = [];
            let optNum = 1;
            if (files.low) {
                infoText += `1.${optNum}  📥 Low Quality (240p)\n`;
                numrep.push(`1.${optNum} ${prefix}ph_dl ${title || "pornhub_video"}🎈${files.low}🎈${image || config.LOGO}`);
                optNum++;
            }
            if (files.high) {
                infoText += `1.${optNum}  📥 High Quality (360p)\n`;
                numrep.push(`1.${optNum} ${prefix}ph_dl ${title || "pornhub_video"}🎈${files.high}🎈${image || config.LOGO}`);
                optNum++;
            }
            infoText += `\n> ${config.FOOTER}`;
            const sentMsg = await conn.sendMessage(from, {
                image: { url: image || config.LOGO },
                caption: infoText
            }, { quoted: mek });
            await conn.sendMessage(from, { react: { text: '🔞', key: sentMsg.key } });
            await storenumrepdata({ key: sentMsg.key, numrep, method: 'decimal' });

        } else {
            await reply("🔍 *Searching...*");
            const searchUrl = `https://xnxx.health/?k=${encodeURIComponent(q)}&p=${Math.floor(Math.random() * 3) + 1}`;
            const result = await axios.get(searchUrl, { timeout: 15000 });
            const $ = cheerio.load(result.data);
            const results = [];

            $("div.thumb-block").each(function (i) {
                if (i >= 10) return false;
                const el = $(this);
                const linkEl = el.find("div.thumb-under p a");
                const t = linkEl.attr("title") || linkEl.text().trim();
                const href = linkEl.attr("href");
                const thumb = el.find("div.thumb-inside img").attr("src");
                const dur = el.find("p.metadata").text().trim().match(/(\d+min)/)?.[1] || "";
                if (t && href) {
                    results.push({ title: t, url: "https://xnxx.health" + href, duration: dur, thumb });
                }
            });

            if (!results.length) return await reply(notFoundMg, "📛");

            let info = `\`${getBotName() || "PRINCE-MDX"} 𝖯𝖮𝖱𝖭𝖧𝖴𝖡 𝖲𝖤𝖠𝖱𝖢𝖧\`\n\n`;
            info += `🔍 Results for: *${q}*\n\n`;
            const numrep = [];
            results.forEach((r, i) => {
                info += `*${i + 1}.* ${r.title}\n⏱ ${r.duration || "N/A"}\n\n`;
                numrep.push(`${prefix}ph_search ${r.url}`);
            });
            info += `${numreplyMg}\n\n> ${config.FOOTER}`;
            const sentMsg = await conn.sendMessage(from, {
                image: { url: results[0].thumb || config.LOGO },
                caption: info
            }, { quoted: mek });
            await conn.sendMessage(from, { react: { text: '🔞', key: sentMsg.key } });
            await storenumrepdata({ key: sentMsg.key, numrep, method: 'nondecimal' });
        }

    } catch (e) {
        console.log(e);
        await reply(errorMg, "❌");
    }
});

cmd({
    pattern: "ph_search",
    react: "🔞",
    dontAddCommandList: true,
    filename: __filename
}, async (conn, m, mek, { from, q, reply, prefix, isDev }) => {
    try {
        if(config?.XVIDEO_DL !== 'true' && !isDev){
            return await reply(disXvdl, "");
        }
        if (!q) return await reply(notFoundMg);

        await reply("⏳ *Fetching video info...*");
        const res = await fetchJson(`https://api.princetechn.com/api/download/xnxxdl?apikey=${encodeURIComponent(PRINCE_API_KEY)}&url=${encodeURIComponent(q)}`);

        if (!res?.success || !res?.result) {
            return await reply("❌ Failed to fetch video.");
        }

        const { title, image, info, duration, files } = res.result;
        if (!files?.low && !files?.high) return await reply("❌ No download URLs found.");

        let infoText = `\`${getBotName() || "PRINCE-MDX"} 𝖯𝖮𝖱𝖭𝖧𝖴𝖡\`\n\n` +
`┏━━━━━━━━━━━━━━━━━┓\n` +
`➠ Title: ${title || "Unknown"}\n` +
`➠ Duration: ${duration || "N/A"}s\n` +
`➠ Info: ${info || "N/A"}\n` +
`┗━━━━━━━━━━━━━━━━━┛\n\n` +
`${numreplyMg}\n`;

        const numrep = [];
        let optNum = 1;
        if (files.low) {
            infoText += `1.${optNum}  📥 Low Quality (240p)\n`;
            numrep.push(`1.${optNum} ${prefix}ph_dl ${title || "pornhub_video"}🎈${files.low}🎈${image || config.LOGO}`);
            optNum++;
        }
        if (files.high) {
            infoText += `1.${optNum}  📥 High Quality (360p)\n`;
            numrep.push(`1.${optNum} ${prefix}ph_dl ${title || "pornhub_video"}🎈${files.high}🎈${image || config.LOGO}`);
            optNum++;
        }
        infoText += `\n> ${config.FOOTER}`;
        const sentMsg = await conn.sendMessage(from, {
            image: { url: image || config.LOGO },
            caption: infoText
        }, { quoted: mek });
        await conn.sendMessage(from, { react: { text: '🔞', key: sentMsg.key } });
        await storenumrepdata({ key: sentMsg.key, numrep, method: 'decimal' });

    } catch (e) {
        console.log(e);
        await reply(errorMg, "❌");
    }
});

cmd({
    pattern: "ph_dl",
    react: "⬇️",
    dontAddCommandList: true,
    filename: __filename
}, async (conn, m, mek, { from, q, reply, isDev }) => {
    try {
        if(config?.XVIDEO_DL !== 'true' && !isDev){
            return await reply(disXvdl, "");
        }

        if (!q) return await reply(notFoundMg);

        const parts = q.split('🎈');
        const title = parts[0] || 'pornhub_video';
        const downloadUrl = parts[1] || '';
        const image = parts[2] || config.LOGO;

        if (!downloadUrl) return await reply("❌ No download URL found.");

        const rawBuffer = await getThumbnailFromUrl(image);
        const thumbnailBuffer = await resizeThumbnail(rawBuffer);
        await m.react('⬆️');

        await conn.sendMessage(from, {
            document: { url: downloadUrl },
            jpegThumbnail: thumbnailBuffer,
            mimetype: "video/mp4",
            fileName: title + '.mp4',
            caption: `🔞 ${title}\n\n${config.FOOTER}`
        }, { quoted: mek });

        await m.react('✔️');

    } catch (e) {
        console.error(e);
        await reply(errorMg, "❌");
    }
});

//============================ XVIDEO ============================
cmd({
    pattern: "xvideo",
    alias: ["xv", "xvdl", "xvideodl"],
    react: "🔞",
    desc: "Search & Download Xvideo",
    category: "download",
    use: "xvideo <query or url>",
    filename: __filename
}, async (conn, m, mek, { from, q, reply, prefix, isDev }) => {
    try {
        if(config?.XVIDEO_DL !== 'true' && !isDev){
            return await reply(disXvdl, "");
        }

        if (!q) {
            return await reply(`🔞 *Xvideo Downloader*\n\nSearch or send a URL.\n\n*Usage:*\n${prefix}xvideo <search query>\n${prefix}xvideo <url>`, "❓");
        }

        if (q.startsWith("http")) {
            await reply("⏳ *Fetching video info...*");
            const res = await fetchJson(`https://api.princetechn.com/api/download/xvideosdl?apikey=${encodeURIComponent(PRINCE_API_KEY)}&url=${encodeURIComponent(q)}`);

            if (!res?.success || !res?.result) {
                return await reply("❌ Failed to fetch video. Check the URL and try again.");
            }

            const { title, thumbnail, download_url, views, votes, likes, dislikes, size } = res.result;
            if (!download_url) return await reply("❌ No download URL found.");

            let infoText = `\`${getBotName() || "PRINCE-MDX"} 𝖷𝖵𝖨𝖣𝖤𝖮\`\n\n` +
`┏━━━━━━━━━━━━━━━━━┓\n` +
`➠ Title: ${title || "Unknown"}\n` +
`➠ Views: ${views || "N/A"}\n` +
`➠ Votes: ${votes || "N/A"}\n` +
`➠ Likes: ${likes || "N/A"} | Dislikes: ${dislikes || "N/A"}\n` +
`➠ Size: ${size || "N/A"}\n` +
`┗━━━━━━━━━━━━━━━━━┛\n\n` +
`${numreplyMg}\n` +
`1.1  📥 Download Video\n` +
`\n> ${config.FOOTER}`;

            const numrep = [];
            numrep.push(`1.1 ${prefix}xvid_dl ${title || "xvideo"}🎈${download_url}🎈${thumbnail || config.LOGO}`);
            const sentMsg = await conn.sendMessage(from, {
                image: { url: thumbnail || config.LOGO },
                caption: infoText
            }, { quoted: mek });
            await conn.sendMessage(from, { react: { text: '🔞', key: sentMsg.key } });
            await storenumrepdata({ key: sentMsg.key, numrep, method: 'decimal' });

        } else {
            await reply("🔍 *Searching...*");
            const results = await xvideosSearch(q);

            if (!results?.length) return await reply(notFoundMg, "📛");

            const limited = results.slice(0, 10);
            let info = `\`${getBotName() || "PRINCE-MDX"} 𝖷𝖵𝖨𝖣𝖤𝖮 𝖲𝖤𝖠𝖱𝖢𝖧\`\n\n`;
            info += `🔍 Results for: *${q}*\n\n`;
            const numrep = [];
            limited.forEach((r, i) => {
                info += `*${i + 1}.* ${r.title}\n⏱ ${r.duration || "N/A"} ${r.quality ? `| ${r.quality}` : ""}\n\n`;
                numrep.push(`${prefix}xvid_search ${r.url}`);
            });
            info += `${numreplyMg}\n\n> ${config.FOOTER}`;
            const sentMsg = await conn.sendMessage(from, {
                image: { url: limited[0].thumb || config.LOGO },
                caption: info
            }, { quoted: mek });
            await conn.sendMessage(from, { react: { text: '🔞', key: sentMsg.key } });
            await storenumrepdata({ key: sentMsg.key, numrep, method: 'nondecimal' });
        }

    } catch (e) {
        console.log(e);
        await reply(errorMg, "❌");
    }
});

cmd({
    pattern: "xvid_search",
    react: "🔞",
    dontAddCommandList: true,
    filename: __filename
}, async (conn, m, mek, { from, q, reply, prefix, isDev }) => {
    try {
        if(config?.XVIDEO_DL !== 'true' && !isDev){
            return await reply(disXvdl, "");
        }
        if (!q) return await reply(notFoundMg);

        await reply("⏳ *Fetching video info...*");
        const res = await fetchJson(`https://api.princetechn.com/api/download/xvideosdl?apikey=${encodeURIComponent(PRINCE_API_KEY)}&url=${encodeURIComponent(q)}`);

        if (!res?.success || !res?.result) {
            return await reply("❌ Failed to fetch video.");
        }

        const { title, thumbnail, download_url, views, votes, likes, dislikes, size } = res.result;
        if (!download_url) return await reply("❌ No download URL found.");

        let infoText = `\`${getBotName() || "PRINCE-MDX"} 𝖷𝖵𝖨𝖣𝖤𝖮\`\n\n` +
`┏━━━━━━━━━━━━━━━━━┓\n` +
`➠ Title: ${title || "Unknown"}\n` +
`➠ Views: ${views || "N/A"}\n` +
`➠ Votes: ${votes || "N/A"}\n` +
`➠ Likes: ${likes || "N/A"} | Dislikes: ${dislikes || "N/A"}\n` +
`➠ Size: ${size || "N/A"}\n` +
`┗━━━━━━━━━━━━━━━━━┛\n\n` +
`${numreplyMg}\n` +
`1.1  📥 Download Video\n` +
`\n> ${config.FOOTER}`;

        const numrep = [];
        numrep.push(`1.1 ${prefix}xvid_dl ${title || "xvideo"}🎈${download_url}🎈${thumbnail || config.LOGO}`);
        const sentMsg = await conn.sendMessage(from, {
            image: { url: thumbnail || config.LOGO },
            caption: infoText
        }, { quoted: mek });
        await conn.sendMessage(from, { react: { text: '🔞', key: sentMsg.key } });
        await storenumrepdata({ key: sentMsg.key, numrep, method: 'decimal' });

    } catch (e) {
        console.log(e);
        await reply(errorMg, "❌");
    }
});

cmd({
    pattern: "xvid_dl",
    react: "⬇️",
    dontAddCommandList: true,
    filename: __filename
}, async (conn, m, mek, { from, q, reply, isDev }) => {
    try {
        if(config?.XVIDEO_DL !== 'true' && !isDev){
            return await reply(disXvdl, "");
        }

        if (!q) return await reply(notFoundMg);

        const parts = q.split('🎈');
        const title = parts[0] || 'xvideo';
        const downloadUrl = parts[1] || '';
        const image = parts[2] || config.LOGO;

        if (!downloadUrl) return await reply("❌ No download URL found.");

        const rawBuffer = await getThumbnailFromUrl(image);
        const thumbnailBuffer = await resizeThumbnail(rawBuffer);
        await m.react('⬆️');

        await conn.sendMessage(from, {
            document: { url: downloadUrl },
            jpegThumbnail: thumbnailBuffer,
            mimetype: "video/mp4",
            fileName: title + '.mp4',
            caption: `🔞 ${title}\n\n${config.FOOTER}`
        }, { quoted: mek });

        await m.react('✔️');

    } catch (e) {
        console.error(e);
        await reply(errorMg, "❌");
    }
});

//============================ ALL IN ONE ============================
// Prince API all-in-one: any social link, one call, direct send (no menu).
async function downloadAllFromPrinceApi(url, quality = 720) {
    const response = await axios.get('https://api.princetechn.com/api/downloader/all', {
        params: { apikey: PRINCE_API_KEY, url, quality, host: 'auto' },
        timeout: 600000,
        validateStatus: () => true,
    });
    const data = response.data;
    const result = data?.result;
    if (response.status < 200 || response.status >= 300 || !data?.success || !result?.download_url) {
        throw new Error(data?.message || `HTTP ${response.status}`);
    }
    return result;
}

function createAllMediaOpener(sourceUrl, initialDownloadUrl) {
    let downloadUrl = initialDownloadUrl;
    return {
        get downloadUrl() { return downloadUrl; },
        async open() {
            try {
                return await openMediaStream(downloadUrl);
            } catch (error) {
                error.response?.data?.destroy?.();
                if (![403, 404, 410].includes(error?.response?.status)) throw error;
                const refreshed = await downloadAllFromPrinceApi(sourceUrl);
                downloadUrl = refreshed.download_url;
                return openMediaStream(downloadUrl);
            }
        },
    };
}

async function sendAllInOne(conn, m, mek, from, reply, rawUrl, { silent = false } = {}) {
    const url = autoAlldl.extractSupportedLink(rawUrl) || String(rawUrl || '').match(/https?:\/\/\S+/)?.[0]?.replace(/[)\]}>.,!?;:'"]+$/g, '');
    if (!url) return await reply(needUrl, "🌐");
    await m.react("⏳");
    const result = await downloadAllFromPrinceApi(url);
    const title = (result.title || 'Download').replace(/[<>:"/\\|?*]/g, '').substring(0, 100) || 'Download';
    const ext = (result.ext || 'mp4').toLowerCase();
    const mimetype = mime.lookup(ext) || 'application/octet-stream';
    const caption = `${title}\n\n> ${config.FOOTER}`;
    const media = createAllMediaOpener(url, result.download_url);
    const isVideo = ['mp4', 'mov', 'webm', 'mkv'].includes(ext);
    const isAudio = ['mp3', 'm4a', 'ogg', 'opus', 'wav'].includes(ext);

    const first = await media.open();
    await m.react("⬆️");
    const large = first.contentLength > 64 * 1024 * 1024 || (result.duration && result.duration > 1200);
    if (isVideo && !large && ext === 'mp4') {
        await sendStreamed(conn, from, { video: { stream: first.stream }, caption }, mek);
        try {
            const second = await media.open();
            await sendStreamed(conn, from, { document: { stream: second.stream }, fileName: `${title}.mp4`, mimetype: 'video/mp4', caption }, mek);
        } catch (docError) {
            console.log(docError);
            await reply("⚠️ Video sent, but the document copy failed.", "⚠️");
        }
    } else if (isAudio) {
        await sendStreamed(conn, from, { audio: { stream: first.stream }, mimetype, ptt: false }, mek);
        try {
            const second = await media.open();
            await sendStreamed(conn, from, { document: { stream: second.stream }, fileName: `${title}.${ext}`, mimetype, caption }, mek);
        } catch (docError) {
            console.log(docError);
        }
    } else {
        await sendStreamed(conn, from, { document: { stream: first.stream }, fileName: `${title}.${ext}`, mimetype, caption }, mek);
        if (large && !silent) await reply("📄 Sent as document only (large file).", "📄");
    }
    await m.react("✅");
}

// `alldl auto on/off` (this chat only), `alldl auto status`.
// Owner only; persisted in the bot DB. No global/all-chats mode.
async function handleAutoAlldlToggle(m, from, reply, parsed, prefix, altChatId) {
    const usage = `🛰️ *Auto Download*\n` +
        `${prefix}alldl auto on — this chat\n` +
        `${prefix}alldl auto off — this chat\n` +
        `${prefix}alldl auto status\n` +
        `Per-chat only: activate it in each group/chat where you want it.`;
    if (parsed.action === 'usage') return await reply(usage);
    if (parsed.action === 'status') {
        const here = autoAlldl.isAutoAlldlEnabled(config, from, altChatId);
        return await reply(
            `🛰️ *Auto Download:* ${here ? 'ON ✅' : 'OFF'} (this chat only)\n` +
            `Social links sent without a command ${here ? 'will download automatically.' : 'will not auto-download here.'}\n\n${usage}`
        );
    }
    const patch = autoAlldl.autoAlldlPatch(config, from, parsed.scope, parsed.turnOn, altChatId);
    for (const [key, value] of Object.entries(patch)) {
        await ymd_db.input(dbData.tableName, key, value);
        if (config[key] !== value) throw new Error('Could not save the auto-download setting, try again.');
    }
    await m.react('✅');
    return await reply(parsed.turnOn
        ? `✅ *Auto Download ON* (this chat only) — social links sent here without a command will download automatically.`
        : `✅ *Auto Download OFF* (this chat) — links will not auto-download here. Use alldl <link> manually.`);
}

cmd({
    pattern: "allinone",
    alias: ["alldl", "aio", "alldown"],
    react: "🛰️",
    desc: "Download from almost any social link (alldl auto on = auto-download links)",
    category: "download",
    use: "alldl <url> | alldl auto on/off",
    filename: __filename
}, async (conn, m, mek, { from, q, reply, isOwners, prefix, remoteJidAlt }) => {
    try {
        const parsedAuto = autoAlldl.parseAutoAlldlArgs(q);
        if (parsedAuto) {
            if (!isOwners) return await reply("❌ Only the owner can change Auto Download.");
            return await handleAutoAlldlToggle(m, from, reply, parsedAuto, prefix || '', remoteJidAlt || mek?.key?.remoteJidAlt);
        }
        // `alldl` alone / `alldl help` / no link: show how it works.
        const hasLink = autoAlldl.extractSupportedLink(q) || /https?:\/\/\S+/i.test(String(q || ''));
        if (!hasLink) {
            const altChatId = remoteJidAlt || mek?.key?.remoteJidAlt;
            const autoOn = autoAlldl.isAutoAlldlEnabled(config, from, altChatId);
            return await reply(autoAlldl.alldlUsage(prefix || '', autoOn));
        }
        await sendAllInOne(conn, m, mek, from, reply, q);
    } catch (e) {
        console.error(e);
        await reply(`❌ ${e?.message || errorMg}`, "❌");
    }
});

// Auto mode: a supported social link sent WITHOUT a command downloads
// itself in chats where the owner enabled it. Silent on anything else:
// unsupported/private/failed links get no message, only a ❌ reaction.
const autoAlldlDedupe = autoAlldl.createAutoAlldlDedupe();
cmd({
    on: "body",
    dontAddCommandList: true,
    filename: __filename
}, async (conn, mek, m, { from, body, isCmd, isOwners, isGroup, isSudoGroup, isBanUser, remoteJidAlt, reply }) => {
    try {
        // Owner-sent links are fromMe/isMe (bot number) and MUST trigger;
        // only the bot's own output (media/footer text) is loop-guarded.
        if (isCmd || isBanUser) return;
        if (autoAlldl.isBotSentMessage(mek, body)) return;
        const altChatId = remoteJidAlt || mek?.key?.remoteJidAlt;
        if (!autoAlldl.isAutoAlldlEnabled(config, from, altChatId)) return;
        // Respect Work Mode like commands do.
        if (config?.WORK_TYPE === 'private' && !isOwners && !isSudoGroup) return;
        if (config?.WORK_TYPE === 'only_group' && !isGroup && !isOwners) return;
        if (config?.WORK_TYPE === 'inbox' && isGroup && !isOwners && !isSudoGroup) return;
        const url = autoAlldl.extractSupportedLink(body);
        if (!url) return;
        if (autoAlldlDedupe.checkAndMark(autoAlldl.normalizeChatId(from), url)) return;
        await sendAllInOne(conn, m, mek, from, async () => {}, url, { silent: true });
    } catch (e) {
        console.log('[auto-alldl]', e?.message || e);
        try { await m.react('❌'); } catch (_) {}
    }
});

// Legacy num-reply target from the old menu version: delegate to direct send.
cmd({
    pattern: "all_dl",
    react: "🧲",
    dontAddCommandList: true,
    filename: __filename
}, async (conn, m, mek, { from, q, reply }) => {
    try {
        await sendAllInOne(conn, m, mek, from, reply, String(q || '').split('🚀')[0]);
    } catch (e) {
        console.error(e);
        await reply(`❌ ${e?.message || errorMg}`, "❌");
    }
});

//============================ SONG ============================
cmd({
    pattern: "cartoon",
    alias: ["gini", "carton", "ginisisilacartoon"],
    react: "⚡",
    desc: "Download Cartoon",
    category: "download",
    use: "ginisisila < Cartoon name >",
    filename: __filename
}, async (conn, m, mek, { from, q, reply, prefix }) => {
    try {
        
        if (!q) {
            return await reply(giniMg, "❓");
        }

        const response = await fetchJson(`${apilink}api/other/ginisisila/search?q=${q}&apikey=${apikey}`);
        const data = response?.data?.data
        if(data?.length === 0) return await reply(notFoundMg, "📛");
        const numrep = [];
      
       let info = `\`⚡ ${getBotName() || "PRINCE-MDX"} 𝖦𝖨𝖭𝖨𝖲𝖨𝖲𝖨𝖫𝖠\`\n`
       
        
    } catch (e) {
        console.log(e);
        await reply(errorMg, "❌");
    }
});

cmd({
    pattern: "gini_det",    
    react: "⬇️",
    dontAddCommandList: true,
    filename: __filename
}, async (conn, m, mek, { from, q, reply }) => {
    try {
        if (!q) return await reply(notFoundMg);

        const dailymotion = new Dailymotion();

        const response = await fetchJson(`${apilink}api/other/ginisisila/download?url=${q}&apikey=${apikey}`);
        const data = response?.data;
        if (!data || !data.downloadUrl) return await reply(notFoundMg, "📛");

        let videoUrl = data.downloadUrl;
        const isDailymotion = await checkDailymotionLink(videoUrl);
        const isGDrive = await checkGDriveLink(videoUrl);

        if ((isDailymotion?.valid === false) && (isGDrive?.valid === false)) {
             await reply("❌ *Invalid video link.*");
             await m.react('❌');
             return
        }

        await m.react('⬆️');
        if(isDailymotion?.valid){
                videoUrl = await dailymotion.download(videoUrl);
        } else if(isGDrive?.valid){
                let res = await fg.GDriveDl(videoUrl);
                videoUrl = res.downloadUrl
        }

        const dom = await conn.sendMessage(from, { document: { url: videoUrl },
            mimetype: "video/mp4",
            fileName: data.title + '.mp4',
            caption: `${data.title}\n\n${config.FOOTER}`
        }, { quoted: mek });

        await conn.sendMessage(from, { react: { text: '✅', key: dom.key } });

    } catch (e) {
        console.error(e);
        await reply(errorMg, "❌");
    }
});

//============================ TWITTER ============================
cmd({
    pattern: "twitter",
    alias: ["twdl", "tw"],
    react: "🐋",
    desc: "Download Twitter videos and audio",
    category: "download",
    use: "twitter < Twitter URL >",
    filename: __filename
}, async (conn, m, mek, { from, q, reply, prefix }) => {
    try {
        
        if (!q || !isUrl(q)) {
            return await reply(twMg, "❓");
        }

        const response = await twitter(q);
        if(!response?.video_hd && !response?.video_sd) return await reply(twFailMg, "❌");
        const { video_sd, video_hd, thumb, audio, desc } = response;
        
       let info = `\`${getBotName() || "PRINCE-MDX"} 𝖳𝖶𝖨𝖳𝖳𝖤𝖱\`\n\n` +
           `┏━━━━━━━━━━━━━━━━━━━┓\n` +
           `┣  *Desc:* ${desc}\n` +
           `┗━━━━━━━━━━━━━━━━━━━┛\n` 
           
        

    } catch (e) {
        console.log(e);
        await reply(errorMg, "❌");
    }
});

cmd({
    pattern: "tw_dl",    
    react: "⬇️",
    dontAddCommandList: true,
    filename: __filename
}, async (conn, m, mek, { from, q, reply }) => {
    try {
        
        if (!q || !q.includes("https")) {
            return await reply(notFoundMg, "📛");
        }

        const url = q.split(" ")[0];
        const quality = q.split(" ")[1];
        const type = q.split(" ")[2].split("=")[0].toLowerCase() || 'video';
        const title = q.split("=")[1] || '';

        if(quality === "MUSIC"){
                
                if(type === "audio"){
        await conn.sendMessage(from, { audio: { url }, mimetype: "audio/mpeg" }, { quoted: mek });
        await m.react("✅");
                        
                } else if(type === "doc"){
        await conn.sendMessage(from, { document: { url }, fileName: `${title}.mp3`, mimetype: "audio/mpeg", caption: `${title}\n\n> ${config.FOOTER}` }, { quoted: mek });
        await m.react("✅");
                        
                } else if(type === "voice"){
        await conn.sendMessage(from, { audio: { url }, mimetype: "audio/ogg; codecs=opus", ptt: true }, { quoted: mek });
        await m.react("✅");
                        
            }  
        } else if(type === "video"){
        const msg = await conn.sendMessage(from, { text: `📥 Downloading ${quality} Video...` }, { quoted: mek });
        await conn.sendMessage(from, { video: { url }, fileName: `${title}.mp4`, caption: `🎥 *Here is your FB Video!*\n\n> ${config.FOOTER}` }, { quoted: mek });
        await m.react("✅");
        await conn.sendMessage(from, { text: mediaMg , edit : msg.key })
            
        } else if(type === "doc"){
        const msg = await conn.sendMessage(from, { text: `📥 Downloading ${quality} Video...` }, { quoted: mek });
        await conn.sendMessage(from, { document: { url }, fileName: `${title}.mp4`, mimetype: "video/mp4", caption: `🎥 *Here is your FB Video!*\n\n> ${config.FOOTER}` }, { quoted: mek });
        await m.react("✅");
        await conn.sendMessage(from, { text: mediaMg , edit : msg.key })
            
        }
        
    } catch (e) {
        console.log(e);
        await reply(errorMg, "❌");
    }
});

//============================ OTHER ============================
cmd({
    pattern: "mediafire",
    alias: ["mfire", "mf", "mfdl"],
    react: "🐋",
    desc: "Download Meidafile Files",
    category: "download",
    use: "mediafire < Mediafire url >",
    filename: __filename
}, async (conn, m, mek, { from, q, reply }) => {
    try {

        if (!q || !q.includes("www.mediafire.com")) {
            return await reply(mfireMg, "❓");
        }

        const response = await mediaFire(q);
        
        if (!response?.url) {
            return await reply(notFoundMg);
        }

        const mime = (await axios.get(response.url)).headers['content-type'] || "application/zip"
        await conn.sendMessage(from, { document: { url: response.url },
            mimetype: mime,
            fileName: response.filename,
            caption: `\`💾 FileName\`: ${response.title || "N/A"}\n\`💽 Size:\` ${response.size || "N/A"}\n\`📅 UploadDate:\` ${response.date || "N/A"}\n\n> ${config.FOOTER}`
        }, { quoted: mek });

        await m.react("✔");

    } catch (error) {
        console.error(error);
        await reply(errorMg, "❌");
    }
});

cmd({
    pattern: "ss",
    alias: ["screenshot", "ssdl", "screen"],
    react: "📸",
    desc: "Download website screen",
    category: "download",
    use: "ss < url >",
    filename: __filename
}, async (conn, m, mek, { from, q, reply }) => {
    try {

        if (!q || !q.includes("http")) {
            return await reply(validUrlMg, "❓");
        }

        const url = `https://image.thum.io/get/fullpage/${q}`

        await conn.sendMessage(from, { image: { url: url }, caption: config.FOOTER, }, { quoted: mek });

        await m.react("✔");

    } catch (error) {
        console.log(error);
        await reply(errorMg, "❌");
    }
});

cmd({
    pattern: "instagram",
    alias: ["igdl", "ig", "insta"],
    react: "🎀",
    desc: "Download Instagram video",
    category: "download",
    use: "instagram <Instagram URL>",
    filename: __filename
}, async (conn, m, mek, { from, q, reply }) => {
    try {
        if (!q || !q.startsWith("http") || !q.includes("instagram.com")) {
            return await reply("❌ Please provide a valid Instagram video URL.");
        }

        const apiUrl = `https://api.princetechn.com/downloader/instadl?apikey=${encodeURIComponent(PRINCE_API_KEY)}&url=${encodeURIComponent(q)}`;
        const response = await fetch(apiUrl, { method: "GET" });
        const data = await response.json();

        const result = data?.result;
        const videoUrl = typeof result === "string"
            ? result
            : result?.download_url || result?.video_url || result?.video || result?.url;
        if (!videoUrl) {
            return await reply("❌ No video found for this Instagram link.");
        }

        await conn.sendMessage(from, { video: { url: videoUrl },
                mimetype: "video/mp4",
                caption: `🎥 Here is your Instagram Video!\n\n> ${config.FOOTER || ""}`
            },
            { quoted: mek }
        );

        await m.react("✔");

    } catch (error) {
        console.log("Instagram download error:", error);
        await reply("❌ Failed to download Instagram video. Please try again later.");
    }
});

cmd({
    pattern: "megadl",
    alias: ["mega", "megadownload"],
    desc: "Download files from mega.nz",
    category: "download",
    react: "🍟",
    use: "megadl <mega.nz link>",
    filename: __filename
}, async (conn, mek, m, { q, reply,from }) => {
    try {
            
        if (!q || !q.includes("mega.nz")) return await reply(megaMg);
        await conn.sendMessage(from, { react: { text: "📥", key: mek.key } });

        const file = File.fromURL(q, { maxWorkers: 16 }); // 8 parallel chunks
        const fileName = (await file.loadAttributes()).name;
        const mimeType = mime.lookup(fileName) || 'application/octet-stream';

        // Stream Mega -> Baileys; never hold the whole file in memory.
        const stream = file.download();
        await sendStreamed(conn, from, { document: { stream },
            fileName,
            caption: config.FOOTER,
            mimetype: mimeType
        }, mek);

        await conn.sendMessage(from, { react: { text: "✅", key: mek.key } });

    } catch (e) {
        console.error(e);
        await reply(errorMgMega);
    }
});

cmd({
    pattern: 'img',
    alias: ["img", "imgDl"],
    react: '🖼️',
    desc: 'Search and send images based on a keyword',
    category: 'download',
    use: "img <name>",
    filename: __filename
},
async (conn, mek, m, { from, args, reply, q }) => {
    try {
        
        if (!q) {
            return await reply(imgUsage);
        }

        const response = await gis(q);
        if(response.length < 1){
            return await reply(imgNotFound)
        }

        let sentCount = 0;
        for (const image of response.slice(0, 8)) {
            try {
                // Download image with proper headers to avoid 403 errors
                const { stream } = await openMediaStream(image.url, {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                    'Accept': 'image/webp,image/apng,image/*,*/*;q=0.8',
                    'Referer': 'https://www.google.com/'
                }, 10000);

                await sendStreamed(conn, from, { image: { stream },
                    caption: `🔍 *Search:* ${q}\n\n${config.FOOTER}`
                }, mek);
                
                sentCount++;
                if (sentCount >= 5) break; // Send max 5 images
            } catch (imgErr) {
                // Skip this image and try the next one
                continue;
            }
        }
        
        if (sentCount === 0) {
            return await reply(imgNotFound);
        }

    } catch (error) {
        console.error('Error fetching images:', error);
        await reply(imgFetchError);
    }
});

cmd({
    pattern: 'pixabay',
    alias: ["pixaimg", "pixadl"],
    react: '🖼️',
    desc: 'Search and send images based on a keyword',
    category: 'download',
    use: "pixabay < query >",
    filename: __filename
},
async (conn, mek, m, { from, args, reply, q }) => {
    try {
        if (args.length === 0) {
            return reply(imgUsage);
        }

        const keyword = q // args.join(' ');

        const response = await axios.get(PIXABAY_API_URL, {
            params: {
                key: PIXABAY_API_KEY,
                q: keyword,
                image_type: 'photo',
                per_page: 10 
            }
        });

        let images = response.data.hits;

        if (images.length === 0) {
            return reply(imgNotFound);
        }

        images = images.sort(() => Math.random() - 0.5);
        const selectedImages = images.slice(0, 6);

        for (const image of selectedImages) {
            const imageUrl = image.webformatURL;
        
            await conn.sendMessage(from, { image: { url: imageUrl },
                caption: `🔍 *Search:* ${keyword}\n\n> ${config.FOOTER}`
            });
        }

        reply(`✅ Sent ${selectedImages.length} images related to "${keyword}".`);

    } catch (error) {
        console.error('Error fetching images:', error);
        reply(imgFetchError);
    }
});

cmd({
    pattern: "wallpaper",
    alias: ["wall", "hdwall"],
    react: "🖼️",
    desc: "Download 3 HD wallpapers from Unsplash",
    category: "download",
    use: ".wallpaper <mobile/desktop> <search term>",
    filename: __filename
}, 
async (conn, mek, m, { from, args, reply }) => {
    try {
        if (args.length < 2) {
            return reply(wallUsage);
        }

        let type = args[0].toLowerCase();
        let keyword = args.slice(1).join(" ");
        let orientation = "landscape";

        if (type === "mobile") {
            orientation = "portrait";
        } else if (type === "desktop") {
            orientation = "landscape";
        } else {
            return reply(wallInvalidType);
        }

        const response = await axios.get(UNSPLASH_API_URL, {
            params: {
                query: keyword,
                client_id: UNSPLASH_ACCESS_KEY,
                orientation: orientation,
                count: 3
            }
        });

        if (!response.data.length) {
            return reply(wallNotFound);
        }

        for (let img of response.data) {
            await conn.sendMessage(from, { image: { url: img.urls.full },
                caption: `> ${config.FOOTER}`
            });
        }

        await m.react("✅");

    } catch (error) {
        console.error("❌ Error fetching wallpapers:", error);
        return reply(wallFetchError);
    }
});

cmd({
    pattern: "gdrive",
    alias: ["googledrive", "gd"],
    react: '📑',
    desc: "Download Google Drive files.",
    category: "download",
    use: 'gdrive < Googledrive link >',
    filename: __filename
},
async (conn, mek, m, { from, args, q, reply }) => {
    try {
        if (!q) return await reply(gdMsg);

        let res = await fg.GDriveDl(q);
        
        if (!res || !res.downloadUrl) {
            return await reply(notFoundMg);
        }

        await reply(`*📃 File Name:* ${res.fileName}
*💈 File Size:* ${res.fileSize}
*🕹️ File Type:* ${res.mimetype}`);        

        await conn.sendMessage(from, { document: { url: res.downloadUrl }, 
            fileName: res.fileName, 
            mimetype: res.mimetype 
        }, { quoted: mek });

        await m.react("✔");

    } catch (e) {
        console.error(e);
         await reply(errorMg, "❌");
    }
});

cmd({
    pattern: "pagesource",
    react: "🔒",
    alias: ["ps", "source"],
    desc: "Get webpage HTML or metadata as JSON/text",
    category: "download",
    use: ".pagesource <url> [--info | --json | --json --tmsg]",
    filename: __filename,
}, async (conn, mek, m, { args, reply }) => {
    if (!args[0]) return reply(pageUrlError);

    let url = args[0];
    const showInfo = args.includes("--info");
    const saveJson = args.includes("--json");
    const asTextMessage = args.includes("--tmsg");

    if (!url.startsWith("http")) url = "https://" + url;

    try {
        const res = await axios.get(url, { responseType: 'arraybuffer' }); // Get response as arraybuffer
        const html = iconv.decode(res.data, 'utf-8'); // Decode with UTF-8 encoding
        const $ = cheerio.load(html);

        const siteName = new URL(url).hostname.replace("www.", "").split(".")[0];
        const title = $("title").text().trim() || "No title";
        const description = $('meta[name="description"]').attr("content") || "No description";

        const metas = [];
        $("meta").each((i, el) => {
            const name = $(el).attr("name") || $(el).attr("property");
            const content = $(el).attr("content");
            if (name && content) metas.push({ name, content });
        });

        const links = [];
        $("link").each((i, el) => {
            const rel = $(el).attr("rel");
            const href = $(el).attr("href");
            if (rel && href) links.push({ rel, href });
        });

        const scripts = [];
        $("script").each((i, el) => {
            const src = $(el).attr("src");
            if (src) scripts.push(src);
        });

        const images = [];
        $("img").each((i, el) => {
            const src = $(el).attr("src");
            if (src) images.push(src);
        });

        const canonical = $('link[rel="canonical"]').attr("href") || "";

        const jsonData = {
            url,
            title,
            description,
            canonical,
            fetched_at: new Date().toISOString(),
            meta: metas,
            links,
            scripts,
            images
        };

        if (saveJson && asTextMessage) {
            let message = `🌐 *Title:* ${title}\n📝 *Description:* ${description}\n🔗 *URL:* ${url}\n📅 *Fetched:* ${jsonData.fetched_at}\n\n📄 *Meta Tags (${metas.length}):\n` ;
            message += metas.map(m => `• ${m.name}: ${m.content}`).join("\n");
            message += `\n\n🔗 *Links:* ${links.length}\n📜 *Scripts:* ${scripts.length}\n🖼 *Images:* ${images.length}`;
            return await reply(message);
        }

        if (saveJson) {
            const fileName = `${siteName}_pagesource.json`;
            const filePath = path.join(__dirname, fileName);
            fs.writeFileSync(filePath, JSON.stringify(jsonData, null, 2));

            await conn.sendMessage(m.chat, { document: fs.readFileSync(filePath),
                mimetype: 'application/json',
                fileName: fileName,
            }, { quoted: m });

            fs.unlinkSync(filePath);
            return;
        }

        const txtFileName = `${siteName}_pagesource.txt`;
        const txtPath = path.join(__dirname, txtFileName);
        fs.writeFileSync(txtPath, html);

        await conn.sendMessage(m.chat, { document: fs.readFileSync(txtPath),
            mimetype: 'text/plain',
            fileName: txtFileName,
        }, { quoted: m });

        if (showInfo) {
            let info = `🌐 *Title:* ${title}\n📝 *Description:* ${description}\n\n📄 *Meta Tags:*\n` ;
            info += metas.slice(0, 15).map(tag => `• ${tag.name}: ${tag.content}`).join("\n");
            await reply(info);
        }

        fs.unlinkSync(txtPath);

    } catch (err) {
        console.error(fetchPageError, err);
        return reply(fetchPageSourceError);
    }
});

cmd({
  pattern: "downurl",
  alias: ["download", "dl", "direct"],
  desc: "Download file from direct download URL",
  category: "download",
  react: "⬆️",
  use: ".downurl <direct_url>",
  filename: __filename,
},
async (conn, mek, m, { q, reply, from, prefix }) => {
  try {
    if (!q || !q.startsWith("http")) {
      return reply(`❌ Please provide a valid direct download link!\n\nExample: ${prefix}downurl https://example.com/file.mp4`);
    }

    // Support multiple URLs separated by ","
    let urls = q.includes(",") ? q.split(",").map(u => u.trim()).filter(Boolean) : [q];

    for (let url of urls) {
      const smsg = await conn.sendMessage(from, { text: "📥 *Downloading File...*" }, { quoted: mek });

      let filename = "file";
      let contentType = "application/octet-stream";

      try {
        const headRes = await axios.head(url);
        const disposition = headRes.headers["content-disposition"];

        if (disposition && /filename="?(.+?)"?($|;)/i.test(disposition)) {
          filename = decodeURIComponent(disposition.match(/filename="?(.+?)"?($|;)/i)[1]);
        } else {
          filename = decodeURIComponent(new URL(url).pathname.split("/").pop() || "file");
        }

        filename = filename.replace(/[<>:"/\\|?*\x00-\x1F]/g, "_");

        if (filename.endsWith(".mkv")) contentType = "video/mkv";
        else if (filename.endsWith(".mp4")) contentType = "video/mp4";
        else if (headRes.headers["content-type"]) contentType = headRes.headers["content-type"];
      } catch {
        // fallback only using url
        filename = decodeURIComponent(new URL(url).pathname.split("/").pop() || "file");
      }

      await conn.sendMessage(from, { text: `⬆️ *Uploading file...*\n\n> ${filename}`, edit: smsg.key });

      try {
        // Direct streaming
        await conn.sendMessage(from, { document: { url },
          fileName: filename,
          mimetype: contentType,
          caption: `${filename}\n\n${config.CAPTION || config.FOOTER}`
        }, { quoted: mek });
      } catch (e) {
        // Stream fallback (host rejected WhatsApp fetching the URL itself)
        const { stream } = await openMediaStream(url);
        await sendStreamed(conn, from, { document: { stream },
          fileName: filename,
          mimetype: contentType,
          caption: `${filename}\n\n${config.CAPTION || config.FOOTER}`
        }, mek);
      }

      await conn.sendMessage(from, { delete: smsg.key });
    }

  } catch (err) {
    console.error(err);
    await reply(errorMg);
  }
});

  
  cmd({
      pattern: "sexyvid",
      desc: "Send a random romantic HD video from Pexels",
      category: "download",
      react: "💖",
      use: ".romancevid",
      filename: __filename
    }, async (conn, mek, m, { reply }) => {
      try {
          const searchTerms = [
              "sexy romantic",
              "sexy romance",
              "sexy intimate love",
              "sexy hot sensual",
              "sexuality",
              "sexy kiss",
              "sexy couple"
            ];
        const query = searchTerms[Math.floor(Math.random() * searchTerms.length)];
    
        const response = await axios.get("https://api.pexels.com/videos/search", {
          headers: {
            Authorization: PEXELS_API_KEY
          },
          params: {
            query,
            per_page: 5
          }
        });
    
        const videos = response.data.videos.filter(video => video.video_files.some(file => file.quality === "hd"));
        if (videos.length === 0) return await reply("😢 No HD romantic videos found.");
    
        const randomVideo = videos[Math.floor(Math.random() * videos.length)];
        const hdFile = randomVideo.video_files.find(file => file.quality === "hd");
        if (!hdFile) return await reply("⚠️ HD video file not found.");
    
        const sent = await conn.sendMessage(m.chat, { video: { url: hdFile.link },
          caption: `💖 *Romantic Video*
    \n\n${config.FOOTER}`
        }, { quoted: mek });
    
        await conn.sendMessage(m.chat, { react: { text: "💖", key: sent.key } });
      } catch (error) {
        console.error("Romance Plugin Error:", error);
        await reply(fetchRomanticVideoError);
      }
    });

    
    cmd({
      pattern: "sexyimg",
      desc: "Send 3 random romantic images from Pexels (mobile size)",
      category: "download",
      react: "💖",
      use: ".romanceimg",
      filename: __filename
    }, async (conn, mek, m, { reply }) => {
      try {
        const searchTerms = [
          "sexy",
          "sexy body",
          "sexuality",
          "sexuality",
          "romantic",
          "sexuality kiss",
          "sexy body"
        ];
        const query = searchTerms[Math.floor(Math.random() * searchTerms.length)];
    
        const response = await axios.get("https://api.pexels.com/v1/search", {
          headers: {
            Authorization: PEXELS_API_KEY
          },
          params: {
            query,
            per_page: 10,
            orientation: "portrait"
          }
        });
    
        const images = response.data.photos;
        if (images.length === 0) return await reply(fetchRomanticImagesError);
    
        const randomImages = images.sort(() => 0.5 - Math.random()).slice(0, 3);
    
        for (const [index, image] of randomImages.entries()) {
          const imageUrl = image.src.original;
    
          const sent = await conn.sendMessage(m.chat, { image: { url: imageUrl },
            caption: `💖 *Romantic Image ${index + 1}/3*\n\n${config.FOOTER}`
          }, { quoted: mek });
    
          await conn.sendMessage(m.chat, { react: { text: "💖", key: sent.key } });
        }
      } catch (error) {
        console.error("Romance Image Plugin Error:", error);
        await reply("❌ Failed to fetch romantic images.");
      }
    });
    

//============================ PAST PAPER ============================

cmd({
    pattern: "pastpaper",
    alias: ["paper", "pp", "pastp"],
    react: "📃",
    desc: "Download Pastpaper",
    category: "download",
    use: "pastpaper",
    filename: __filename
}, async (conn, m, mek, { from, q, reply, prefix }) => {
    try {

        let info = `\`📃 ${getBotName() || "PRINCE-MDX"} 𝖯𝖠𝖲𝖳 𝖯𝖠𝖯𝖤𝖱📃\`\n\n`
            

    } catch (error) {
        console.error(error);
        await reply(errorMg, "❌");
    }
});

cmd({
    pattern: "pp_dl",
    react: "📃",
        dontAddCommandList: true,
    filename: __filename
}, async (conn, m, mek, { from, q, reply, prefix }) => {
    try {

                if(!q) return
                
                const pp_urls = [
                        "https://paperhub.lk/olevel/",
                        "https://paperhub.lk/al-papers/streams/",
                        "https://paperhub.lk/grade-10-north-western-province/",
                        "https://paperhub.lk/grade-11-north-western-province/"
                ]

                var url = q;
                
                if(q === "O/L") { url = pp_urls[0] }
                else if(q === "A/L") { url = pp_urls[1] }
                else if(q === "G10") { url = pp_urls[2] }
                else if(q === "G11") { url = pp_urls[3] } 

                const data = await fetchJson(`${API_SITE}/api/search/pastpaper?url=${url}`);

                if(data.data.length > 0){

        let info = `\`📃 ${getBotName() || "PRINCE-MDX"} 𝖯𝖠𝖲𝖳 𝖯𝖠𝖯𝖤𝖱📃\`\n\n`;
                let info2 = "";
                let numrep = [];

        for (let item = 0; item < data.data.length; item++) {
                            info2 += `${formatNumber(item + 1)} || ${data.data[item].title}\n`
                numrep.push(`${prefix}pp_dl ${data.data[item].url}`);
                }            

                
            info += `\n${numreplyMg}\n` +
            info2 +
            `\n> ${config.FOOTER}`;
    
        const sentMsg = await conn.sendMessage(from, { image: { url: config.LOGO }, text: info}, { quoted: mek });
        
        const messageKey = sentMsg.key;
        await conn.sendMessage(from, { react: { text: '📃', key: messageKey } });
        const jsonmsg = {
                          key : messageKey,
                          numrep,
                          method : 'nondecimal'
                          }
                        await storenumrepdata(jsonmsg)
                }
                
    } catch (error) {
        console.error(error);
        await reply(errorMg, "❌");
    }
});

cmd({
    pattern: "pp_dl2",
    react: "⬇",
        dontAddCommandList: true,
    filename: __filename
}, async (conn, m, mek, { from, q, reply }) => {
    try {

        if (!q) {
            return await reply(notFoundMg, "📛");
        }

                var url = q.split("🎈")[0];
                var title = q.split("🎈")[1];
                var downUrl = null
                var filename = title

                if(url.includes("drive.google.com")) {
                        let res = await fg.GDriveDl(url);
                        downUrl = res.downloadUrl
                        filename = res.fileName
                        
                } else if(url.startsWith("https://paperhub.lk/wp-content/")){
                const headRes = await axios.head(url);
        const disposition = headRes.headers["content-disposition"];

        if (disposition && /filename="?(.+?)"?($|;)/i.test(disposition)) {
          filename = decodeURIComponent(disposition.match(/filename="?(.+?)"?($|;)/i)[1]);
        } else {
          filename = decodeURIComponent(new URL(url).pathname.split("/").pop() || "file");
        }
                        downUrl = url
                        
                } else return await reply(notFoundMg, "📛");
                
        const mime = "application/pgf";
        await conn.sendMessage(from, { document: { url: downUrl },
            mimetype: mime,
            fileName: `${filename}.pdf`,
            caption: `${filename}\n\n> ${config.FOOTER}`
        }, { quoted: mek });

        await m.react("✔");

    } catch (error) {
        console.error(error);
        await reply(errorMg, "❌");
    }
});
