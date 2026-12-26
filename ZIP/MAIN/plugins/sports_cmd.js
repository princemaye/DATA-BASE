// ============================= SPORTS PLUGIN =============================
const { cmd } = require("../command");
const config = require("../config");
const { fetchJson } = require("../lib/functions");
const axios = require("axios");
const { PRINCE_API_KEY } = require("../lib/prince-api");
const { getKeithApiBase } = require("../lib/keithApiBase");

const { toBold, toSmallCaps } = require("../lib/fonts");
const { storenumrepdata } = require("../lib/numreply-db");

const SPORTS_IMAGE = "https://i.ibb.co/gLRMhk9p/N0r-QVLHAY0.jpg";

// ============================= L A N G U A G E =============================
var allLangs = require("../lib/language.json");
var LANG = config.LANG === "EN" ? "EN" : config.LANG === "FR" ? "FR" : "EN";
var lang = allLangs[LANG];
var { errorMg, numreplyMg } = lang;

// ============================= LEAGUE CONFIG =============================
const LEAGUE_CONFIG = {
    1: { name: "Premier League", code: "epl", emoji: "🏴󠁧󠁢󠁥󠁮󠁧󠁿" },
    2: { name: "Bundesliga", code: "bundesliga", emoji: "🇩🇪" },
    3: { name: "La Liga", code: "laliga", emoji: "🇪🇸" },
    4: { name: "Ligue 1", code: "ligue1", emoji: "🇫🇷" },
    5: { name: "Serie A", code: "seriea", emoji: "🇮🇹" },
    6: { name: "UEFA Champions League", code: "ucl", emoji: "🏆" },
    7: { name: "FIFA International", code: "fifa", emoji: "🌍" },
    8: { name: "UEFA Euro", code: "euros", emoji: "🇪🇺" },
};

// ============================= HELPER FUNCTIONS =============================
function convertToUserTime(timeStr, dateStr, userTimeZone) {
    if (!timeStr || !dateStr) return null;
    try {
        const [year, month, day] = dateStr.split("-").map(Number);
        const [hours, minutes] = timeStr.split(":").map(Number);
        const utcDate = new Date(
            Date.UTC(year, month - 1, day, hours, minutes),
        );
        return {
            date: utcDate.toLocaleDateString("en-US", {
                timeZone: userTimeZone,
            }),
            time: utcDate.toLocaleTimeString("en-US", {
                timeZone: userTimeZone,
                hour12: false,
                hour: "2-digit",
                minute: "2-digit",
            }),
        };
    } catch (e) {
        return null;
    }
}

function getMatchIcon(status) {
    const icons = { HT: "⏸️", FT: "✅", Pen: "✅", "1T": "🔴", "2T": "🔴" };
    return icons[status] || "⏰";
}

function getMatchStatusText(status) {
    const statusMap = {
        "": "Not Started",
        FT: "Full Time",
        "1T": "1st Half",
        "2T": "2nd Half",
        HT: "Half Time",
        Pst: "Postponed",
        Canc: "Cancelled",
        Pen: "Penalties",
    };
    return statusMap[status] || status;
}


// ============================= PRINCE FOOTBALL (direct, no menu) =============================
const LEAGUE_ALIASES = {
    epl: "epl", premier: "epl", premierleague: "epl", england: "epl",
    laliga: "laliga", spain: "laliga",
    ucl: "ucl", champions: "ucl", championsleague: "ucl",
    bundesliga: "bundesliga", germany: "bundesliga",
    seriea: "seriea", italy: "seriea",
    ligue1: "ligue1", france: "ligue1",
};
function normalizeLeague(q) {
    const key = String(q || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!key) return null;
    return LEAGUE_ALIASES[key] || key;
}
async function princeFootball(path, params = {}) {
    const { data } = await axios.get(`https://api.princetechn.com/api/tools/football/${path}`, {
        params: { apikey: PRINCE_API_KEY, ...params },
        timeout: 30000,
    });
    if (!data?.success) throw new Error(data?.error || "Prince API returned no result");
    return data.result;
}
function isLiveMatch(mt) {
    return mt.live === true || mt.minute != null || /live|half|1st|2nd/i.test(String(mt.status || ""));
}
const SHORT_TEAM = {
    "Brighton & Hove Albion": "Brighton",
    "Tottenham Hotspur": "Tottenham",
    "AFC Bournemouth": "Bournemouth",
    "Manchester United": "Man United",
    "Manchester City": "Man City",
    "Newcastle United": "Newcastle",
    "West Ham United": "West Ham",
    "Wolverhampton Wanderers": "Wolves",
    "Nottingham Forest": "Nottm Forest",
    "Sheffield United": "Sheffield Utd",
    "Leeds United": "Leeds",
    "Leicester City": "Leicester",
    "Aston Villa": "Aston Villa",
};
function shortTeam(name) {
    const n = String(name || "").trim();
    return SHORT_TEAM[n] || n.replace(/\s+(FC|CF|AFC)$/i, "");
}
function frame(title, lines) {
    const body = lines.map(l => l ? `│ ${l}` : "│").join("\n");
    return `╭─ *${title}*\n${body}\n╰─\n> ${config.FOOTER}`;
}
function formatLivescore(result, league) {
    const matches = [...(result?.matches || [])].sort((a, b) =>
        (isLiveMatch(b) - isLiveMatch(a)) || String(a.kickoff || a.time || "").localeCompare(String(b.kickoff || b.time || "")));
    const shown = matches.slice(0, 15);
    const liveCount = matches.filter(isLiveMatch).length;
    const upcoming = matches.filter(mt => !isLiveMatch(mt) && !/finished|full/i.test(String(mt.status || ""))).length;
    const lines = [];
    let firstUpcoming = true;
    for (const mt of shown) {
        const home = shortTeam(mt.homeTeam || mt.home), away = shortTeam(mt.awayTeam || mt.away);
        if (isLiveMatch(mt) || /finished|full/i.test(String(mt.status || ""))) {
            const clock = mt.clock || (mt.minute != null ? `${mt.minute}'` : "");
            const ht = /half.?time|^HT$/i.test(String(mt.status || "").trim());
            lines.push(`${home}  ${mt.homeScore ?? mt.home_score ?? 0} - ${mt.awayScore ?? mt.away_score ?? 0}  ${away}`);
            if (isLiveMatch(mt)) lines.push(`[ ${ht ? "HT " : ""}${clock || "LIVE"} ]  LIVE`);
            else lines.push(`[ FT ]`);
            const goals = (mt.events || []).filter(e => /goal/.test(e.type));
            if (goals.length) lines.push(goals.map(g => `${g.player} ${g.minute || ""}`.trim()).join(" · "));
            const reds = (mt.events || []).filter(e => e.type === "red_card");
            if (reds.length) lines.push(`Red: ${reds.map(g => `${g.player} ${g.minute || ""}`.trim()).join(" · ")}`);
            lines.push("");
        } else {
            if (firstUpcoming && lines.length && lines[lines.length - 1] !== "") lines.push("");
            firstUpcoming = false;
            lines.push(`${mt.time || ""}  ${home} vs ${away}`.trim());
        }
        if (!league && mt.league && isLiveMatch(mt)) lines.splice(lines.length - 1, 0, mt.league);
    }
    while (lines.length && lines[lines.length - 1] === "") lines.pop();
    if (matches.length > shown.length) lines.push("", `+${matches.length - shown.length} more · livescore epl`);
    lines.push("", `${liveCount} live · ${upcoming} upcoming`);
    const title = `${league ? league.toUpperCase() : "FOOTBALL"} · ${liveCount ? "LIVE" : "TODAY"}`;
    return frame(title, lines);
}
function formatFixtures(result, hint) {
    const fixtures = (result?.fixtures || []).slice(0, 12);
    let text = `📅 *${result?.league || "Fixtures"}*`;
    for (const f of fixtures) {
        const d = new Date(f.kickoff);
        const when = isNaN(d) ? String(f.kickoff || "") :
            d.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
        const score = f.home_score != null ? ` *${f.home_score}-${f.away_score}* ` : " vs ";
        text += `\n🕐 ${when} · ${f.home}${score}${f.away}`;
    }
    if (hint) text += `\n_${hint}_`;
    return text + `\n\n> ${config.FOOTER}`;
}

// ============================= SUREBET =============================
// Prince API sure bets: high-probability picks with 1X2 %, correct
// score, over/under 2.5 and BTTS. Optional league: surebet epl
function sureTeam(name) {
    return String(name || "").trim()
        .replace(/\s+(FC|CF|AFC|KV)$/i, "")
        .replace(/\s+(City|Hotspur|Wanderers)$/i, "");
}
function formatSurebet(result, league) {
    const matches = (result?.matches || []).slice(0, 10);
    const date = result?.date || new Date().toISOString().slice(0, 10);
    const blocks = matches.map((mt) => {
        const home = sureTeam(mt.home), away = sureTeam(mt.away);
        const kickoff = String(mt.kickoff || "").match(/(?:T|^)(\d{2}:\d{2})/)?.[1] || "";
        const leagueLine = [mt.league, kickoff].filter(Boolean).join(" · ");
        const pick = String(mt.sure_bet || "")
            .replace(/^Home win \(.*\)$/, `Home win (${home})`)
            .replace(/^Away win \(.*\)$/, `Away win (${away})`);
        const prob = mt.prob || {};
        const avg = mt.avg_goals != null ? String(Number(mt.avg_goals)) : "-";
        return [
            `⚽ *${home} vs ${away}*`,
            `🏆 ${leagueLine}`,
            `🎯 ${pick} · *${mt.sure_bet_probability}%*`,
            `📊 1 ${prob.home}% · X ${prob.draw}% · 2 ${prob.away}%`,
            `🥅 Correct score: *${mt.correct_score}* · Avg goals ${avg}`,
            `⚽ Over 2.5: ${mt.over_2_5}% · BTTS: ${mt.btts?.yes}%`,
        ].join("\n");
    });
    return `🎲 *SURE BETS* · ${date}\n\n${blocks.join("\n\n")}\n\n_Statistical predictions only, not a guarantee. Bet responsibly._\n\n> > *ᴘᴏᴡᴇʀᴇᴅ ʙʏ ᴘʀɪɴᴄᴇ ᴛᴇᴄʜ*`;
}
cmd(
    {
        pattern: "surebet",
        react: "🎲",
        alias: ["bettips", "odds", "predict", "bet", "sureodds", "predictions"],
        desc: "High-probability football predictions with correct score",
        category: "sports",
        use: "surebet [epl]",
        filename: __filename,
    },
    async (conn, mek, m, { from, q, reply }) => {
        try {
            const league = normalizeLeague(q);
            await m.react("⏳");
            const result = await princeFootball("surebet", {
                limit: 10,
                ...(league ? { league } : {}),
            });
            if (!result?.matches?.length) {
                await m.react("❌");
                return reply(`🎲 No sure bets${league ? ` for ${league.toUpperCase()}` : ""} today. Try: surebet`);
            }
            await m.react("✅");
            return reply(formatSurebet(result, league));
        } catch (err) {
            console.error("surebet error:", err);
            await m.react("❌");
            return reply("❌ Failed to fetch predictions. Try again later.");
        }
    },
);

// ============================= LIVESCORE =============================
// Direct Prince API scores, no menu: .livescore [epl|laliga|ucl|...]
cmd(
    {
        pattern: "livescore",
        react: "⚽",
        alias: ["live", "score", "livematch", "football"],
        desc: "Today's football scores, live first (optional league)",
        category: "sports",
        use: "livescore [epl|live]",
        filename: __filename,
    },
    async (conn, mek, m, { from, q, reply }) => {
        try {
            const league = normalizeLeague(q);
            await m.react("⏳");
            const result = await princeFootball("livescore", league === "live" ? { live: 1 } : league ? { league } : {});
            if (!result?.matches?.length) {
                await m.react("❌");
                return reply(`⚽ No ${league ? league.toUpperCase() + " " : ""}matches today.\nLeagues: epl, laliga, ucl, bundesliga, seriea, ligue1`);
            }
            await m.react("✅");
            return reply(formatLivescore(result, league));
        } catch (err) {
            console.error("livescore error:", err.message);
            try { await m.react("❌"); } catch (_) {}
            return reply(`❌ Scores failed: ${err.response?.data?.error || err.message}`);
        }
    },
);

// ============================= LIVESCORE GET =============================
cmd(
    {
        pattern: "livescoreget",
        react: "⚽",
        alias: [],
        desc: "Get live scores (internal command)",
        category: "sports",
        use: "livescoreget <live/finished/upcoming>",
        filename: __filename,
    },
    async (conn, mek, m, { from, reply, q }) => {
        try {
            const choice = q?.toLowerCase()?.trim();
            const optionMap = {
                live: { name: "Live", emoji: "🔴", filter: ["1T", "2T", "HT"] },
                finished: {
                    name: "Finished",
                    emoji: "✅",
                    filter: ["FT", "Pen"],
                },
                upcoming: {
                    name: "Upcoming",
                    emoji: "⏰",
                    filter: ["", "Pst", "Canc"],
                },
            };

            if (!choice || !optionMap[choice]) {
                return reply(
                    `❌ Invalid option. Use: livescoreget live/finished/upcoming`,
                );
            }

            const selected = optionMap[choice];
            await conn.sendMessage(from, {
                react: { text: selected.emoji, key: mek.key },
            });

            const data = await fetchJson(`${await getKeithApiBase()}/livescore`);

            if (!data?.status || !data?.result?.games) {
                return reply(`❌ No match data available at the moment.`);
            }

            const games = Object.values(data.result.games);
            const userTimeZone = config.TIME_ZONE || "Africa/Nairobi";

            const now = new Date();
            const currentUserTimeStr = now.toLocaleTimeString("en-US", {
                timeZone: userTimeZone,
                hour12: false,
                hour: "2-digit",
                minute: "2-digit",
            });

            let filteredGames = games
                .filter((game) => {
                    const status = game.R?.st || "";
                    return selected.filter.includes(status);
                })
                .map((game) => ({
                    ...game,
                    userMatchTime: convertToUserTime(
                        game.tm,
                        game.dt,
                        userTimeZone,
                    ),
                }));

            if (filteredGames.length === 0) {
                return conn.sendMessage(
                    from,
                    {
                        image: { url: SPORTS_IMAGE },
                        caption: `╭━━━━━━━━━━━╮\n│ ${selected.emoji} ${toBold(selected.name)}\n╰━━━━━━━━━━━╯\n\n_No matches found._`,
                    },
                    { quoted: mek },
                );
            }

            let output = `╭━━━━━━━━━━━╮\n`;
            output += `│ ${selected.emoji} ${toBold(selected.name)}\n`;
            output += `├━━━━━━━━━━━┤\n`;
            output += `│ 🌍 ${userTimeZone}\n`;
            output += `│ 🕐 ${currentUserTimeStr}\n`;
            output += `╰━━━━━━━━━━━╯\n\n`;

            filteredGames.slice(0, 20).forEach((game) => {
                const statusIcon = getMatchIcon(game.R?.st);
                const score =
                    game.R?.r1 !== undefined
                        ? `${game.R.r1} - ${game.R.r2}`
                        : "vs";
                const time = game.userMatchTime?.time || game.tm || "";
                const statusText = getMatchStatusText(game.R?.st);

                output += `${statusIcon} ${toBold(game.p1)} ${score} ${toBold(game.p2)}\n`;
                output += `   🕒 ${time}${statusText ? ` (${statusText})` : ""}\n\n`;
            });

            output += `_📊 Showing ${Math.min(filteredGames.length, 20)} of ${filteredGames.length} matches_\n\n${config.FOOTER}`;

            await conn.sendMessage(
                from,
                {
                    image: { url: SPORTS_IMAGE },
                    caption: output,
                },
                { quoted: mek },
            );
        } catch (err) {
            console.error("livescoreget error:", err);
            reply(`❌ Error fetching matches: ${err.message}`);
        }
    },
);

// ============================= SPORTNEWS =============================
cmd(
    {
        pattern: "sportnews",
        react: "📰",
        alias: ["footballnews", "soccernews"],
        desc: "Get latest football news",
        category: "sports",
        use: "sportnews",
        filename: __filename,
    },
    async (conn, mek, m, { from, reply }) => {
        try {
            await conn.sendMessage(from, {
                react: { text: "⏳", key: mek.key },
            });

            const data = await fetchJson(`${await getKeithApiBase()}/football/news`);
            const items = data?.result?.data?.items;

            if (!Array.isArray(items) || items.length === 0) {
                await conn.sendMessage(from, {
                    react: { text: "❌", key: mek.key },
                });
                return reply("❌ No football news available at the moment.");
            }

            const news = items.slice(0, 8);

            let txt = `╭━━━━━━━━━━━╮\n`;
            txt += `│ 📰 ${toBold("FOOTBALL NEWS")}\n`;
            txt += `├━━━━━━━━━━━┤\n`;
            txt += `│ 📊 ${toSmallCaps("Latest Headlines")}\n`;
            txt += `╰━━━━━━━━━━━╯\n\n`;

            news.forEach((item, i) => {
                const date = item.createdAt
                    ? new Date(Number(item.createdAt)).toLocaleDateString(
                          "en-US",
                          { month: "short", day: "numeric" },
                      )
                    : "Recent";
                txt += `┏━ ${toBold(`News ${i + 1}`)} ━┓\n`;
                txt += `┃ 📰 ${toBold(item.title)}\n`;
                if (item.summary)
                    txt += `┃ 📝 ${item.summary.substring(0, 80)}...\n`;
                txt += `┃ 📅 ${date}\n`;
                txt += `┗━━━━━━━━━┛\n\n`;
            });

            txt += `🔗 ${toSmallCaps("More at:")} apisKeith.top/sports\n\n${config.FOOTER}`;

            await conn.sendMessage(
                from,
                {
                    image: { url: SPORTS_IMAGE },
                    caption: txt,
                },
                { quoted: mek },
            );
            await conn.sendMessage(from, {
                react: { text: "✅", key: mek.key },
            });
        } catch (err) {
            console.error("sportnews error:", err);
            await conn.sendMessage(from, {
                react: { text: "❌", key: mek.key },
            });
            reply("❌ Failed to fetch football news.");
        }
    },
);

// ============================= TOPSCORERS =============================
cmd(
    {
        pattern: "topscorers",
        react: "⚽",
        alias: ["scorers", "goals", "goldenboot"],
        desc: "View top goal scorers across major leagues",
        category: "sports",
        use: "topscorers",
        filename: __filename,
    },
    async (conn, mek, m, { from, prefix, reply }) => {
        try {
            let info = `╭━━━━━━━━━━━╮
│ ⚽ ${toBold("TOP SCORERS")}
├━━━━━━━━━━━┤
│ ${numreplyMg || "Reply with number"}
├━━━━━━━━━━━┤\n`;

            const numrep = [];
            Object.entries(LEAGUE_CONFIG).forEach(([num, cfg]) => {
                info += `│ ${num}. ${cfg.emoji} ${cfg.name}\n`;
                numrep.push(`${prefix}topscorersget ${cfg.code}`);
            });
            info += `╰━━━━━━━━━━━╯`;

            const sentMsg = await conn.sendMessage(
                from,
                {
                    image: { url: SPORTS_IMAGE },
                    caption: info,
                },
                { quoted: mek },
            );

            await storenumrepdata({
                key: sentMsg.key,
                numrep,
                method: "nondecimal",
            });
        } catch (err) {
            console.error("Topscorers error:", err);
            reply("❌ Error loading top scorers menu.");
        }
    },
);

// ============================= TOPSCORERS GET =============================
cmd(
    {
        pattern: "topscorersget",
        react: "⚽",
        alias: [],
        desc: "Get top scorers for a league",
        category: "sports",
        use: "topscorersget <code>",
        filename: __filename,
    },
    async (conn, mek, m, { from, reply, q }) => {
        try {
            const code = q?.toLowerCase()?.trim();
            const league = Object.values(LEAGUE_CONFIG).find(
                (l) => l.code === code,
            );

            if (!league) {
                return reply(
                    `❌ Invalid league code. Available: ${Object.values(
                        LEAGUE_CONFIG,
                    )
                        .map((l) => l.code)
                        .join(", ")}`,
                );
            }

            await conn.sendMessage(from, {
                react: { text: "⚽", key: mek.key },
            });

            const data = await fetchJson(
                `${await getKeithApiBase()}/${league.code}/scorers`,
            );

            if (!data?.status || !Array.isArray(data?.result?.topScorers)) {
                return reply(`❌ Failed to fetch ${league.name} scorers.`);
            }

            let output = `╭━━━━━━━━━━━╮\n`;
            output += `│ ${league.emoji} ${toBold(league.name)}\n`;
            output += `│ ⚽ ${toSmallCaps("TOP SCORERS")}\n`;
            output += `╰━━━━━━━━━━━╯\n\n`;

            data.result.topScorers.slice(0, 15).forEach((scorer) => {
                const medal =
                    scorer.rank === 1
                        ? "🥇"
                        : scorer.rank === 2
                          ? "🥈"
                          : scorer.rank === 3
                            ? "🥉"
                            : "▪️";

                output += `${medal} ${toBold(`${scorer.rank}. ${scorer.player}`)}\n`;
                output += `   🏟️ ${scorer.team}\n`;
                output += `   ⚽ ${scorer.goals} goals | 🎯 ${scorer.assists} assists\n`;
                if (scorer.penalties > 0)
                    output += `   🎯 ${scorer.penalties} penalties\n`;
                output += `\n`;
            });

            output += `\n${config.FOOTER}`;
            await conn.sendMessage(
                from,
                {
                    image: { url: SPORTS_IMAGE },
                    caption: output,
                },
                { quoted: mek },
            );
        } catch (err) {
            console.error("topscorersget error:", err);
            reply(`❌ Error: ${err.message}`);
        }
    },
);

// ============================= STANDINGS =============================
cmd(
    {
        pattern: "standings",
        react: "📊",
        alias: ["leaguetable", "table", "league"],
        desc: "View current league standings",
        category: "sports",
        use: "standings",
        filename: __filename,
    },
    async (conn, mek, m, { from, prefix, reply }) => {
        try {
            let info = `╭━━━━━━━━━━━╮
│ 📊 ${toBold("STANDINGS")}
├━━━━━━━━━━━┤
│ ${numreplyMg || "Reply with number"}
├━━━━━━━━━━━┤\n`;

            const numrep = [];
            Object.entries(LEAGUE_CONFIG).forEach(([num, cfg]) => {
                info += `│ ${num}. ${cfg.emoji} ${cfg.name}\n`;
                numrep.push(`${prefix}standingsget ${cfg.code}`);
            });
            info += `╰━━━━━━━━━━━╯`;

            const sentMsg = await conn.sendMessage(
                from,
                {
                    image: { url: SPORTS_IMAGE },
                    caption: info,
                },
                { quoted: mek },
            );

            await storenumrepdata({
                key: sentMsg.key,
                numrep,
                method: "nondecimal",
            });
        } catch (err) {
            console.error("Standings error:", err);
            reply("❌ Error loading standings menu.");
        }
    },
);

// ============================= STANDINGS GET =============================
cmd(
    {
        pattern: "standingsget",
        react: "📊",
        alias: [],
        desc: "Get standings for a league",
        category: "sports",
        use: "standingsget <code>",
        filename: __filename,
    },
    async (conn, mek, m, { from, reply, q }) => {
        try {
            const code = q?.toLowerCase()?.trim();
            const league = Object.values(LEAGUE_CONFIG).find(
                (l) => l.code === code,
            );

            if (!league) {
                return reply(`❌ Invalid league code.`);
            }

            await conn.sendMessage(from, {
                react: { text: "📊", key: mek.key },
            });

            const data = await fetchJson(
                `${await getKeithApiBase()}/${league.code}/standings`,
            );

            if (!data?.status || !Array.isArray(data?.result?.standings)) {
                return reply(`❌ Failed to fetch ${league.name} standings.`);
            }

            let output = `╭━━━━━━━━━━━╮\n`;
            output += `│ ${league.emoji} ${toBold(league.name)}\n`;
            output += `│ 📊 ${toSmallCaps("STANDINGS")}\n`;
            output += `╰━━━━━━━━━━━╯\n\n`;

            data.result.standings.forEach((team) => {
                let zone = "";
                if (team.position <= 4) zone = "🏆";
                else if (team.position <= 6) zone = "🔵";
                else if (team.position >= 18) zone = "🔴";
                else zone = "⚪";

                const teamName =
                    team.team.length > 12
                        ? team.team.substring(0, 12)
                        : team.team;
                const gd =
                    team.goalDifference >= 0
                        ? `+${team.goalDifference}`
                        : team.goalDifference;
                output += `${zone}${team.position}. ${toBold(teamName)}\n`;
                output += `   P:${team.played} W:${team.won} Pts:${team.points} GD:${gd}\n\n`;
            });

            output += `_🏆UCL 🔵UEL 🔴Rel_\n\n${config.FOOTER}`;
            await conn.sendMessage(
                from,
                {
                    image: { url: SPORTS_IMAGE },
                    caption: output,
                },
                { quoted: mek },
            );
        } catch (err) {
            console.error("standingsget error:", err);
            reply(`❌ Error: ${err.message}`);
        }
    },
);

// ============================= FIXTURES =============================
// Direct Prince API fixtures, no menu: .fixtures [epl|laliga|ucl|...]
cmd(
    {
        pattern: "fixtures",
        react: "📅",
        alias: ["upcomingmatches", "upcoming", "nextgames", "schedule"],
        desc: "Upcoming fixtures for a league (default epl)",
        category: "sports",
        use: "fixtures [laliga]",
        filename: __filename,
    },
    async (conn, mek, m, { from, q, reply }) => {
        try {
            const league = normalizeLeague(q) || "epl";
            await m.react("⏳");
            const result = await princeFootball("fixtures", { league });
            if (!result?.fixtures?.length) {
                await m.react("❌");
                return reply(`📅 No fixtures for "${league}".\nLeagues: epl, laliga, ucl, bundesliga, seriea, ligue1`);
            }
            await m.react("✅");
            return reply(formatFixtures(result, q ? null : "Other leagues: .fixtures laliga / ucl / bundesliga / seriea / ligue1"));
        } catch (err) {
            console.error("fixtures error:", err.message);
            try { await m.react("❌"); } catch (_) {}
            return reply(`❌ Fixtures failed: ${err.response?.data?.error || err.message}`);
        }
    },
);

// ============================= FIXTURES GET =============================
cmd(
    {
        pattern: "fixturesget",
        react: "📅",
        alias: [],
        desc: "Get fixtures for a league",
        category: "sports",
        use: "fixturesget <code>",
        filename: __filename,
    },
    async (conn, mek, m, { from, reply, q }) => {
        try {
            const code = q?.toLowerCase()?.trim();
            const league = Object.values(LEAGUE_CONFIG).find(
                (l) => l.code === code,
            );

            if (!league) {
                return reply(`❌ Invalid league code.`);
            }

            await conn.sendMessage(from, {
                react: { text: "📅", key: mek.key },
            });

            const data = await fetchJson(
                `${await getKeithApiBase()}/${league.code}/upcomingmatches`,
            );

            if (
                !data?.status ||
                !Array.isArray(data?.result?.upcomingMatches)
            ) {
                return reply(`❌ No upcoming ${league.name} fixtures found.`);
            }

            let output = `╭━━━━━━━━━━━╮\n`;
            output += `│ ${league.emoji} ${toBold(league.name)}\n`;
            output += `│ 📅 ${toSmallCaps("FIXTURES")}\n`;
            output += `╰━━━━━━━━━━━╯\n\n`;

            data.result.upcomingMatches.slice(0, 15).forEach((match) => {
                output += `┏━ ${toBold(`MD ${match.matchday}`)} ━┓\n`;
                output += `┃ 🏟️ ${match.homeTeam}\n`;
                output += `┃ ⚔️ VS\n`;
                output += `┃ ✈️ ${match.awayTeam}\n`;
                output += `┃ 📅 ${match.date}\n`;
                output += `┗━━━━━━━━━┛\n\n`;
            });

            output += `\n${config.FOOTER}`;
            await conn.sendMessage(
                from,
                {
                    image: { url: SPORTS_IMAGE },
                    caption: output,
                },
                { quoted: mek },
            );
        } catch (err) {
            console.error("fixturesget error:", err);
            reply(`❌ Error: ${err.message}`);
        }
    },
);

// ============================= GAMEHISTORY =============================
cmd(
    {
        pattern: "gamehistory",
        react: "📋",
        alias: ["matchevents", "gameevents", "matchstats"],
        desc: "Get detailed match events and history",
        category: "sports",
        use: "gamehistory",
        filename: __filename,
    },
    async (conn, mek, m, { from, prefix, reply }) => {
        try {
            let info = `╭━━━━━━━━━━━╮
│ 📋 ${toBold("MATCH HISTORY")}
├━━━━━━━━━━━┤
│ ${numreplyMg || "Reply with number"}
├━━━━━━━━━━━┤\n`;

            const numrep = [];
            Object.entries(LEAGUE_CONFIG).forEach(([num, cfg]) => {
                info += `│ ${num}. ${cfg.emoji} ${cfg.name}\n`;
                numrep.push(`${prefix}gamehistoryget ${cfg.code}`);
            });
            info += `╰━━━━━━━━━━━╯`;

            const sentMsg = await conn.sendMessage(
                from,
                {
                    image: { url: SPORTS_IMAGE },
                    caption: info,
                },
                { quoted: mek },
            );

            await storenumrepdata({
                key: sentMsg.key,
                numrep,
                method: "nondecimal",
            });
        } catch (err) {
            console.error("Gamehistory error:", err);
            reply("❌ Error loading match history menu.");
        }
    },
);

// ============================= GAMEHISTORY GET =============================
cmd(
    {
        pattern: "gamehistoryget",
        react: "📋",
        alias: [],
        desc: "Get match history for a league",
        category: "sports",
        use: "gamehistoryget <code>",
        filename: __filename,
    },
    async (conn, mek, m, { from, reply, q }) => {
        try {
            const code = q?.toLowerCase()?.trim();
            const league = Object.values(LEAGUE_CONFIG).find(
                (l) => l.code === code,
            );

            if (!league) {
                return reply(`❌ Invalid league code.`);
            }

            await conn.sendMessage(from, {
                react: { text: "📋", key: mek.key },
            });

            const data = await fetchJson(
                `${await getKeithApiBase()}/${league.code}/matches`,
            );

            if (!data?.status || !Array.isArray(data?.result?.matches)) {
                return reply(`❌ No match history found for ${league.name}.`);
            }

            let output = `╭━━━━━━━━━━━╮\n`;
            output += `│ ${league.emoji} ${toBold(league.name)}\n`;
            output += `│ 📋 ${toSmallCaps("RECENT")}\n`;
            output += `╰━━━━━━━━━━━╯\n\n`;

            const recentMatches = data.result.matches
                .filter((match) => match.status === "FINISHED")
                .slice(-10)
                .reverse();

            if (!recentMatches.length) {
                return reply(`❌ No finished matches found for ${league.name}.`);
            }

            recentMatches.forEach((match) => {
                const [homeScore = "?", awayScore = "?"] = String(
                    match.score || "",
                ).split(/\s*-\s*/);
                output += `┏━━━━━━━━━┓\n`;
                output += `┃ 📅 Matchday ${match.matchday || "N/A"} · ${match.status || "N/A"}\n`;
                output += `┃ ${toBold(match.homeTeam || "Home")} ${homeScore}-${awayScore} ${toBold(match.awayTeam || "Away")}\n`;
                output += `┃ 🏅 Winner: ${match.winner || "N/A"}\n`;
                output += `┗━━━━━━━━━┛\n\n`;
            });

            output += `\n${config.FOOTER}`;
            await conn.sendMessage(
                from,
                {
                    image: { url: SPORTS_IMAGE },
                    caption: output,
                },
                { quoted: mek },
            );
        } catch (err) {
            console.error("gamehistoryget error:", err);
            reply(`❌ Error: ${err.message}`);
        }
    },
);

// ============================= SPORTS MENU =============================
cmd(
    {
        pattern: "sportsmenu",
        react: "⚽",
        alias: ["sportshelp", "footballmenu"],
        desc: "Show all sports commands",
        category: "sports",
        use: "sportsmenu",
        filename: __filename,
    },
    async (conn, mek, m, { from, prefix, reply }) => {
        try {
            const menuText = `
╭───❖ ⚽ ${toBold("SPORTS MENU")} ⚽ ❖───╮
│
│ 🎲 ${prefix}surebet - Betting tips
│ ⚽ ${prefix}livescore - Live scores
│ 📰 ${prefix}sportnews - Football news
│ ⚽ ${prefix}topscorers - Top scorers
│ 📊 ${prefix}standings - League table
│ 📅 ${prefix}fixtures - Upcoming matches
│ 📋 ${prefix}gamehistory - Match history
│
╰─────────────────────────╯

${toBold("Available Leagues:")}
🏴󠁧󠁢󠁥󠁮󠁧󠁿 Premier League | 🇩🇪 Bundesliga
🇪🇸 La Liga | 🇫🇷 Ligue 1 | 🇮🇹 Serie A
🏆 UCL | 🌍 FIFA | 🇪🇺 Euro

${config.FOOTER}`;

            await conn.sendMessage(
                from,
                {
                    image: { url: SPORTS_IMAGE },
                    caption: menuText,
                },
                { quoted: mek },
            );
        } catch (e) {
            console.error(e);
            reply(errorMg);
        }
    },
);

module.exports = { normalizeLeague, formatLivescore, formatFixtures, formatSurebet };
