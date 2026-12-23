// Logo styles for the .menu2 Logo category page.
//
// The Logo category only has two commands (.logo, .logos), so the menu
// page also lists every logo style grouped, fetched from Prince API
// /api/logo/list and cached in module memory. On any failure a static
// popular list is shown instead, so the menu never breaks.
const LOGO_GROUP_ORDER = ["gaming", "fun", "neon", "metal", "classic", "nature"];

const LOGO_FALLBACK_STYLES = [
    { name: "hacker", group: "gaming" }, { name: "mascot", group: "gaming" },
    { name: "pubg", group: "gaming" }, { name: "football", group: "gaming" },
    { name: "dragonball", group: "fun" }, { name: "naruto", group: "fun" },
    { name: "graffiti", group: "fun" }, { name: "blackpink", group: "fun" },
    { name: "neon-light", group: "neon" }, { name: "glitch", group: "neon" },
    { name: "glow", group: "neon" },
    { name: "gold", group: "metal" }, { name: "royal", group: "metal" },
    { name: "chrome", group: "metal" }, { name: "silver", group: "metal" },
    { name: "gradient", group: "classic" }, { name: "typography", group: "classic" },
    { name: "watercolor", group: "classic" },
    { name: "flame", group: "nature" }, { name: "galaxy", group: "nature" },
    { name: "beach", group: "nature" }, { name: "snow-3d", group: "nature" },
];

let logoStylesCache = null;
let logoStylesCacheAt = 0;
const LOGO_CACHE_TTL_MS = 60 * 60 * 1000;

async function fetchLogoStyles({ fetchImpl, apiKey, timeoutMs = 10000 } = {}) {
    if (logoStylesCache && Date.now() - logoStylesCacheAt < LOGO_CACHE_TTL_MS) {
        return logoStylesCache;
    }
    try {
        const url = `https://api.princetechn.com/api/logo/list?apikey=${encodeURIComponent(apiKey || "")}`;
        let timer = null;
        let signal;
        if (typeof AbortController !== "undefined") {
            const controller = new AbortController();
            signal = controller.signal;
            timer = setTimeout(() => controller.abort(), timeoutMs);
        }
        let data;
        try {
            const res = await fetchImpl(url, signal ? { signal } : {});
            data = await res.json();
        } finally {
            if (timer) clearTimeout(timer);
        }
        const styles = data?.result?.styles;
        if (!data?.success || !Array.isArray(styles) || !styles.length) {
            throw new Error("Logo list returned no styles");
        }
        logoStylesCache = styles;
        logoStylesCacheAt = Date.now();
        return styles;
    } catch (e) {
        // Menu must still open offline: popular styles, not cached so the
        // next open retries the API.
        return LOGO_FALLBACK_STYLES;
    }
}

// Wrap comma-joined style names into short lines so the frame does not
// scatter on a phone.
function wrapNames(names, maxLen = 34) {
    const lines = [];
    let line = "";
    for (const name of names) {
        const piece = line ? `, ${name}` : name;
        if (line && line.length + piece.length > maxLen) {
            lines.push(line + ",");
            line = name;
        } else {
            line += piece;
        }
    }
    if (line) lines.push(line);
    return lines;
}

function formatLogoStylesSection(styles, prefix = ".") {
    const groups = {};
    for (const style of styles || []) {
        if (!style?.name) continue;
        (groups[style.group || "other"] ||= []).push(style.name);
    }
    const ordered = [
        ...LOGO_GROUP_ORDER.filter((group) => groups[group]?.length),
        ...Object.keys(groups).filter((group) => !LOGO_GROUP_ORDER.includes(group)),
    ];
    const total = Object.values(groups).reduce((sum, names) => sum + names.length, 0);

    let text = `\n╭━━━━❮ LOGO STYLES (${total}) ❯━⊷\n`;
    text += `┃ Use: ${prefix}logo <style> <text>\n`;
    text += `┃ Example: ${prefix}logo hacker Prince\n`;
    for (const group of ordered) {
        text += `┃\n┃ ${group.toUpperCase()}\n`;
        for (const line of wrapNames(groups[group])) {
            text += `┃ ${line}\n`;
        }
    }
    text += `╰━━━━━━━━━━━━━━━━━⊷\n`;
    return text;
}

module.exports = {
    LOGO_GROUP_ORDER,
    LOGO_FALLBACK_STYLES,
    fetchLogoStyles,
    formatLogoStylesSection,
    wrapNames,
    _resetLogoStylesCache: () => { logoStylesCache = null; logoStylesCacheAt = 0; },
};
