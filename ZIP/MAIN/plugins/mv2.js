const axios = require("axios");
const https = require("https");
const config = require("../config");

const { cmd } = require("../command");
const { resizeThumbnail } = require("../lib/functions");
const { inputMovie, resetMovie } = require("../lib/movie_db");
const { storenumrepdata } = require("../lib/numreply-db");
const dbData = require("../lib/config");

const movieDebugLog = (...args) => {
    if (String(process.env.WA_LOG_LEVEL || "").toLowerCase() === "debug") console.log(...args);
};

// Pakidev credentials live in lib/pakidev.js (shared with .channelreact).
const { PAKIDEV_API, PAKIDEV_API_KEY } = require("../lib/pakidev");

// CInverse API key supplied by the bot owner; keep diagnostics disabled by default.
const CINVERSE_API = process.env.CINVERSE_API_BASE || "https://stream.cinverse.com.ng/api/v1";
const CINVERSE_API_KEY = "cv-prince";

// CDN images may use mismatched TLS certs — bypass verification.
const tlsAgent = new https.Agent({ rejectUnauthorized: false });

async function safeImageBuffer(url) {
    try {
        const res = await axios.get(url, { httpsAgent: tlsAgent, responseType: "arraybuffer", timeout: 15000 });
        return Buffer.from(res.data);
    } catch (_) {
        return null;
    }
}

// Serialize complete movie transfers so concurrent users do not multiply memory/network pressure.
let _dlLock = Promise.resolve();
function withDownloadLock(fn) {
    const previous = _dlLock;
    let release;
    _dlLock = new Promise(resolve => { release = resolve; });
    return previous.then(async () => {
        try {
            return await fn();
        } finally {
            release();
        }
    });
}

async function fetchMovieMediaStream(url, { retries = 3, refreshFn = null, headers = {} } = {}) {
    let currentUrl = url;
    let lastError = null;

    for (let attempt = 0; attempt < retries; attempt += 1) {
        try {
            movieDebugLog(`[movie dl] attempt ${attempt + 1}/${retries}: ${currentUrl.slice(0, 110)}...`);
            const res = await axios.get(currentUrl, {
                httpsAgent: tlsAgent,
                responseType: "stream",
                timeout: 120000,
                maxContentLength: Infinity,
                maxBodyLength: Infinity,
                headers: {
                    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                    Accept: "video/mp4,video/*,application/octet-stream,*/*",
                    "Accept-Language": "en-US,en;q=0.9",
                    Referer: "https://moviebox01.com/",
                    Origin: "https://moviebox01.com",
                    ...headers,
                },
            });
            if (!res.data || res.headers?.["content-length"] === "0") {
                res.data?.destroy?.();
                throw new Error("MovieBox returned an empty media file");
            }
            return res.data;
        } catch (error) {
            lastError = error;
            const status = error.response?.status;
            error.response?.data?.destroy?.();
            movieDebugLog(`[movie dl] attempt ${attempt + 1} failed: status=${status} url=${currentUrl.slice(0, 110)}`);

            if (![426, 429, 403, 410].includes(status) || attempt >= retries - 1) throw error;

            const retryAfter = parseInt(error.response?.headers?.["retry-after"] || "0", 10);
            const waitMs = retryAfter
                ? retryAfter * 1000
                : status === 426
                    ? (attempt + 1) * 1000
                    : (attempt + 1) * 5000 + Math.floor(Math.random() * 2000);
            movieDebugLog(`[movie dl] ${status} hit, waiting ${waitMs}ms before retry ${attempt + 2}/${retries}`);
            await new Promise(resolve => setTimeout(resolve, waitMs));

            if (refreshFn) {
                try {
                    const freshUrl = await refreshFn();
                    if (freshUrl && freshUrl !== currentUrl) {
                        currentUrl = freshUrl;
                        movieDebugLog(`[movie dl] refreshed signed URL after ${status}`);
                    }
                } catch (refreshError) {
                    movieDebugLog(`[movie dl] URL refresh failed: ${refreshError.message}`);
                }
            }
        }
    }

    throw lastError || new Error("Download failed after all retries");
}

async function pakidevGet(path, params = {}) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            const res = await axios.get(`${PAKIDEV_API}${path}`, {
                params,
                headers: { "x-api-key": PAKIDEV_API_KEY },
                timeout: 30000,
            });
            if (!res.data?.ok) throw new Error(res.data?.error?.message || "Pakidev API request failed");
            return res.data.data;
        } catch (error) {
            if (error.response?.status !== 426 || attempt === 2) throw error;
            const waitMs = (attempt + 1) * 1000;
            movieDebugLog(`[Pakidev] HTTP 426 for ${path}; retrying in ${waitMs}ms (${attempt + 2}/3)`);
            await new Promise(resolve => setTimeout(resolve, waitMs));
        }
    }
}

async function cinverseGet(path, params = {}) {
    if (!CINVERSE_API_KEY) throw new Error("CInverse is not configured. Set CINVERSE_API_KEY in the deployment environment.");
    // CInverse is flaky: detail often returns HTTP 502 after ~22s and
    // sources can take ~45s, so retry transient failures with a long
    // timeout instead of failing the whole command on the first hit.
    let lastError;
    for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
            const res = await axios.get(`${CINVERSE_API}${path}`, {
                params,
                headers: { "X-Api-Key": CINVERSE_API_KEY },
                timeout: 90000,
            });
            if (!res.data?.success) throw new Error(res.data?.message || res.data?.error || "CInverse API request failed");
            return res.data.data;
        } catch (error) {
            lastError = error;
            const status = error.response?.status;
            const transient = !status || [502, 503, 504, 429].includes(status)
                || error.code === "ECONNABORTED" || error.code === "ETIMEDOUT";
            movieDebugLog(`[CInverse] ${path} attempt ${attempt + 1}/4 failed: status=${status} ${error.message}`);
            if (!transient || attempt === 3) throw error;
            await new Promise(resolve => setTimeout(resolve, 2000));
        }
    }
    throw lastError;
}

async function cinverseSources(id, season, episode) {
    return cinverseGet(`/sources/${encodeURIComponent(id)}/${season}/${episode}`);
}

function cinverseDownloadUrl(id, season, episode, quality) {
    const resolution = parseInt(String(quality).replace(/\D/g, ""), 10);
    if (!Number.isFinite(resolution) || resolution <= 0) throw new Error("Invalid CInverse resolution selected");
    return `${CINVERSE_API}/download/${encodeURIComponent(id)}/${season}/${episode}?resolution=${resolution}`;
}

async function freshCinverseDownloadUrl(id, season, episode, quality) {
    // The download URL is deterministic; re-checking sources here only
    // added a slow, flaky request that could fail a valid download.
    return cinverseDownloadUrl(id, season, episode, quality);
}

function formatNumber(n) { return String(n).padStart(2, "0"); }

function formatDuration(seconds) {
    if (!seconds) return "N/A";
    const value = Number(seconds);
    if (!Number.isFinite(value) || value <= 0) return "N/A";
    const h = Math.floor(value / 3600);
    const m = Math.floor((value % 3600) / 60);
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function formatBytes(bytes) {
    const b = parseInt(bytes) || 0;
    if (!b) return "N/A";
    if (b >= 1073741824) return `${(b / 1073741824).toFixed(2)} GB`;
    if (b >= 1048576) return `${(b / 1048576).toFixed(0)} MB`;
    return `${(b / 1024).toFixed(0)} KB`;
}

function guardCheck(botConfig, movieConfig, isDev, isMe, isOwners) {
    if (!movieConfig?.FREE_MOVIE_CMD && !isDev) return "*The command is a command given to premium users by the owners here. ‼️*";
    if (botConfig.MOVIE_DL === "only_me" && !isMe && !isDev) return "*This feature is set to work only with the Bot number. ‼️*";
    if (botConfig.MOVIE_DL === "only_owners" && !isOwners) return "*This feature is set to work only with the owner. ‼️*";
    if (botConfig.MOVIE_DL === "disable" && !isDev) return "*This feature is disabled. ‼️*";
    return null;
}

function coverUrl(item) { return typeof item?.cover === "string" ? item.cover : item?.cover?.url || config.LOGO; }

function normalizeDownloadOptions(data) {
    const raw = [];
    if (data?.best) raw.push(data.best);
    if (Array.isArray(data?.options)) raw.push(...data.options);
    if (Array.isArray(data?.streams)) raw.push(...data.streams);
    const seen = new Set();
    return raw.map((item) => ({
        url: item.url || item.download_url || item.resourceLink,
        resolution: item.resolution || item.quality || item.resolutions?.[0],
        size: item.size ?? item.size_bytes,
        sizeLabel: item.size_human || formatBytes(item.size_bytes || item.size),
        duration: item.duration,
        filename: item.filename,
    })).filter((item) => {
        if (!item.url || seen.has(item.url)) return false;
        seen.add(item.url);
        return true;
    }).sort((a, b) => (parseInt(a.resolution) || 0) - (parseInt(b.resolution) || 0));
}

async function freshMovieStreamUrl(id, season, episode, quality) {
    const data = await pakidevGet("/moviebox/stream", { action: "stream", id, season, episode });
    const options = normalizeDownloadOptions(data);
    const wanted = parseInt(String(quality).replace(/\D/g, ""), 10);
    const selected = options.find((item) => parseInt(item.resolution, 10) === wanted) || options[0];
    if (!selected?.url) throw new Error("Pakidev returned no usable stream URL for this quality");
    return selected.url;
}

const oce = "`";
const pk = "`(";
const pk2 = ")`";
const botName = "PRINCE-𝖬𝖣X";

cmd({ pattern: "movie", alias: ["mv", "tv", "silentmovie"], react: "🎬", desc: "Search & download movies/series (English)", category: "download", use: ".movie <Movie or Series Name>", filename: __filename },
    async (conn, mek, m, { from, prefix, q, isDev, isMe, isOwners, reply }) => {
        try {
            const block = guardCheck(config, dbData, isDev, isMe, isOwners);
            if (block) return reply(block);
            if (!q) return reply(`*Please provide a movie or series name. ❓*\n\n💮 Example: ${prefix}movie Avengers`);
            const provider = CINVERSE_API_KEY ? "cinverse" : "pakidev";
            const result = provider === "cinverse"
                ? await cinverseGet("/search", { q })
                : await pakidevGet("/moviebox/search", { action: "search", q });
            const items = provider === "cinverse"
                ? (result?.items || [])
                : (result?.results || []).slice(0, 20);
            if (!items.length) return reply(`*No results found for "${q}". ❌*`);
            let movieList = "";
            const numrep = [];
            for (const item of items) {
                const isTV = Number(item.subjectType ?? item.type) === 2 || item.typeName === "series" || item.typeName === "tv";
                const year = item.year || (item.releaseDate || "").slice(0, 4);
                const packed = [item.subjectId || item.id, item.title, isTV ? 2 : 1, coverUrl(item), item.genre || "N/A", item.releaseDate || year || "N/A", item.imdbRatingValue ?? item.rating ?? "N/A", provider].join("🎈");
                movieList += `*${formatNumber(numrep.length + 1)} ||* ${isTV ? "📺 [Series]" : "🎬 [Movie]"} ${item.title}${year ? ` (${year})` : ""}\n`;
                numrep.push(`${prefix}movie_go ${packed}`);
            }
            const caption = `╭─────────────────╮\n│ 🔎 *${botName} MOVIE SEARCH* 🎬\n├─────────────────┤\n│ 📲 ${oce}Input:${oce} *${q}*\n│ 🍒 ${oce}Results:${oce} *${items.length}*\n╰─────────────────╯\n\n${movieList}`;
            const logoBuffer = await safeImageBuffer(config.LOGO);
            const searchMessage = logoBuffer
                ? { image: logoBuffer, caption: `${caption}\n${config.FOOTER}` }
                : { text: `${caption}\n${config.FOOTER}` };
            const mass = await conn.sendMessage(from, searchMessage, { quoted: mek });
            await storenumrepdata({ key: mass.key, numrep, method: "nondecimal" });
        } catch (e) {
            movieDebugLog("[MOVIE SEARCH ERROR]", {
                message: e?.message,
                code: e?.code,
                status: e?.response?.status,
                response: e?.response?.data,
                url: e?.config?.url,
                params: e?.config?.params,
                stack: e?.stack,
            });
            const apiMessage = e?.response?.data?.error?.message || e?.response?.data?.message;
            const responseText = apiMessage || (e?.response?.data ? JSON.stringify(e.response.data) : "");
            const statusText = e?.response?.status ? ` (HTTP ${e.response.status})` : "";
            const errorText = responseText || e?.message || "Unknown error";
            await reply(`*Movie search failed${statusText}:*\n_${errorText}_ ⛔️`);
        }
    });

cmd({ pattern: "movie_go", react: "🎬", dontAddCommandList: true, filename: __filename },
    async (conn, mek, m, { from, prefix, q, isDev, isMe, isOwners, reply }) => {
        try {
            const block = guardCheck(config, dbData, isDev, isMe, isOwners);
            if (block) return reply(block);
            if (!q) return reply("*Please provide movie data. ❓*");
            const parts = q.split("🎈");
            const id = parts[0] || "";
            const title = parts[1] || "N/A";
            const type = Number(parts[2]) || 1;
            const cover = parts[3] || config.LOGO;
            const genre = parts[4] || "N/A";
            const releaseDate = parts[5] || "N/A";
            const rating = parts[6] || "N/A";
            const provider = parts[7] === "cinverse" ? "cinverse" : "pakidev";
            const isCInverse = provider === "cinverse";
            const isTV = type === 2;
            const [coverBuf, detailEnvelope, seasonsData] = await Promise.all([
                safeImageBuffer(cover),
                // For movies the detail call is only cosmetic (info card)
                // and is the flakiest CInverse endpoint, so skip it and
                // go straight to sources. Series still need it for seasons.
                isCInverse
                    ? (isTV ? cinverseGet(`/detail/${encodeURIComponent(id)}`) : Promise.resolve(null))
                    : pakidevGet("/moviebox/detail", { action: "detail", id }),
                isCInverse ? Promise.resolve(null) : pakidevGet("/moviebox/seasons", { action: "seasons", id }),
            ]);
            const detail = isCInverse ? detailEnvelope?.subject : detailEnvelope;
            const coverMedia = coverBuf ? { image: coverBuf } : { image: { url: config.LOGO } };
            const seasons = isCInverse ? (detailEnvelope?.seasons || detailEnvelope?.subject?.seasons || detailEnvelope?.resource?.seasons || []) : (seasonsData?.seasons || detail?.seasons || []);
            const info = `╭──────────────────╮\n│ ${isTV ? "📺 Series" : "🎬 Movie"}\n╰──────────────────╯\n\n  ▫ 🎞️ Title    : *${detail?.title || title}*\n  ▫ 📅 Released : ${(detail?.releaseDate || releaseDate).slice(0, 10)}\n  ▫ 🎀 Genre    : ${detail?.genre || genre}\n  ▫ ⭐ Rating   : ${detail?.imdbRatingValue ?? detail?.rating ?? rating}\n` + (isTV ? `  ▫ 📺 Seasons  : ${seasons.length || "N/A"}\n` : "") + (detail?.description ? `\n📝 _${detail.description.slice(0, 200)}${detail.description.length > 200 ? "..." : ""}_\n` : "");
            if (isTV) {
                if (!seasons.length) return conn.sendMessage(from, { ...coverMedia, caption: `${info}\n❌ *No season data found.*\n\n${config.FOOTER}` }, { quoted: mek });
                let seasonList = "\n▃▃▃▃▃▃▃▃▃▃▃▃▃▃▃▃▃▃▃▃\n📺 *Select Season:*\n\n";
                const numrep = [];
                for (const season of seasons.sort((a, b) => (a.season ?? a.se ?? 0) - (b.season ?? b.se ?? 0))) {
                    const seasonNum = season.season ?? season.se ?? 0;
                    const count = season.episode_count || season.episodeCount || season.maxEp || season.episode_numbers?.length || 0;
                    seasonList += `*${formatNumber(numrep.length + 1)} ||* 📁 Season ${seasonNum}  •  ${count || "?"} episode${count === 1 ? "" : "s"}\n`;
                    numrep.push(`${prefix}mv_season ${[id, detail?.title || title, cover, seasonNum, provider].join("🎈")}`);
                }
                const msg = await conn.sendMessage(from, { ...coverMedia, caption: `${info}${seasonList}\n${config.FOOTER}` }, { quoted: mek });
                return storenumrepdata({ key: msg.key, numrep, method: "nondecimal" });
            }
            const streamData = isCInverse
                ? await cinverseSources(id, 0, 0)
                : await pakidevGet("/moviebox/stream", { action: "stream", id, season: 0, episode: 0 });
            const qualities = normalizeDownloadOptions(streamData);
            if (!qualities.length) return conn.sendMessage(from, { ...coverMedia, caption: `${info}\n❌ *No download links found for this title.*\n_The API may not have a resource yet._\n\n${config.FOOTER}` }, { quoted: mek });
            let qualityList = "\n▃▃▃▃▃▃▃▃▃▃▃▃▃▃▃▃▃▃▃▃▃▃\n📥 *Select Quality:*\n\n";
            const numrep = [];
            for (const dl of qualities) {
                const quality = `${dl.resolution || "?"}p`;
                const size = dl.sizeLabel || "N/A";
                qualityList += `*${formatNumber(numrep.length + 1)} ||* 🎯 ${quality}  •  📦 ${size}  •  ⏱ ${formatDuration(dl.duration)}\n`;
                numrep.push(`${prefix}movie_dl ${[provider, id, detail?.title || title, quality, size, cover, "", 0, 0].join("🎈")}`);
            }
            const msg = await conn.sendMessage(from, { ...coverMedia, caption: `${info}${qualityList}\n${config.FOOTER}` }, { quoted: mek });
            await storenumrepdata({ key: msg.key, numrep, method: "nondecimal" });
        } catch (e) {
            movieDebugLog("[MOVIE DETAIL ERROR]", e?.message || e);
            const status = e?.response?.status ? ` (HTTP ${e.response.status})` : "";
            reply(`*Movie server error${status}.*\n_The movie source is not responding right now. Please try again in a few minutes. ⛔️*`);
        }
    });

cmd({ pattern: "mv_season", react: "📺", dontAddCommandList: true, filename: __filename },
    async (conn, mek, m, { from, prefix, q, isDev, isMe, isOwners, reply }) => {
        try {
            const block = guardCheck(config, dbData, isDev, isMe, isOwners);
            if (block) return reply(block);
            if (!q) return reply("*Please provide season data. ❓*");
            const parts = q.split("🎈");
            const id = parts[0] || "";
            const title = parts[1] || "N/A";
            const cover = parts[2] || config.LOGO;
            const season = parseInt(parts[3], 10) || 1;
            const provider = parts[4] === "cinverse" ? "cinverse" : "pakidev";
            const coverBuf = await safeImageBuffer(cover);
            let episodes;
            if (provider === "cinverse") {
                const detail = await cinverseGet(`/detail/${encodeURIComponent(id)}`);
                const seasonInfo = (detail?.seasons || detail?.subject?.seasons || detail?.resource?.seasons || []).find(item => Number(item.se ?? item.season) === season);
                const allEpNums = String(seasonInfo?.allEp || "").match(/\d+/g) || [];
                const episodeCount = Math.min(500, Number(seasonInfo?.maxEp) || Number(allEpNums[allEpNums.length - 1]) || 0);
                episodes = Array.from({ length: episodeCount }, (_, index) => ({ episode: index + 1, title: `Episode ${index + 1}` }));
            } else {
                const episodeData = await pakidevGet("/moviebox/episodes", { action: "episodes", id, season });
                episodes = episodeData?.episodes || [];
            }
            const coverMedia = coverBuf ? { image: coverBuf } : { image: { url: config.LOGO } };
            episodes = episodes.sort((a, b) => (a.episode || 0) - (b.episode || 0));
            if (!episodes.length) return conn.sendMessage(from, { ...coverMedia, caption: `❌ *No episodes found for Season ${season}.*\n\n${config.FOOTER}` }, { quoted: mek });
            let epList = `╭──────────────────╮\n│ 📺 *${title}*\n│ 📁 Season ${season}\n╰──────────────────╯\n\n📥 *Select Episode:*\n\n`;
            const numrep = [];
            for (const item of episodes) {
                const ep = item.episode;
                const epTitle = item.title || `Episode ${ep}`;
                epList += `*${formatNumber(numrep.length + 1)} ||* E${String(ep).padStart(2, "0")} — ${epTitle}\n`;
                numrep.push(`${prefix}mv_ep ${[id, title, cover, season, ep, epTitle, provider].join("🎈")}`);
            }
            const msg = await conn.sendMessage(from, { ...coverMedia, caption: `${epList}\n${config.FOOTER}` }, { quoted: mek });
            await storenumrepdata({ key: msg.key, numrep, method: "nondecimal" });
        } catch (e) {
            movieDebugLog("[MOVIE SEASON ERROR]", e?.message || e);
            const status = e?.response?.status ? ` (HTTP ${e.response.status})` : "";
            reply(`*Movie server error${status}.*\n_The movie source is not responding right now. Please try again in a few minutes. ⛔️*`);
        }
    });

cmd({ pattern: "mv_ep", react: "🎯", dontAddCommandList: true, filename: __filename },
    async (conn, mek, m, { from, prefix, q, isDev, isMe, isOwners, reply }) => {
        try {
            const block = guardCheck(config, dbData, isDev, isMe, isOwners);
            if (block) return reply(block);
            if (!q) return reply("*Please provide episode data. ❓*");
            const parts = q.split("🎈");
            const id = parts[0] || "";
            const title = parts[1] || "N/A";
            const cover = parts[2] || config.LOGO;
            const season = parseInt(parts[3], 10) || 1;
            const episode = parseInt(parts[4], 10) || 1;
            const epTitle = parts[5] || `Episode ${episode}`;
            const provider = parts[6] === "cinverse" ? "cinverse" : "pakidev";
            const epLabel = `S${season}E${String(episode).padStart(2, "0")} — ${epTitle}`;
            const [coverBuf, streamData] = await Promise.all([
                safeImageBuffer(cover),
                provider === "cinverse"
                    ? cinverseSources(id, season, episode)
                    : pakidevGet("/moviebox/stream", { action: "stream", id, season, episode }),
            ]);
            const coverMedia = coverBuf ? { image: coverBuf } : { image: { url: config.LOGO } };
            const qualities = normalizeDownloadOptions(streamData);
            if (!qualities.length) return conn.sendMessage(from, { ...coverMedia, caption: `❌ *No download links found for ${epLabel}.*\n\n${config.FOOTER}` }, { quoted: mek });
            let qualityList = `╭──────────────────╮\n│ 📺 *${title}*\n│ 🎬 ${epLabel}\n╰──────────────────╯\n\n📥 *Select Quality:*\n\n`;
            const numrep = [];
            for (const dl of qualities) {
                const quality = `${dl.resolution || "?"}p`;
                const size = dl.sizeLabel || "N/A";
                qualityList += `*${formatNumber(numrep.length + 1)} ||* 🎯 ${quality}  •  📦 ${size}  •  ⏱ ${formatDuration(dl.duration)}\n`;
                numrep.push(`${prefix}movie_dl ${[provider, id, title, quality, size, cover, epLabel, season, episode].join("🎈")}`);
            }
            const msg = await conn.sendMessage(from, { ...coverMedia, caption: `${qualityList}\n${config.FOOTER}` }, { quoted: mek });
            await storenumrepdata({ key: msg.key, numrep, method: "nondecimal" });
        } catch (e) {
            movieDebugLog("[MOVIE EPISODE ERROR]", e?.message || e);
            const status = e?.response?.status ? ` (HTTP ${e.response.status})` : "";
            reply(`*Movie server error${status}.*\n_The movie source is not responding right now. Please try again in a few minutes. ⛔️*`);
        }
    });

cmd({ pattern: "movie_dl", react: "⬇️", dontAddCommandList: true, filename: __filename },
    async (conn, mek, m, { from, q, isDev, isMe, isOwners, reply }) => {
        try {
            const block = guardCheck(config, dbData, isDev, isMe, isOwners);
            if (block) return reply(block);
            if (!q) return reply("*Usage: .movie_dl <url>🎈<title>🎈<quality>🎈<size>🎈<cover>🎈<epLabel>*");
            const parts = q.split("🎈");
            const provider = ["pakidev", "cinverse"].includes(parts[0]) ? parts[0] : "direct";
            const isProviderSelection = provider !== "direct";
            let downloadUrl = isProviderSelection ? "" : parts[0]?.trim() || "";
            const id = isProviderSelection ? parts[1]?.trim() : "";
            const title = isProviderSelection ? parts[2]?.trim() || "Unknown" : parts[1]?.trim() || "Unknown";
            const quality = isProviderSelection ? parts[3]?.trim() || "N/A" : parts[2]?.trim() || "N/A";
            const sizeLabel = isProviderSelection ? parts[4]?.trim() || "N/A" : parts[3]?.trim() || "N/A";
            const cover = isProviderSelection ? parts[5]?.trim() || config.LOGO : parts[4]?.trim() || config.LOGO;
            const epLabel = isProviderSelection ? parts[6]?.trim() || "" : parts[5]?.trim() || "";
            const season = isProviderSelection ? parseInt(parts[7], 10) || 0 : 0;
            const episode = isProviderSelection ? parseInt(parts[8], 10) || 0 : 0;
            if (isProviderSelection && !id) return reply("*Invalid MovieBox selection. ❌*");
            if (!isProviderSelection && !downloadUrl) return reply("*Invalid download URL. ❌*");
            const coverBuf = await safeImageBuffer(cover);
            const displayTitle = epLabel ? `${title} — ${epLabel}` : title;
            const statusMsg = await conn.sendMessage(from, { text: `*⬆️ Uploading:* *${displayTitle}*\n📦 Size: ${sizeLabel} | 🎯 Quality: ${quality}\n\n_Please wait..._` }, { quoted: mek });
            await inputMovie(true, displayTitle, Date.now());
            await m.react("⬆️");
            if (provider === "pakidev") downloadUrl = await freshMovieStreamUrl(id, season, episode, quality);
            if (provider === "cinverse") downloadUrl = await freshCinverseDownloadUrl(id, season, episode, quality);
            let thumbnailBuffer;
            try { if (coverBuf) thumbnailBuffer = await resizeThumbnail(coverBuf); } catch (_) {}
            const safeTitle = displayTitle.replace(/[/\\:*?"<>|]/g, " ").trim();
            const filePrefix = config.FILE_NAME ? `${config.FILE_NAME} ` : "";
            const fileName = `${filePrefix}${safeTitle} [${quality}].mp4`;
            const caption = `*${displayTitle}*\n${pk} ${quality} | ${sizeLabel} ${pk2}\n\n${config.CAPTION || config.FOOTER || ""}`;
            // Pipe the HTTP response into Baileys as a Readable instead of
            // materializing the full movie in a Node Buffer. Baileys encrypts
            // the stream incrementally before uploading it to WhatsApp.
            await withDownloadLock(async () => {
                let movieStream;
                try {
                    movieStream = await fetchMovieMediaStream(downloadUrl, {
                        retries: 3,
                        headers: provider === "cinverse" ? { "X-Api-Key": CINVERSE_API_KEY } : {},
                        refreshFn: provider === "pakidev"
                            ? () => freshMovieStreamUrl(id, season, episode, quality)
                            : provider === "cinverse"
                                ? () => freshCinverseDownloadUrl(id, season, episode, quality)
                                : null,
                    });
                    const docPayload = { document: { stream: movieStream }, fileName, mimetype: "video/mp4", caption };
                    if (thumbnailBuffer) docPayload.jpegThumbnail = thumbnailBuffer;
                    await conn.sendMessage(from, docPayload, { quoted: mek });
                } finally {
                    movieStream?.destroy?.();
                }
            });
            await conn.sendMessage(from, { text: `*✅ Upload Successful!*\n📌 *${displayTitle}* | 🎯 ${quality}`, edit: statusMsg.key });
            await m.react("✔️");
            await inputMovie(false, displayTitle, Date.now());
        } catch (e) {
            await resetMovie();
            movieDebugLog("[MOVIE DOWNLOAD ERROR]", {
                message: e?.message,
                code: e?.code,
                status: e?.response?.status,
            });
            if (e?.response?.status === 426) {
                await reply("*The movie host rejected the download (HTTP 426) after automatic retries. Please try again shortly. ⛔️*");
            } else if (e?.response?.status === 429) {
                await reply("*Movie host rate limit reached (HTTP 429).*\nPlease try this download again in a few minutes. ⛔️");
            } else {
                await reply(e.message || "*An error occurred. Please try again later. ⛔️*");
            }
        }
    });
