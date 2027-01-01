const axios = require("axios");
const { cmd } = require("../command");
const { PAKIDEV_API, PAKIDEV_API_KEY } = require("../lib/pakidev");

const DEFAULT_EMOJIS = "🔥❤️😂";
// WhatsApp channel post link: whatsapp.com/channel/<code>/<post number>
const CHANNEL_POST_RE = /^https?:\/\/(?:www\.)?whatsapp\.com\/channel\/[A-Za-z0-9]+\/\d+\/?(?:\?.*)?$/i;

function emojiTokens(emoji) {
    const t = String(emoji || "").replace(/[\s,]+/g, "");
    let out = [];
    try {
        const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
        for (const p of seg.segment(t)) out.push(p.segment);
    } catch (_) { out = Array.from(t); }
    return [...new Set(out)];
}

function parseChannelReactArgs(q) {
    const parts = String(q || "").trim().split(/\s+/).filter(Boolean);
    const url = parts[0] || "";
    const emoji = emojiTokens(parts.slice(1).join("")).slice(0, 15).join("") || DEFAULT_EMOJIS;
    return { url, emoji, valid: CHANNEL_POST_RE.test(url) };
}

function sentCount(data) {
    const seen = new Set();
    const walk = (v) => {
        if (!v || typeof v !== "object" || seen.has(v)) return null;
        seen.add(v);
        for (const k of ["sent", "count", "total", "reactions", "success"]) {
            if (typeof v[k] === "number") return v[k];
        }
        for (const val of Object.values(v)) {
            const found = walk(val);
            if (found !== null) return found;
        }
        return null;
    };
    return walk(data);
}

// Reaction lanes, best first. Verified live 2027-01-01: v2 returned
// 502 upstream_bad_response, v3 503 (upstream key not configured),
// v1 server 1+2 503 (maintenance) — so try every lane before giving up,
// and never surface the raw upstream wording to the user.
function reactAttempts(emoji) {
    const toks = emojiTokens(emoji);
    return [
        { version: 2, emoji: toks.slice(0, 15).join("") },
        { version: 3, emoji: toks.slice(0, 2).join("") },
        { version: 1, server: 1, emoji: toks.slice(0, 15).join("") },
        { version: 1, server: 2, emoji: toks.slice(0, 15).join("") },
    ];
}

function isUpstreamDown(status, data) {
    const code = data?.error?.code || "";
    return status >= 500 || code === "upstream_bad_response" || code === "react_failed";
}

async function sendReactions(url, emoji, get = axios.get) {
    let lastErr = null;
    for (const attempt of reactAttempts(emoji)) {
        try {
            const res = await get(`${PAKIDEV_API}/channelreact`, {
                params: { url, ...attempt },
                headers: { "x-api-key": PAKIDEV_API_KEY },
                timeout: 60000,
                validateStatus: () => true,
            });
            if (res.data?.ok) return res.data;
            if (!isUpstreamDown(res.status, res.data)) {
                throw new Error(res.data?.error?.message || "Channel react failed");
            }
            lastErr = new Error("down");
        } catch (e) {
            if (e.message !== "down" && !e.response && !e.code) throw e;
            if (e.response && !isUpstreamDown(e.response.status, e.response.data)) {
                throw new Error(e.response.data?.error?.message || e.message);
            }
            lastErr = e;
        }
    }
    throw new Error("Reaction service is down right now (all servers). Try again later.");
}

async function react(m, emoji) { try { await m.react(emoji); } catch (_) {} }

cmd({
    pattern: "channelreact",
    alias: ["chreact", "reactchannel"],
    react: "🔥",
    desc: "Send reactions to a WhatsApp channel post (owner only)",
    category: "owner",
    use: "channelreact <channel post url> [emojis]",
    filename: __filename,
}, async (conn, mek, m, { q, reply, isOwners, prefix }) => {
    if (!isOwners) return reply("❌ Owner only command.");
    const { url, emoji, valid } = parseChannelReactArgs(q);
    if (!valid) {
        return reply(
            `📌 Usage: ${prefix ?? "."}channelreact <channel post url> [emojis]\n` +
            `Example: ${prefix ?? "."}channelreact https://whatsapp.com/channel/0029Vb7kp5f7YSdDB0NKzA3W/178 ❤️🥳💃`
        );
    }
    try {
        await react(m, "⏳");
        const data = await sendReactions(url, emoji);
        await react(m, "✅");
        const sent = sentCount(data);
        return reply(sent !== null ? `✅ Sent ${sent} reactions ${emoji}` : `✅ Reactions sent ${emoji}`);
    } catch (e) {
        await react(m, "❌");
        return reply(`❌ ${e.message || "Channel react failed"}`);
    }
});

module.exports = { parseChannelReactArgs, sentCount, reactAttempts, sendReactions, DEFAULT_EMOJIS };
