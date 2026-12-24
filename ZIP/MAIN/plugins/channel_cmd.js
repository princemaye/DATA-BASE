const axios = require("axios");
const { cmd } = require("../command");
const { PAKIDEV_API, PAKIDEV_API_KEY } = require("../lib/pakidev");

const DEFAULT_EMOJIS = "🔥❤️😂";
// WhatsApp channel post link: whatsapp.com/channel/<code>/<post number>
const CHANNEL_POST_RE = /^https?:\/\/(?:www\.)?whatsapp\.com\/channel\/[A-Za-z0-9]+\/\d+\/?(?:\?.*)?$/i;

function parseChannelReactArgs(q) {
    const parts = String(q || "").trim().split(/\s+/).filter(Boolean);
    const url = parts[0] || "";
    const emoji = parts.slice(1).join("") || DEFAULT_EMOJIS;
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
            `📌 Usage: ${prefix || "."}channelreact <channel post url> [emojis]\n` +
            `Example: ${prefix || "."}channelreact https://whatsapp.com/channel/0029Vb7kp5f7YSdDB0NKzA3W/178 ❤️🥳💃`
        );
    }
    try {
        await react(m, "⏳");
        const res = await axios.get(`${PAKIDEV_API}/channelreact`, {
            params: { url, emoji, version: 2 },
            headers: { "x-api-key": PAKIDEV_API_KEY },
            timeout: 60000,
        });
        if (!res.data?.ok) throw new Error(res.data?.error?.message || "Channel react failed");
        await react(m, "✅");
        const sent = sentCount(res.data);
        return reply(sent !== null ? `✅ Sent ${sent} reactions ${emoji}` : `✅ Reactions sent ${emoji}`);
    } catch (e) {
        await react(m, "❌");
        const msg = e.response?.data?.error?.message || e.message || "Channel react failed";
        return reply(`❌ ${msg}`);
    }
});

module.exports = { parseChannelReactArgs, sentCount, DEFAULT_EMOJIS };
