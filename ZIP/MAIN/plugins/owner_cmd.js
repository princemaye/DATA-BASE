// ============================= R E Q U E S T =============================
const config = require("../config");
const os = require("os");
const fs = require("fs");
const path = require("path");
const { downloadMediaMessage, downloadContentFromMessage } = require("prince-baileys");
const { writeFile } = require("fs/promises");
const { exec } = require("child_process");
const { cmd, commands } = require("../command");
const {getBuffer,
    getGroupAdmins,
    getRandom,
    h2k,
    isUrl,
    Json,
    runtime,
    sleep,
    fetchJson,
    getDateAndTime,
    tr,
    getMyGroupDetails,
    formatMessage,
    platformAwareRestart} = require("../lib/functions");
const { image2url } = require('@dark-yasiya/imgbb.js');
const fileType = require('file-type');

const {
    saveAutoReply,
    deleteAutoReply,
    updateAutoReply,
    deleteAllAutoReplies,
    getAllReplies,
    findReplies,
    handleAutoReply,
} = require("../lib/mongodb");
const DBM = require("../lib/user-db");
const GitHubDB = require("../lib/auto_function");
const dbData = require("../lib/config");
const { toSmallCaps, toBold } = require("../lib/fonts");
const { resetMovie } = require("../lib/movie_db");
const moment = require("moment-timezone");
const ymd_db = new DBM(dbData.TOKEN, dbData.USER_NAME, dbData.REPO_NAME);
const auto_rep = new GitHubDB(
    dbData.TOKEN,
    dbData.USER_NAME,
    dbData.REPO_NAME,
    dbData.AUTO_REP_DATA,
);
const tableName = dbData.tableName;
const key = dbData.key;
const { storenumrepdata } = require("../lib/numreply-db");
const { validatePrefix, normalizePrefix, displayPrefix } = require("../lib/prefix");
const updateState = require("../lib/update-state");
const safeUpdate = require("../lib/safe-update");
const { resolveJidPhone } = require("../lib/participants");
const anticall = require("../lib/anticall");

const VV_MEDIA_TYPES = {
    imageMessage: "image",
    videoMessage: "video",
    audioMessage: "audio",
    stickerMessage: "sticker",
    documentMessage: "document",
};

function vvUnwrap(message) {
    if (!message) return null;
    let current = message;
    let isViewOnce = false;
    let guard = 0;

    while (current && guard++ < 8) {
        const viewOnce = current.viewOnceMessage?.message
            || current.viewOnceMessageV2?.message
            || current.viewOnceMessageV2Extension?.message;
        if (viewOnce) {
            isViewOnce = true;
            current = viewOnce;
            continue;
        }

        const wrapped = current.ephemeralMessage?.message
            || current.documentWithCaptionMessage?.message;
        if (wrapped) {
            current = wrapped;
            continue;
        }
        break;
    }

    if (current?.lottieStickerMessage?.message) {
        current = current.lottieStickerMessage.message;
    }

    const ignored = new Set([
        "messageContextInfo",
        "senderKeyDistributionMessage",
        "protocolMessage",
    ]);
    const innerType = Object.keys(current || {}).find((type) => !ignored.has(type));
    if (!innerType || !VV_MEDIA_TYPES[innerType]) return null;

    const mediaMsg = current[innerType];
    if (mediaMsg?.viewOnce) isViewOnce = true;
    return {
        inner: current,
        innerType,
        mediaMsg,
        isViewOnce,
        caption: mediaMsg?.caption || "",
    };
}

async function vvResolveMessage(conn, quoted) {
    const quotedKey = quoted?.fakeObj?.key || {};
    let original = null;

    if (quotedKey.remoteJid && quotedKey.id && typeof conn.loadMessage === "function") {
        for (const jid of [quotedKey.remoteJid, quotedKey.remoteJidAlt].filter(Boolean)) {
            try {
                const stored = await conn.loadMessage(jid, quotedKey.id);
                if (stored?.message) {
                    original = stored.message;
                    break;
                }
            } catch (error) {
                console.warn("[vv] stored-message lookup failed:", error.message);
            }
        }
    }

    original ||= quoted?.fakeObj?.message;
    original ||= quoted?.type ? { [quoted.type]: quoted[quoted.type] } : null;
    return { target: vvUnwrap(original), key: quotedKey };
}

async function vvDownload(conn, resolved) {
    const { target, key } = resolved;
    if (!target) return { error: "no supported media found" };

    const { innerType, mediaMsg } = target;
    const mediaType = VV_MEDIA_TYPES[innerType];
    const fullMessage = {
        key: {
            remoteJid: key.remoteJid,
            remoteJidAlt: key.remoteJidAlt,
            id: key.id,
            participant: key.participant || undefined,
            fromMe: Boolean(key.fromMe),
        },
        message: { [innerType]: mediaMsg },
    };

    if (!mediaMsg.url && !mediaMsg.directPath && mediaMsg.mediaKey
        && typeof conn.updateMediaMessage === "function") {
        try {
            await conn.updateMediaMessage(fullMessage);
        } catch (error) {
            console.warn("[vv] media re-upload failed:", error.message);
        }
    }

    let lastError = null;
    try {
        const buffer = await downloadMediaMessage(
            fullMessage,
            "buffer",
            {},
            { reuploadRequest: conn.updateMediaMessage, logger: console },
        );
        if (buffer?.length) return { buffer };
        lastError = "downloadMediaMessage returned an empty buffer";
    } catch (error) {
        lastError = `downloadMediaMessage: ${error.message}`;
    }

    try {
        const stream = await downloadContentFromMessage(mediaMsg, mediaType);
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        const buffer = Buffer.concat(chunks);
        if (buffer.length) return { buffer };
        lastError += " | stream returned an empty buffer";
    } catch (error) {
        lastError += ` | stream: ${error.message}`;
    }
    return { error: lastError || "media download failed" };
}

async function handleViewOnceCommand(conn, mek, context, privateResult, options = {}) {
    const { from, quoted, reply, isOwner, sender } = context;
    const { ownerOnly = true, allowNonViewOnce = false, destination: destinationOverride, suppressQuote = false, silentUnsupported = false } = options;
    if (ownerOnly && !isOwner) return reply(ownerMg);
    if (!quoted) return silentUnsupported ? undefined : reply("Reply to a View Once image, video, audio, sticker, or document.");

    try {
        const resolved = await vvResolveMessage(conn, quoted);
        if (!resolved.target) return silentUnsupported ? undefined : reply("❌ No supported media found in the quoted message.");
        if (!allowNonViewOnce && !resolved.target.isViewOnce) return reply('❌ This is not a "View Once" media message.');

        const result = await vvDownload(conn, resolved);
        if (!result.buffer) {
            console.error(`[vv] ${result.error}`);
            return reply(`❌ Failed to retrieve view-once media.\n${result.error}`);
        }

        const destination = destinationOverride || (privateResult ? (sender || from) : from);
        const sendOptions = privateResult || suppressQuote ? {} : { quoted: mek };
        const { innerType, mediaMsg, caption } = resolved.target;
        const payload = { caption };

        if (innerType === "imageMessage") payload.image = result.buffer;
        if (innerType === "videoMessage") {
            payload.video = result.buffer;
            payload.mimetype = mediaMsg.mimetype || "video/mp4";
        }
        if (innerType === "audioMessage") {
            payload.audio = result.buffer;
            payload.mimetype = mediaMsg.mimetype || "audio/mpeg";
            payload.ptt = Boolean(mediaMsg.ptt);
        }
        if (innerType === "stickerMessage") {
            payload.sticker = result.buffer;
            delete payload.caption;
        }
        if (innerType === "documentMessage") {
            payload.document = result.buffer;
            payload.fileName = mediaMsg.fileName || "view-once-document";
            payload.mimetype = mediaMsg.mimetype || "application/octet-stream";
        }

        await conn.sendMessage(destination, payload, sendOptions);
    } catch (error) {
        console.error("View Once Error:", error);
        return reply(`❌ Error processing the View Once media: ${error.message}`);
    }
}

function formatNumber(num) {
    return String(num).padStart(2, "0");
}

const getBotName = () =>
    config.BOT_NAME && config.BOT_NAME !== "default" ? config.BOT_NAME : null;

// ============================= F U N C T I O N S =============================
function getMimeTypeFromExtension(extension) {
    const mimeMap = {
        ".mp4": "video/mp4",
        ".mkv": "video/x-matroska",
        ".mp3": "audio/mpeg",
        ".pdf": "application/pdf",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".png": "image/png",
        ".webp": "image/webp",
        ".zip": "application/zip",
        ".rar": "application/x-rar-compressed",
        ".txt": "text/plain",
        ".js": "application/javascript",
    };
    // Ensure the extension is lowercase for reliable lookup
    return mimeMap[extension.toLowerCase()] || null;
}

// ============================= L A N G U A G E =============================
var allLangs = require("../lib/language.json");
var LANG = config.LANG === "EN" ? "EN" : config.LANG === "FR" ? "FR" : "EN";

var lang = allLangs[LANG];
var {
    errorMg,
    ownerMg,
    replyMg,
    invalidReply,
    validLinkMg,
    pfError,
    pfInvalid,
    pfNotFound,
    pfMention,
    badApply,
    restartMg,
    rsMg,
    dbReset,
    latestHave,
} = lang;

lang = "en";
if (config.LANG === "FR") {
    lang = "fr";
}

// ============================= C M D =============================

// Warning management commands
cmd(
    {
        pattern: "warnings",
        alias: ["warnlist", "checkwarns"],
        desc: "Check warnings for yourself or mentioned user",
        category: "group",
        use: ".warnings [@user]",
        react: "⚠️",
        filename: __filename,
    },
    async (
        conn,
        mek,
        m,
        {
            from,
            reply,
            isGroup,
            sender,
            senderNumber,
            isAdmins,
            isBotAdmins,
            isOwners,
            warning_db,
        },
    ) => {
        try {
            if (!isGroup) return reply("*This command only works in groups.*");

            let targetUser = sender;
            let targetNumber = senderNumber;

            // Check if user is mentioned
            if (m.quoted) {
                targetUser = m.quoted.sender;
            } else if (m.mentionUser && m.mentionUser[0]) {
                targetUser = m.mentionUser[0];
            }
            if (targetUser !== sender) {
                targetNumber =
                    (await resolveJidPhone(conn, targetUser, { groupJid: from })) ||
                    targetUser.split("@")[0];
            }

            // Only admins can check others' warnings
            if (targetUser !== sender && !(isAdmins || isOwners)) {
                return reply(
                    "*Only admins can check warnings of other users.*",
                );
            }

            const warnings = await warning_db.getUserWarnings(from, targetUser);

            if (warnings.count === 0) {
                await reply(`✅ @${targetNumber} has no warnings.`, {
                    mentions: [targetUser],
                });
            } else {
                const lastWarn = warnings.lastWarning
                    ? new Date(warnings.lastWarning).toLocaleString()
                    : "Never";
                let warningText = `⚠️ *Warning Status for @${targetNumber}*\n\n`;
                warningText += `📊 Total Warnings: ${warnings.count}\n`;
                warningText += `⏰ Last Warning: ${lastWarn}\n\n`;

                // Show recent warnings (last 5)
                if (warnings.warnings.length > 0) {
                    warningText += `📝 Recent Warnings:\n`;
                    const recentWarns = warnings.warnings.slice(-5).reverse();
                    recentWarns.forEach((warn, index) => {
                        const time = new Date(warn.timestamp).toLocaleString();
                        warningText += `${index + 1}. ${warn.reason} - ${time}\n`;
                    });
                }

                warningText += `\n⚠️ Warning: ${3 - warnings.count} more warnings will result in removal from group.`;

                await reply(warningText, { mentions: [targetUser] });
            }
        } catch (e) {
            console.error("Warnings command error:", e);
            await reply("*Error checking warnings.*");
        }
    },
);

cmd(
    {
        pattern: "resetwarn",
        alias: ["clearwarns", "removewarnings"],
        desc: "Reset warnings for a user",
        category: "group",
        use: ".resetwarn @user",
        react: "🔄",
        filename: __filename,
    },
    async (
        conn,
        mek,
        m,
        { from, reply, isGroup, isAdmins, isOwners, warning_db },
    ) => {
        try {
            if (!isGroup) return reply("*This command only works in groups.*");
            if (!isOwners)
                return reply("*Only bot owners can reset warnings.*"); // Changed to isOwners only

            let targetUser = null;

            if (m.quoted) {
                targetUser = m.quoted.sender;
            } else if (m.mentionUser && m.mentionUser[0]) {
                targetUser = m.mentionUser[0];
            }

            if (!targetUser) {
                return reply(
                    "*Please mention or reply to a user to reset their warnings.*",
                );
            }

            // LID target: display/check the real number, not LID digits.
            // targetUser itself stays the action/mention JID.
            const targetNumber =
                (await resolveJidPhone(conn, targetUser, { groupJid: from })) ||
                targetUser.split("@")[0];
            await warning_db.resetWarnings(from, targetUser);

            await reply(`✅ Warnings have been reset for @${targetNumber}.`, {
                mentions: [targetUser],
            });
        } catch (e) {
            console.error("Resetwarn command error:", e);
            await reply("*Error resetting warnings.*");
        }
    },
);

cmd(
    {
        pattern: "warn",
        alias: ["addwarn", "warnuser"],
        desc: "Manually add a warning to a user",
        category: "group",
        use: ".warn @user [reason]",
        react: "⚠️",
        filename: __filename,
    },
    async (
        conn,
        mek,
        m,
        {
            from,
            reply,
            isGroup,
            isAdmins,
            isOwners,
            q,
            warning_db,
            senderNumber,
            botNumber2,
            botNumber,
            config,
            dbData,
            sender,
        },
    ) => {
        try {
            if (!isGroup) return reply("*This command only works in groups.*");
            if (!isOwners) return reply("*Only bot owners can warn users.*");

            let targetUser = null;
            let reason = "Manual warning by admin";

            if (m.quoted) {
                targetUser = m.quoted.sender;
                reason = q || reason;
            } else if (m.mentionUser && m.mentionUser[0]) {
                targetUser = m.mentionUser[0];
                const parts = q.split(" ");
                if (parts.length > 1) {
                    reason = parts.slice(1).join(" ");
                }
            }

            if (!targetUser) {
                return reply(
                    "*Please mention or reply to a user to warn them.*",
                );
            }

            // LID target: display/check the real number, not LID digits.
            // targetUser itself stays the action/mention JID.
            const targetNumber =
                (await resolveJidPhone(conn, targetUser, { groupJid: from })) ||
                targetUser.split("@")[0];

            // CHECK 1: Don't allow warning yourself
            if (targetUser === sender) {
                return reply(`🤨 *Seriously?* You can't warn yourself!`);
            }

            // CHECK 2: Don't allow warning the bot
            const botJid = conn.user.id || botNumber2;
            if (targetUser === botJid) {
                return reply(`🤖 *Bot Protection*: You can't warn me!`);
            }

            // CHECK 3: Check if target user is an owner/developer using the SAME LOGIC as isOwners

            // Extract target number (remove @s.whatsapp.net or @lid)
            const targetNum = targetNumber;

            // Check if target is a developer (from dbData.DEVELOPER_NUMBERS)
            const isTargetDev =
                Array.isArray(dbData.DEVELOPER_NUMBERS) &&
                dbData.DEVELOPER_NUMBERS.includes(targetNum);

            // Check if target is in config.OWNER_NUMBER (this might be string or array)
            const ownerNumber = config?.OWNER_NUMBER || "";
            const isTargetOwner = Array.isArray(ownerNumber)
                ? ownerNumber.includes(targetNum)
                : ownerNumber === targetNum;

            // Check if target is the bot (already covered above, but using same logic)
            const isTargetBot =
                targetNum === botNumber || (botJid && targetUser === botJid);

            // Check if target is in config.SUDO_NUMBERS
            const sudoNumbers = config?.SUDO_NUMBERS || [];
            const isTargetSudo =
                sudoNumbers.includes(targetUser) ||
                sudoNumbers.includes(targetNum);

            // Combine all owner checks (same logic as isOwners in main file)
            const isTargetAnOwner =
                isTargetDev || isTargetOwner || isTargetBot || isTargetSudo;

            if (isTargetAnOwner) {
                return reply(
                    `👑 *Owner/Developer Protection*\nYou can't warn my owner/developer (@${targetNum})!`,
                );
            }

            // CHECK 4: Don't allow warning admins (optional - you can remove this if you want)
            const groupMetadata = await conn
                .groupMetadata(from)
                .catch(() => null);
            if (groupMetadata) {
                const admins = groupMetadata.participants
                    .filter((p) => p.admin)
                    .flatMap((p) => [p.id, p.jid, p.pn, p.lid].filter(Boolean));
                if (admins.includes(targetUser) || admins.includes(`${targetNumber}@s.whatsapp.net`)) {
                    return reply(
                        `🛡️ *Admin Protection*\n@${targetNum} is a group admin. You cannot warn group admins.`,
                    );
                }
            }

            // If all checks pass, add warning
            const newWarningCount = await warning_db.addWarning(
                from,
                targetUser,
                reason,
                "manual",
            );

            if (newWarningCount >= 3) {
                await conn.sendMessage(from, {
                    text: `🚫 *Final Warning Exceeded!*\n@${targetNumber}, You have received 3 warnings and have been removed from the group.`,
                    mentions: [targetUser],
                });
                await conn.groupParticipantsUpdate(
                    from,
                    [targetUser],
                    "remove",
                );
                await warning_db.resetWarnings(from, targetUser);
            } else {
                await reply(
                    `⚠️ Warning added to @${targetNumber}\nTotal warnings: ${newWarningCount}/3\nReason: ${reason}`,
                    { mentions: [targetUser] },
                );
            }
        } catch (e) {
            console.error("Warn command error:", e);
            await reply("*Error adding warning.*");
        }
    },
);

cmd(
    {
        pattern: "groupwarns",
        alias: ["allwarnings", "warnstats"],
        desc: "Show all warnings in the group",
        category: "group", // Changed from admin to owner
        use: ".groupwarns",
        react: "📊",
        filename: __filename,
    },
    async (
        conn,
        mek,
        m,
        { from, reply, isGroup, isAdmins, isOwners, warning_db },
    ) => {
        try {
            if (!isGroup) return reply("*This command only works in groups.*");
            if (!isOwners)
                return reply("*Only bot owners can view all warnings.*"); // Changed to isOwners only

            const groupWarnings = await warning_db.getGroupWarnings(from);

            if (Object.keys(groupWarnings).length === 0) {
                return reply("✅ No users have warnings in this group.");
            }

            let warningText = `📊 *Group Warning Statistics*\n\n`;
            warningText += `👥 Total Users with Warnings: ${Object.keys(groupWarnings).length}\n\n`;

            // Sort by warning count (descending)
            const sortedWarnings = Object.entries(groupWarnings).sort(
                (a, b) => b[1].count - a[1].count,
            );

            sortedWarnings.forEach(([userId, data], index) => {
                const userNumber =
                    userId.split("_")[1]?.split("@")[0] || userId;
                warningText += `${index + 1}. @${userNumber} - ${data.count} warning${data.count !== 1 ? "s" : ""}\n`;
            });

            await reply(warningText, {
                mentions: sortedWarnings
                    .map(([userId]) => {
                        const userNumber =
                            userId.split("_")[1]?.split("@")[0] || userId;
                        return `${userNumber}@s.whatsapp.net`;
                    })
                    .filter(Boolean),
            });
        } catch (e) {
            console.error("Groupwarns command error:", e);
            await reply("*Error fetching group warnings.*");
        }
    },
);

cmd(
    {
        pattern: "clearallwarnings",
        alias: ["resetallwarns", "wipewarnings"],
        desc: "Clear ALL warnings from database",
        category: "group",
        use: ".clearallwarnings",
        react: "🗑️",
        filename: __filename,
    },
    async (conn, mek, m, { reply, isOwners, warning_db }) => {
        try {
            if (!isOwners)
                return reply("*Only bot owners can clear all warnings.*");

            // Add confirmation
            await reply(
                `⚠️ *DANGER: This will delete ALL warnings from the database!*\n\nType "YES" to confirm.`,
            );

            // You would need to implement a confirmation system here
            // For now, we'll just show a warning
            await reply(
                "*To clear all warnings, please use the export command first, then manually clear the database file on GitHub.*",
            );
        } catch (e) {
            console.error("Clear warnings error:", e);
            await reply("*Error clearing warnings.*");
        }
    },
);

cmd(
    {
        pattern: "setting",
        react: "🗃",
        alias: ["settings"],
        desc: "Manage bot settings",
        category: "owner",
        use: "setting",
        filename: __filename,
    },
    async (conn, mek, m, { from, reply, isOwners, prefix }) => {
        try {
            if (!isOwners) return await reply(ownerMg);

            const header = `╔═〘 ⚙️ ${toBold("SETTINGS")} 〙═╗\n║\n`;

            const settingsList = [
                {
                    key: "ANTI_CALL",
                    name: "Block Calls",
                    type: "boolean",
                    desc: "Automatically reject incoming WhatsApp calls",
                },
                {
                    key: "ANTI_LINK_ACTION",
                    name: "Link Guard",
                    options: ["delete", "kick", "warn"],
                    desc: "Action to take when someone sends links in groups",
                },
                {
                    key: "ANTI_BAD_ACTION",
                    name: "Bad Word Guard",
                    options: ["delete", "kick", "warn"],
                    desc: "Action to take when someone uses bad words",
                },
                {
                    key: "STATUS_MENTION_ACTION",
                    name: "Status Mention",
                    options: ["delete", "kick", "warn"],
                    desc: "Optional action when a group blocks status mentions",
                },
                {
                    key: "ANTI_CALL_ACTION",
                    name: "Call Action",
                    options: ["cut", "block"],
                    desc: "Cut the call or block the caller",
                },
                {
                    key: "ANTI_CALL_VIDEO",
                    name: "Call Video",
                    type: "boolean",
                    desc: "Answer video calls with saved clip (anticall video)",
                },
                {
                    key: "ANTI_CALL_AUDIO",
                    name: "Call Audio",
                    type: "boolean",
                    desc: "Answer audio calls with saved clip (anticall audio)",
                },
                {
                    key: "ANTI_DELETE",
                    name: "Anti Delete",
                    type: "boolean",
                    desc: "Recover and resend deleted messages",
                },
                {
                    key: "AUTO_REACT",
                    name: "Auto React",
                    type: "boolean",
                    desc: "Automatically react to incoming messages",
                },
                {
                    key: "AUTO_BLOCK",
                    name: "Auto Block",
                    type: "boolean",
                    desc: "Block unknown numbers automatically",
                },
                {
                    key: "AUTO_READ_MESSAGE",
                    name: "Read Msgs",
                    type: "boolean",
                    desc: "Automatically mark messages as read",
                },
                {
                    key: "AUTO_READ_STATUS",
                    name: "View Status",
                    type: "boolean",
                    desc: "Automatically view contacts status updates",
                },
                {
                    key: "AUTO_REACT_STATUS",
                    name: "React Status",
                    type: "boolean",
                    desc: "Automatically react to status updates",
                },
                {
                    key: "AUTO_VOICE",
                    name: "Auto Voice",
                    type: "boolean",
                    desc: "Convert text messages to voice notes",
                },
                {
                    key: "AUTO_STICKER",
                    name: "Auto Sticker",
                    type: "boolean",
                    desc: "Automatically convert images to stickers",
                },
                {
                    key: "AUTO_REPLY",
                    name: "Auto Reply",
                    type: "boolean",
                    desc: "Enable automatic replies to messages",
                },
                {
                    key: "AUTO_RECORDING",
                    name: "Recording",
                    type: "boolean",
                    desc: "Show recording status while processing",
                },
                {
                    key: "AUTO_TYPING",
                    name: "Typing",
                    type: "boolean",
                    desc: "Show typing indicator while processing",
                },
                {
                    key: "ALLWAYS_ONLINE",
                    name: "Always Online",
                    type: "boolean",
                    desc: "Keep bot online status always visible",
                },
                {
                    key: "WORK_TYPE",
                    name: "Work Mode",
                    options: ["public", "private", "only_group", "inbox"],
                    desc: "Who can use bot: everyone, owner only, groups, or inbox",
                },
                {
                    key: "LANG",
                    name: "Language",
                    options: ["EN", "FR"],
                    desc: "Bot response language",
                },
                {
                    key: "AUTO_ALLDL_GLOBAL",
                    name: "Auto Download",
                    type: "boolean",
                    desc: "Auto-download social links sent without a command, all chats (alldl auto on = one chat)",
                },
                {
                    key: "AI_MODE",
                    name: "Chat Bot Mode",
                    type: "boolean",
                    desc: "Public chatbot for everyone: private chat just ask, groups mention bot",
                },
                {
                    key: "OWNER_REACT",
                    name: "Owner React",
                    type: "boolean",
                    desc: "React to owner messages only",
                },
                {
                    key: "XVIDEO_DL",
                    name: "Adult DL",
                    type: "boolean",
                    desc: "Enable adult content downloads",
                },
                {
                    key: "MOVIE_DL",
                    name: "Movie DL",
                    options: ["only_me", "only_owners", "all", "disable"],
                    desc: "Who can use movie download feature",
                },
                {
                    key: "ANTI_DELETE_WORK",
                    name: "Anti-Del Scope",
                    options: ["only_inbox", "only_group", "all"],
                    desc: "Where anti-delete should work",
                },
            ];

            // Compact dashboard, same design as the group settings menu:
            // one frame, icon + name + current-value pill per setting.
            const icons = {
                ANTI_CALL: "📞", ANTI_LINK_ACTION: "🔗", ANTI_BAD_ACTION: "🤬",
                STATUS_MENTION_ACTION: "📵", ANTI_CALL_ACTION: "☎️", ANTI_CALL_VIDEO: "🎬", ANTI_CALL_AUDIO: "🎙️",
                ANTI_DELETE: "🗑️", AUTO_REACT: "💟", AUTO_BLOCK: "⛔",
                AUTO_READ_MESSAGE: "✔️", AUTO_READ_STATUS: "👀",
                AUTO_REACT_STATUS: "❤️", AUTO_VOICE: "🎙️", AUTO_STICKER: "🏷️",
                AUTO_REPLY: "💬", AUTO_RECORDING: "⏺️", AUTO_TYPING: "⌨️",
                ALLWAYS_ONLINE: "🟢", WORK_TYPE: "🌐", LANG: "🗣️",
                AI_MODE: "🧠", AUTO_ALLDL_GLOBAL: "🛰️", OWNER_REACT: "👑", XVIDEO_DL: "🔞",
                MOVIE_DL: "🎬", ANTI_DELETE_WORK: "♻️",
            };
            let info = header;
            const numrep = [];

            settingsList.forEach((s, i) => {
                const idx = i + 1;
                const current = config[s.key];
                const isOn = current === true || String(current).toLowerCase() === "true";
                const shortLabels = {
                    only_group: "group", only_inbox: "inbox",
                    only_me: "me", only_owners: "owners", disable: "off",
                };
                const pill = s.type === "boolean"
                    ? (isOn ? "ON ✅" : "OFF")
                    : String(shortLabels[String(current || s.options[0]).toLowerCase()] || current || s.options[0]).toUpperCase();
                const padding = " ".repeat(Math.max(1, 15 - s.name.length));
                info += `║ ${toBold(s.name)}${padding}【 ${pill} 】\n`;
                if (s.type === "boolean") {
                    info += `║    └ ${idx}.1 ${toSmallCaps("on")}  ·  ${idx}.2 ${toSmallCaps("off")}\n`;
                    numrep.push(`${idx}.1 ${prefix}setenv ${s.key} true`);
                    numrep.push(`${idx}.2 ${prefix}setenv ${s.key} false`);
                } else if (s.options) {
                    // Short display labels and max two choices per line, so
                    // long option rows (Work Mode, Link Guard, ...) never
                    // wrap on WhatsApp and break the frame. The reply
                    // numbers and saved values stay exactly the same.
                    const choices = s.options.map((opt, oi) =>
                        `${idx}.${oi + 1} ${toSmallCaps(shortLabels[opt] || opt)}${String(current).toLowerCase() === opt.toLowerCase() ? " ✅" : ""}`);
                    // One choice per line: never wraps, never scattered.
                    choices.forEach((choice, ci) => {
                        const branch = ci === choices.length - 1 ? "└" : "├";
                        info += `║    ${branch} ${choice}\n`;
                    });
                    s.options.forEach((opt, oi) => {
                        numrep.push(`${idx}.${oi + 1} ${prefix}setenv ${s.key} ${opt}`);
                    });
                }
            });

            info += `║\n║ ${toSmallCaps("reply e.g. 1.1")}\n`;
            info += `╚══════════════════╝\n`;
            info += `> ${config.FOOTER}`;

            const sentMsg = await conn.sendMessage(from, { image: { url: config.LOGO }, caption: info },
                { quoted: mek },
            );

            await storenumrepdata({
                key: sentMsg.key,
                numrep,
                method: "decimal",
            });

        } catch (e) {
            console.log(e);
            reply(errorMg);
        }
    },
);

cmd(
    {
        pattern: "sudo",
        react: "👨🏻‍🔧",
        alias: ["setsudo"],
        desc: "Change sudo access",
        category: "owner",
        use: "sudo < Mention user ||  >",
        filename: __filename,
    },
    async (conn, mek, m, { from, reply, isOwners, prefix, isGroup }) => {
        try {
            if (!isOwners) return await reply(ownerMg);
            let user = null;

            if (isGroup) {
                user = m.quoted?.sender || m?.mentionUser?.[0] || from;
            } else {
                user = from;
            }

            // Store one stable form for phone/LID JIDs. Device-qualified JIDs
            // otherwise fail the exact sudo comparison on later messages.
            if (typeof user === "string") {
                user = user.trim().toLowerCase().replace(/:\d+(?=@)/, "");
            }

            if (
                !user ||
                (!user.endsWith("@g.us") &&
                    !user.endsWith("@s.whatsapp.net") &&
                    !user.endsWith("@lid"))
            ) {
                const msg = await conn.sendMessage(from, {
                        text: `*${await tr("Please specify a valid user. ❌", lang)}*`,
                    },
                    { quoted: mek },
                );
                await conn.sendMessage(from, {
                    react: { text: "❓", key: msg.key },
                });
                return;
            }

            // LID user: store/display the real phone JID when resolvable,
            // so SUDO_NUMBERS matches the sender number on later messages.
            // Unresolvable LID is kept as-is (still matches LID senders).
            if (user.endsWith("@lid")) {
                const phone = await resolveJidPhone(conn, user, {
                    groupJid: isGroup ? from : null,
                });
                if (phone) user = `${phone}@s.whatsapp.net`;
            }

            let userTag = "User Jid";
            if (user.endsWith("@g.us")) userTag = "Group Jid";
            else if (user.endsWith("@lid")) userTag = "User Lid";

            let info = `╔════〘 ${toBold("SUDO")} 〙════╗\n\n`;
            info += `👤 *${userTag}:* ${user}\n\n`;
            const numrep = [];

            if (user.endsWith("@g.us")) {
                info += `╭━━❮ ${toBold("Sudo Groups")} ❯━━╮\n`;
                info += `┃ 1.1  ${toSmallCaps("add")}\n`;
                info += `┃ 1.2  ${toSmallCaps("remove")}\n`;
                info += `╰━━━━━━━━━━━╯\n`;
                numrep.push(`1.1 ${prefix}set_sudo SUDO_GROUPS add ${user}`);
                numrep.push(`1.2 ${prefix}set_sudo SUDO_GROUPS delete ${user}`);

                info += `╭━━❮ ${toBold("Band Groups")} ❯━━╮\n`;
                info += `┃ 2.1  ${toSmallCaps("add")}\n`;
                info += `┃ 2.2  ${toSmallCaps("remove")}\n`;
                info += `╰━━━━━━━━━━━╯\n`;
                numrep.push(`2.1 ${prefix}set_sudo BAND_GROUPS add ${user}`);
                numrep.push(`2.2 ${prefix}set_sudo BAND_GROUPS delete ${user}`);
            } else {
                info += `╭━━❮ ${toBold("Sudo Numbers")} ❯━━╮\n`;
                info += `┃ 1.1  ${toSmallCaps("add")}\n`;
                info += `┃ 1.2  ${toSmallCaps("remove")}\n`;
                info += `╰━━━━━━━━━━━╯\n`;
                numrep.push(`1.1 ${prefix}set_sudo SUDO_NUMBERS add ${user}`);
                numrep.push(`1.2 ${prefix}set_sudo SUDO_NUMBERS delete ${user}`);

                info += `╭━━❮ ${toBold("Band Users")} ❯━━╮\n`;
                info += `┃ 2.1  ${toSmallCaps("add")}\n`;
                info += `┃ 2.2  ${toSmallCaps("remove")}\n`;
                info += `╰━━━━━━━━━━━╯\n`;
                numrep.push(`2.1 ${prefix}set_sudo BAND_USERS add ${user}`);
                numrep.push(`2.2 ${prefix}set_sudo BAND_USERS delete ${user}`);
            }

            info += `\n> ${config.FOOTER}`;

            const sentMsg = await conn.sendMessage(from, { image: { url: config.LOGO }, caption: info },
                { quoted: mek },
            );

            await storenumrepdata({
                key: sentMsg.key,
                numrep,
                method: "decimal",
            });

        } catch (e) {
            console.log(e);
            await reply(errorMg, "❌");
        }
    },
);

cmd(
    {
        pattern: "setenv",
        react: "👨🏻‍🔧",
        ontAddCommandList: true,
        filename: __filename,
    },
    async (conn, mek, m, { from, reply, isOwners, args }) => {
        try {
            if (!isOwners) return await reply(ownerMg);

            const [setting, ...valueParts] = args;
            let data = valueParts.join(" ").trim();

            if (!setting || !data) {
                return reply(
                    `⚠️ Usage: ${config.PREFIX}setenv <setting> <value>`,
                );
            }

            if (setting === "PREFIX") {
                const check = validatePrefix(data);
                if (!check.ok)
                    return reply(
                        check.error === "reserved"
                            ? "⛔ You cannot use ] as prefix.\nIt is reserved for developers."
                            : "⚠️ Prefix must be 1-3 characters or none. Letters, numbers 0-9 and special characters are allowed (e.g. x, 9, !!).\n" +
                              `Example: ${config.PREFIX}prefix x  |  ${config.PREFIX}prefix none`,
                    );
                data = check.value;
            } else if (setting === "LOGO") {
                if (!data.startsWith("https://"))
                    return reply(setting + badApply);
            } else if (setting === "OWNER_NUMBER") {
                if (!/^\d{10,15}$/.test(data)) return reply(setting + badApply);
            } else if (setting === "OWNER_REACT_EMOJI") {
                if (!/\p{Emoji}/u.test(data)) return reply(setting + badApply);
            } else if (setting === "TIME_ZONE") {
                if (!moment.tz.zone(data)) return reply(setting + badApply);
            }

            let olddata = await ymd_db.get(tableName, setting);
            if (data === olddata) {
                return reply(`*${await tr("This is already set", lang)} ✔*`);
            }

            await ymd_db.input(tableName, setting, data);
            // Update in-memory config immediately ("" = no-prefix mode)
            config[setting] =
                setting === "PREFIX" ? normalizePrefix(data) : data;
            await reply(
                `*🔁 ${setting.toUpperCase()} UPDATE:*\n\n👨🏻‍🔧 ➠ [ "${data}" ]`,
            );

            await conn.sendMessage(from, {
                react: { text: "✔", key: mek.key },
            });

            if (setting === "LANG" || setting === "CINESUBZ_API_KEY") {
                await reply(restartMg);
                platformAwareRestart();
            } else if (setting === "XVIDEO_DL" && data === "true") {
                await reply(
                    `*${await tr("Please note that PRINCE-MD owners do not assume any responsibility for enabling the 18+ downloader. ‼️", lang)}*`,
                );
            }
        } catch (e) {
            console.error("❌ setenv command error:", e);
            await reply(
                `*${await tr("❌ An error occurred while updating.", lang)}*`,
            );
        }
    },
);

cmd(
    {
        pattern: "botpic",
        alias: ["botimg", "setlogo"],
        react: "🖼️",
        desc: "Set bot logo/picture (URL or reply to image)",
        category: "owner",
        filename: __filename,
    },
    async (conn, mek, m, { from, reply, isOwners, args, q }) => {
        try {
            if (!isOwners) return await reply(ownerMg);

            const quoted = m?.quoted;
            const isQuotedImage = quoted && (
                quoted.mtype?.includes("image") ||
                quoted.type?.includes("image") ||
                quoted.mimetype?.includes("image") ||
                (quoted.message && Object.keys(quoted.message)[0]?.includes("image"))
            );

            if (isQuotedImage) {
                await reply(`*🖼️ Uploading image, please wait...*`);
                const buffer = await quoted.download();
                const type = await fileType.fromBuffer(buffer);
                const ext = type?.ext || 'jpg';
                const tmpPath = `./temp/botpic_${Date.now()}.${ext}`;
                await fs.promises.writeFile(tmpPath, buffer);
                const result = await image2url(tmpPath);
                fs.unlinkSync(tmpPath);
                const url = result?.result?.url;
                if (!url || !isUrl(url)) {
                    return await reply(`*❌ Failed to upload image. Try again or use a URL instead.*`);
                }

                await ymd_db.input(tableName, "ALIVE_LOGO", url);
                config.ALIVE_LOGO = url;
                config.LOGO = url;
                config.CONTEXT_LOGO = url;

                await conn.sendMessage(from, {
                    image: { url: url },
                    caption: `*🖼️ Bot picture updated successfully ✔*\n\n${toSmallCaps("url")}: ${url}`,
                }, { quoted: mek });

                return await conn.sendMessage(from, { react: { text: "✔", key: mek.key } });
            }

            const url = q?.trim();

            if (!url) {
                const currentPic = config.LOGO || "Not set";
                return await reply(
                    `${toBold("🖼️ Bot Picture Settings")}\n\n` +
                    `${toSmallCaps("current")}: ${currentPic}\n\n` +
                    `${toSmallCaps("usage")}:\n` +
                    `• Reply to an image with .setlogo\n` +
                    `• .setlogo <image_url> - Set new bot logo\n` +
                    `• .setlogo default - Reset to default`
                );
            }

            if (["reset", "default", "none"].includes(url.toLowerCase())) {
                await ymd_db.input(tableName, "ALIVE_LOGO", "");
                config.ALIVE_LOGO = "";
                config.LOGO = config.DEFAULT_LOGO || "";
                config.CONTEXT_LOGO = config.DEFAULT_LOGO || "";
                await reply(`*🖼️ Bot picture has been reset to default ✔*`);
                return await conn.sendMessage(from, { react: { text: "✔", key: mek.key } });
            }

            if (!isUrl(url)) {
                return await reply(`*❌ Please provide a valid image URL.*`);
            }

            await ymd_db.input(tableName, "ALIVE_LOGO", url);
            config.ALIVE_LOGO = url;
            config.LOGO = url;
            config.CONTEXT_LOGO = url;

            await conn.sendMessage(from, {
                image: { url: url },
                caption: `*🖼️ Bot picture updated successfully ✔*\n\n${toSmallCaps("url")}: ${url}`,
            }, { quoted: mek });

            await conn.sendMessage(from, { react: { text: "✔", key: mek.key } });
        } catch (e) {
            console.error("❌ botpic command error:", e);
            await reply(`*❌ Failed to set bot picture. Make sure the URL or image is valid.*`);
        }
    },
);

cmd(
    {
        pattern: "set_sudo",
        react: "👨🏻‍🔧",
        dontAddCommandList: true,
        filename: __filename,
    },
    async (conn, mek, m, { from, reply, isOwners, args }) => {
        try {
            if (!isOwners) return await reply(ownerMg);

            const [setting, action, ...valueParts] = args;
            const data = valueParts.join(" ").trim();

            if (!setting || !action || !data) {
                return reply(
                    `⚠️ Usage: ${config.PREFIX}set_sudo <setting> <add/remove> <value>`,
                );
            }

            // Validate data format
            let isValid = false;

            if (setting === "SUDO_NUMBERS" || setting === "BAND_USERS") {
                isValid = /^\d{10,20}@(s\.whatsapp\.net|lid)$/.test(data);
            } else if (setting === "SUDO_GROUPS" || setting === "BAND_GROUPS") {
                isValid = /^\d{10,20}@g\.us$/.test(data);
            }

            if (!isValid)
                return reply(
                    await tr(`*❌ Invalid value format for ${setting}*`, lang),
                );

            // Utility
            const isInList = async () => {
                const getdata = await ymd_db.get(tableName, setting);
                if (!Array.isArray(getdata)) return false;
                return getdata.includes(data);
            };

            let olddata = await ymd_db.get(tableName, setting);
            if (!Array.isArray(olddata)) olddata = [];

            if (action === "add") {
                if (await isInList())
                    return await reply(await tr("*⚠️ Already Exists*", lang));

                olddata.push(data);
                await ymd_db.input(tableName, setting, olddata);
                await reply(`✅ *${data} added to ${setting}*`);
                await conn.sendMessage(from, {
                    react: { text: "✔", key: mek.key },
                });
            } else if (action === "delete") {
                if (!(await isInList()))
                    return await reply(
                        await tr("*⚠️ Not Found in List*", lang),
                    );

                const index = olddata.indexOf(data);
                if (index !== -1) olddata.splice(index, 1);

                await ymd_db.input(tableName, setting, olddata);
                await reply(`✅ *${data} removed from ${setting}*`);
                await conn.sendMessage(from, {
                    react: { text: "✔", key: mek.key },
                });
            } else {
                return await reply(
                    await tr("⚠️ Action must be `add` or `delete`.", lang),
                );
            }
        } catch (e) {
            console.error("❌ set_sudo command error:", e);
            await reply(
                `*${await tr("An error occurred while updating.", lang)}*`,
            );
        }
    },
);

cmd(
    {
        pattern: "setreact",
        react: "⚡",
        alias: ["addreact"],
        desc: "Set a custom react emoji for a JID",
        category: "owner",
        use: "<jid> <emoji>",
        filename: __filename,
    },
    async (conn, mek, m, { from, reply, isOwners, args }) => {
        try {
            if (!isOwners) return reply(ownerMg);

            const [jid, emoji] = args;
            if (!jid || !emoji) {
                return reply(
                    `⚠️ Usage: ${config.PREFIX}setreact <jid> <emoji>`,
                );
            }

            // ✅ allow only @s.whatsapp.net or @lid
            if (!jid.endsWith("@s.whatsapp.net") && !jid.endsWith("@lid")) {
                return await reply(
                    await tr(
                        "❌ Only @s.whatsapp.net or @lid JIDs are allowed.",
                        lang,
                    ),
                );
            }

            // ✅ take only number part before "@"
            const cleanJid = jid.includes("@") ? jid.split("@")[0] : jid;

            let reacts = (await ymd_db.get(tableName, "CUSTOM_REACTS")) || [];

            // Check duplicate
            if (reacts.find((r) => r.jid === cleanJid)) {
                return await reply(
                    await tr(
                        `⚠️ React for *${cleanJid}* already exists.`,
                        lang,
                    ),
                );
            }

            // Save
            reacts.push({ jid: cleanJid, emoji });
            await ymd_db.input(tableName, "CUSTOM_REACTS", reacts);

            await reply(`✅ React for *${cleanJid}* set as *${emoji}*`);
        } catch (e) {
            console.error(e);
            await reply(errorMg);
        }
    },
);

cmd(
    {
        pattern: "removereact",
        react: "🗑️",
        alias: ["delreact", "rmreact"],
        desc: "Remove a saved react for a JID",
        category: "owner",
        use: "removereact <jid>",
        filename: __filename,
    },
    async (conn, mek, m, { from, reply, isOwners, args }) => {
        try {
            if (!isOwners) return reply(ownerMg);

            const [jid] = args;
            if (!jid)
                return reply(`⚠️ Usage: ${config.PREFIX}removereact <jid>`);

            const cleanJid = jid.includes("@") ? jid.split("@")[0] : jid;

            let reacts = (await ymd_db.get(tableName, "CUSTOM_REACTS")) || [];

            const index = reacts.findIndex((r) => r.jid === cleanJid);
            if (index === -1)
                return await reply(
                    await tr(`⚠️ No react found for *${cleanJid}*`, lang),
                );

            reacts.splice(index, 1);
            await ymd_db.input(tableName, "CUSTOM_REACTS", reacts);

            await reply(`✅ React for *${cleanJid}* removed successfully.`);
        } catch (e) {
            console.error(e);
            await reply(errorMg);
        }
    },
);

cmd(
    {
        pattern: "listreact",
        react: "📄",
        alias: ["reacts", "showreact", "reactlist"],
        desc: "List all saved reacts",
        category: "owner",
        use: "listreact",
        filename: __filename,
    },
    async (conn, mek, m, { from, reply, isOwners }) => {
        try {
            if (!isOwners) return reply(ownerMg);

            const reacts = (await ymd_db.get(tableName, "CUSTOM_REACTS")) || [];

            if (!reacts.length)
                return await reply(await tr("⚠️ No reacts found.", lang));

            let text = `📌 *${toSmallCaps("Saved Reacts")}:*\n\n`;
            reacts.forEach((r, i) => {
                text += `${i + 1}. ${toSmallCaps("JID")}: ${r.jid}\n   ${toSmallCaps("Emoji")}: ${r.emoji}\n\n`;
            });

            await reply(text);
        } catch (e) {
            console.error(e);
            await reply(errorMg);
        }
    },
);

cmd(
    {
        pattern: "resetreact",
        react: "♻️",
        alias: ["clearreact", "resetreactions", "reactclear"],
        desc: "Reset all saved reacts",
        category: "owner",
        use: "resetreact",
        filename: __filename,
    },
    async (conn, mek, m, { from, reply, isOwners }) => {
        try {
            if (!isOwners) return reply(ownerMg);

            await ymd_db.input(tableName, "CUSTOM_REACTS", []);

            await reply("♻️ All saved reacts have been reset successfully.");
        } catch (e) {
            console.error(e);
            await reply(errorMg);
        }
    },
);

cmd(
    {
        pattern: "restart",
        react: "🔁",
        desc: "To restart bot",
        category: "owner",
        use: "restart",
        filename: __filename,
    },
    async (conn, mek, m, { reply, isOwners, from }) => {
        try {
            if (!isOwners) return await reply(ownerMg);

            const restartLib = require("../lib/restart");
            // Host check FIRST: one clear reply, no fake "restarting".
            if (restartLib.isBlockedHost(dbData.HOST_NAME)) {
                return await reply(
                    "⚠️ This bot is on Mizta Cloud — restart it from the Mizta Cloud site.",
                );
            }

            // One message, edited to "Back online" after the restart.
            const msg = await conn.sendMessage(
                from,
                { text: "🔁 *Restarting bot...*" },
                { quoted: mek },
            );
            restartLib.writeRestartNotice({
                chatJid: from,
                msgKey: msg.key,
                version: dbData.VERSION || null,
            });
            await restartLib.gracefulClose(conn);
            await restartLib.performRestart({ hostName: dbData.HOST_NAME });
        } catch (e) {
            await conn.sendMessage(from, {
                react: { text: "❌", key: mek.key },
            });
            console.log(e);
            await reply(errorMg);
        }
    },
);

cmd(
    {
        pattern: "resetdb",
        react: "⚠️",
        desc: "Reset database and restart bot.",
        category: "owner",
        use: "resetdb",
        filename: __filename,
    },
    async (conn, mek, m, { reply, isOwners, from, prefix }) => {
        try {
            if (!isOwners) return await reply(ownerMg);

            const warning =
`╭━━━ ${toBold("⚠️ RESET DATABASE")} ━━━╮
┃ ${toSmallCaps("warning")} : This will permanently
┃ wipe ALL saved settings:
┃
┃ • Anti-link / anti-bad groups
┃ • Welcome / goodbye settings
┃ • Custom messages & reacts
┃ • Sudo numbers & banned lists
┃ • Bot name, alive msg, timezone
┃ • Seedr credentials
┃
┃ ${toSmallCaps("action")} : Bot restarts after reset
┃
┃ 1️⃣ Yes, reset everything
┃ 2️⃣ No, cancel
╰━━━━━━━━━━━━━━━━━━━━╯
> Reply with 1 to confirm or 2 to cancel`;

            const numrep = [
                `${prefix}resetdbconfirm`,
                `${prefix}cancelop`,
            ];

            const sentMsg = await conn.sendMessage(from, { text: warning }, { quoted: mek });
            await storenumrepdata({ key: sentMsg.key, numrep, method: "nondecimal" });

        } catch (e) {
            console.error(e);
            await conn.sendMessage(from, { react: { text: "❌", key: mek.key } });
            await reply(errorMg || "❌ Something went wrong!");
        }
    },
);

cmd(
    {
        pattern: "resetdbconfirm",
        desc: "Internal: confirmed DB reset",
        category: "hidden",
        filename: __filename,
    },
    async (conn, mek, m, { reply, isOwners, from }) => {
        try {
            if (!isOwners) return;

            await ymd_db.resetFile(dbData.tableName, "Database Reseted 🔁");
            await reply(dbReset);
            await m.react("✅");

            if (require("../lib/restart").isBlockedHost(dbData.HOST_NAME))
                return await reply(
                    "⚠️ Restart the bot from the Mizta Cloud site to finish the reset.",
                );

            platformAwareRestart(800, dbData.HOST_NAME);
        } catch (e) {
            console.error(e);
            await conn.sendMessage(from, { react: { text: "❌", key: mek.key } });
            await reply(errorMg || "❌ Something went wrong!");
        }
    },
);

cmd(
    {
        pattern: "cancelop",
        desc: "Internal: cancel a pending operation",
        category: "hidden",
        filename: __filename,
    },
    async (conn, mek, m, { reply, isOwners }) => {
        if (!isOwners) return;
        await reply("❌ Operation cancelled.");
        await m.react("❌");
    },
);

cmd(
    {
        pattern: "resetmvdb",
        react: "🗃️",
        desc: "Reset movie database",
        category: "owner",
        use: "resetmvdb",
        filename: __filename,
    },
    async (conn, mek, m, { reply, isOwners, from }) => {
        try {
            if (!isOwners) return await reply(ownerMg);

            await resetMovie(dbReset);
            await m.react("✅");
        } catch (e) {
            console.error(e);
            await conn.sendMessage(from, {
                react: { text: "❌", key: mek.key },
            });
            await reply(errorMg || "❌ Something went wrong!");
        }
    },
);

cmd(
    {
        pattern: "id",
        react: "⚜",
        alias: ["getdeviceid"],
        desc: "Get message id",
        category: "owner",
        use: "id",
        filename: __filename,
    },
    async (conn, mek, m, { from, reply, isOwners }) => {
        try {
            if (!isOwners) return await reply(ownerMg);

            if (!m.quoted) return reply("*Please reply a Message... ℹ️*");
            await reply(m?.quoted?.id);
        } catch (e) {
            await conn.sendMessage(from, {
                react: { text: "❌", key: mek.key },
            });
            console.log(e);
            reply(errorMg);
        }
    },
);

cmd(
    {
        pattern: "vv2",
        react: "👁️",
        alias: ["getvv2", "viewonce2"],
        desc: "View once media extractor (send privately)",
        category: "owner",
        use: "vv2 <reply to view once>",
        filename: __filename,
    },
    async (conn, mek, m, context) => handleViewOnceCommand(conn, mek, context, true),
);

cmd(
    {
        pattern: "vv",
        react: "👁️",
        alias: ["getvv", "viewonce"],
        desc: "View once media extractor",
        category: "owner",
        use: "vv <reply to view once>",
        filename: __filename,
    },
    async (conn, mek, m, context) => handleViewOnceCommand(conn, mek, context, false),
);

cmd(
    {
        pattern: "getpp",
        alias: ["getdp", "pic"],
        desc: "Extract profile pic of mentioned user or number",
        category: "owner",
        use: "getpp @user / .getpp 2376XXXXXXX",
        react: "🖼️",
        filename: __filename,
    },
    async (conn, mek, m, { reply, args, from, isOwners, isGroup }) => {
        try {
            if (!isOwners) return await reply(ownerMg);
            let targetJid;

            if (m.mentionedJid && m.mentionedJid.length > 0) {
                targetJid = m.mentionedJid[0];
            } else if (args[0]) {
                const raw = args[0].replace(/[^0-9]/g, "");
                if (raw.length < 8) return await reply(pfInvalid);
                targetJid = raw + "@s.whatsapp.net";
            } else if (mek.quoted?.sender) {
                targetJid = mek.quoted.sender;
            } else {
                return await reply(pfMention);
            }

            // Resolve LID to real phone JID
            if (targetJid.endsWith("@lid")) {
                let resolved = targetJid;
                try {
                    const jid = await conn.getJidFromLid(targetJid);
                    if (jid) resolved = jid;
                } catch {}

                if (resolved === targetJid) {
                    const senderPn =
                        m.msg?.contextInfo?.senderPn ||
                        mek?.message?.[Object.keys(mek.message || {})[0]]?.contextInfo?.senderPn;
                    if (senderPn && senderPn.includes("@s.whatsapp.net")) resolved = senderPn;
                }

                if (resolved === targetJid && isGroup) {
                    try {
                        const groupMeta = await conn.groupMetadata(from);
                        const participant = groupMeta.participants.find(p => p.id === targetJid || p.lid === targetJid);
                        if (participant && (participant.pn || participant.jid)) {
                            resolved = participant.pn || participant.jid;
                        }
                    } catch {}
                }

                if (resolved === targetJid) {
                    const phone = await resolveJidPhone(conn, targetJid, {
                        groupJid: isGroup ? from : null,
                    });
                    if (phone) resolved = `${phone}@s.whatsapp.net`;
                }

                targetJid = resolved;
            }

            const displayId = targetJid.replace(/@.*$/, "");

            const url = await Promise.race([
                conn.profilePictureUrl(targetJid, "image").catch(() => null),
                new Promise(res => setTimeout(() => res(null), 8000))
            ]);

            if (!url) return await reply(pfNotfound);

            const sent = await conn.sendMessage(from, {
                    image: { url },
                    caption: `🖼️ *Profile picture of:* @${displayId}\n\n${config.FOOTER}`,
                    mentions: [targetJid],
                },
                { quoted: mek },
            );

            await conn.sendMessage(from, { react: { text: "🖼️", key: sent.key } });
        } catch (err) {
            console.log("GETPP Error:", err);
            await reply(pfError);
        }
    },
);

cmd(
    {
        pattern: "getgcpp",
        alias: ["getgrouppic", "gcpic", "grouppic"],
        desc: "Get the current group's profile picture",
        category: "group",
        use: ".getgcpp",
        react: "🖼️",
        filename: __filename,
    },
    async (conn, mek, m, { reply, from, isOwners, isGroup }) => {
        try {
            if (!isOwners) return await reply(ownerMg);
            if (!isGroup) return await reply("❌ This command can only be used in a group!");

            const url = await Promise.race([
                conn.profilePictureUrl(from, "image").catch(() => null),
                new Promise(res => setTimeout(() => res(null), 8000))
            ]);

            if (!url) return await reply("❌ This group has no profile picture set.");

            const sent = await conn.sendMessage(from, {
                    image: { url },
                    caption: `🖼️ *Group Profile Picture*\n\n${config.FOOTER}`,
                },
                { quoted: mek },
            );

            await conn.sendMessage(from, { react: { text: "🖼️", key: sent.key } });
        } catch (err) {
            console.log("GETGCPP Error:", err);
            await reply(pfError);
        }
    },
);

cmd(
    {
        pattern: "whois",
        alias: ["profile"],
        react: "👀",
        desc: "Get someone's full profile details",
        category: "owner",
        use: "Reply to a user's message with .whois",
        filename: __filename,
    },
    async (conn, mek, m, { from, reply, isOwners, isGroup }) => {
        try {
            if (!isOwners) return await reply(ownerMg);

            if (!m.quoted) {
                return await reply("❌ Please reply to a user's message!");
            }

            let targetUser = m.quoted.sender;
            let realJid = targetUser;

            if (targetUser.endsWith("@lid")) {
                try {
                    const jid = await conn.getJidFromLid(targetUser);
                    if (jid) realJid = jid;
                } catch {}

                if (realJid === targetUser) {
                    const senderPn =
                        m.msg?.contextInfo?.senderPn ||
                        mek?.message?.[Object.keys(mek.message || {})[0]]
                            ?.contextInfo?.senderPn;
                    if (senderPn && senderPn.includes("@s.whatsapp.net")) {
                        realJid = senderPn;
                    }
                }

                if (realJid === targetUser && isGroup) {
                    try {
                        const groupMeta = await conn.groupMetadata(from);
                        const participant = groupMeta.participants.find(
                            (p) => p.id === targetUser || p.lid === targetUser,
                        );
                        if (
                            participant &&
                            (participant.pn || participant.jid)
                        ) {
                            realJid = participant.pn || participant.jid;
                        }
                    } catch {}
                }

                if (realJid === targetUser) {
                    const phone = await resolveJidPhone(conn, targetUser, {
                        groupJid: isGroup ? from : null,
                    });
                    if (phone) realJid = `${phone}@s.whatsapp.net`;
                }

                if (realJid === targetUser && !isGroup) {
                    if (from.includes("@s.whatsapp.net")) {
                        realJid = from;
                    }
                }
            }

            const number = realJid
                .replace(/@s\.whatsapp\.net$/, "")
                .replace(/@lid$/, "")
                .split(":")[0];
            const mentionJid = realJid.endsWith("@lid")
                ? realJid
                : number.match(/^\d+$/)
                  ? `${number}@s.whatsapp.net`
                  : realJid;

            let profilePictureUrl;
            try {
                profilePictureUrl = await conn.profilePictureUrl(
                    targetUser,
                    "image",
                );
            } catch {
                try {
                    profilePictureUrl = await conn.profilePictureUrl(
                        mentionJid,
                        "image",
                    );
                } catch {
                    profilePictureUrl =
                        "https://telegra.ph/file/9521e9ee2fdbd0d6f4f1c.jpg";
                }
            }

            let statusText = "Not Found";
            let formattedDate = "Not Available";
            try {
                let statusData = null;
                try {
                    statusData = await conn.fetchStatus(targetUser);
                } catch {}
                if (
                    (!statusData || !statusData.length) &&
                    mentionJid !== targetUser
                ) {
                    try {
                        statusData = await conn.fetchStatus(mentionJid);
                    } catch {}
                }
                if (
                    statusData &&
                    statusData.length > 0 &&
                    statusData[0].status
                ) {
                    statusText = statusData[0].status.status || "Not Found";
                    const rawSetAt = statusData[0].status.setAt;
                    if (rawSetAt) {
                        const ts =
                            rawSetAt instanceof Date
                                ? rawSetAt.getTime()
                                : typeof rawSetAt === "number"
                                  ? rawSetAt < 1e12
                                      ? rawSetAt * 1000
                                      : rawSetAt
                                  : new Date(rawSetAt).getTime();
                        formattedDate = moment(ts)
                            .tz(config.TIME_ZONE || "Africa/douala")
                            .format("dddd, MMMM Do YYYY, h:mm A z");
                    }
                }
            } catch {}

            await conn.sendMessage(from, {
                    image: { url: profilePictureUrl },
                    caption:
                        `*👤 User Profile Information*\n\n` +
                        `*• Name:* @${number}\n` +
                        `*• Number:* ${number}\n` +
                        `*• About:* ${statusText}\n` +
                        `*• Last Updated:* ${formattedDate}\n\n` +
                        `_${config.FOOTER}_`,
                    contextInfo: {
                        mentionedJid: [mentionJid],
                    },
                },
                { quoted: mek },
            );

            await conn.sendMessage(from, {
                react: { text: "✅", key: mek.key },
            });
        } catch (error) {
            console.error("Error in whois command:", error);
            await reply(
                `❌ An error occurred while fetching profile information.\nError: ${error.message}`,
            );
        }
    },
);

cmd(
    {
        pattern: "privacysettings",
        alias: ["privacy", "myprivacy"],
        react: "🔐",
        desc: "Shows bot's current WhatsApp privacy settings",
        category: "owner",
        use: "privacysettings",
        filename: __filename,
    },
    async (conn, mek, m, { from, isOwners, reply, botNumber2 }) => {
        try {
            if (!isOwners) return await reply(ownerMg);
            const {
                readreceipts,
                profile,
                status,
                online,
                last,
                groupadd,
                calladd,
            } = await conn.fetchPrivacySettings(true);

            const privacyText = `
Current Privacy Settings

➠ Name          : ${conn.user.name}
➠ Online        : ${online}
➠ Profile Pic   : ${profile}
➠ Last Seen     : ${last}
➠ Read Receipts : ${readreceipts}
➠ Group Add     : ${groupadd}
➠ Status        : ${status}
➠ Call Add      : ${calladd}
`;

            const avatar = await conn
                .profilePictureUrl(botNumber2, "image")
                .catch(() => "https://files.catbox.moe/y51vgu.jpg");

            await conn.sendMessage(from, {
                    image: { url: avatar },
                    caption: privacyText,
                },
                { quoted: mek },
            );
        } catch (e) {
            console.error(e);
            await reply(errorMg);
        }
    },
);

cmd(
    {
        pattern: "block",
        alias: ["bye"],
        react: "🚫",
        desc: "Block a user",
        category: "owner",
        use: "block <@tag | number | reply>",
        filename: __filename,
    },
    async (conn, mek, m, { args, isOwners, reply, isGroup, from }) => {
        if (!isOwners) return await reply(ownerMg);

        let userToBlock;

        if (!isGroup) {
            userToBlock = from;
        } else if (m.quoted) {
            userToBlock = m.quoted.sender;
        } else if (args[0]) {
            userToBlock = args[0].replace(/[^0-9]/g, "") + "@s.whatsapp.net";
        } else {
            return await reply("⚠️ Tag, reply or provide a number to block.");
        }

        try {
            await conn.updateBlockStatus(userToBlock, "block");
            const blockedNumber =
                (await resolveJidPhone(conn, userToBlock, { groupJid: isGroup ? from : null })) ||
                userToBlock.split("@")[0];
            await reply(`✅ Blocked: @${blockedNumber}`, {
                mentions: [userToBlock],
            });
        } catch (e) {
            console.error(e);
            await reply(errorMg);
        }
    },
);

cmd(
    {
        pattern: "unblock",
        alias: ["unblocks"],
        react: "🛑",
        desc: "Unblock a user",
        category: "owner",
        use: "unblock <@tag | number | reply>",
        filename: __filename,
    },
    async (conn, mek, m, { args, isOwners, reply, isGroup, from }) => {
        if (!isOwners) return await reply(ownerMg);

        let userToUnblock;

        if (!isGroup) {
            userToUnblock = from;
        } else if (m.quoted) {
            userToUnblock = m.quoted.sender;
        } else if (args[0]) {
            userToUnblock = args[0].replace(/[^0-9]/g, "") + "@s.whatsapp.net";
        } else {
            return await reply("⚠️ Tag, reply or provide a number to unblock.");
        }

        try {
            await conn.updateBlockStatus(userToUnblock, "unblock");
            const unblockedNumber =
                (await resolveJidPhone(conn, userToUnblock, { groupJid: isGroup ? from : null })) ||
                userToUnblock.split("@")[0];
            await reply(`✅ Unblocked: @${unblockedNumber}`, {
                mentions: [userToUnblock],
            });
        } catch (e) {
            console.error(e);
            await reply(errorMg);
        }
    },
);

cmd(
    {
        pattern: "rename",
        react: "⏭️",
        alias: ["r", "rn", "chang", "ussamu", "tarahawennaepa"],
        desc: "Change file name and caption",
        category: "other",
        use: "rename <filename> [caption]",
        filename: __filename,
    },
    async (
        conn,
        mek,
        m,
        {
            from,
            l,
            isDev,
            quoted,
            body,
            isCmd,
            command,
            args,
            q,
            isGroup,
            sender,
            senderNumber,
            botNumber2,
            botNumber,
            pushname,
            isMe,
            isOwners,
            groupMetadata,
            groupName,
            participants,
            groupAdmins,
            isBotAdmins,
            isAdmins,
            reply,
        },
    ) => {
        try {
            if (!isOwners) return await reply(ownerMg);
            if (!q || q.trim() === "") {
                return reply(
                    "*Please provide a filename*\n\nUsage: .rename <filename> [caption]\nExample: .rename movie.mp4\nExample: .rename movie.mp4 My favorite movie",
                );
            }

            let chat = m.chat;
            let filename, caption;

            const firstSpaceIndex = q.indexOf(" ");
            if (firstSpaceIndex === -1) {
                filename = q.trim();
                caption = config.FOOTER || "";
            } else {
                filename = q.substring(0, firstSpaceIndex).trim();
                const userCaption = q.substring(firstSpaceIndex + 1).trim();
                caption = userCaption
                    ? userCaption + `\n\n${config.FOOTER}`
                    : config.FOOTER || "";
            }

            // --- Document Message Path Extraction & Validation ---
            let documentMessage =
                mek?.quoted?.documentWithCaptionMessage?.message
                    ?.documentMessage ||
                mek?.quoted?.documentMessage ||
                mek?.quoted?.ephemeralMessage?.message?.documentMessage;

            if (!documentMessage) {
                return reply("*Please Reply to a Document Message..❗*");
            }

            // --- Core Logic for MIME Type Change ---
            const lastDotIndex = filename.lastIndexOf(".");
            let newMimeType = null;

            // . එකක් තිබේ නම් සහ එය අවසාන අකුර නොවේ නම් extension එක ගනියි
            if (lastDotIndex > 0 && lastDotIndex < filename.length - 1) {
                const extension = filename
                    .substring(lastDotIndex)
                    .toLowerCase();
                newMimeType = getMimeTypeFromExtension(extension);
            }

            // 1. Update the document's filename and caption
            documentMessage.fileName = filename;
            documentMessage.caption = caption;

            // 2. Update the document's MIME type if a valid one was found
            if (newMimeType) {
                documentMessage.mimetype = newMimeType;
            }
            // Note: නව MIME Type එකක් හඳුනා නොගත්තොත්, පරණ MIME Type එක එලෙසම තිබේ.

            // --- Prepare and Forward Message ---

            let message = {};
            message.key = {
                remoteJid: chat,
                fromMe: true,
                // ID එක නිවැරදිව ලබා ගැනීමට paths දෙකම පරීක්ෂා කරයි
                id: mek.quoted?.fakeObj?.key?.id || mek.quoted?.key?.id,
                participant: botNumber2,
            };

            // යාවත්කාලීන කළ documentMessage එක නැවත quoted message structure එකට ඇතුළත් කරයි
            if (mek?.quoted?.documentWithCaptionMessage) {
                mek.quoted.documentWithCaptionMessage.message.documentMessage =
                    documentMessage;
            } else if (mek?.quoted?.ephemeralMessage?.message) {
                mek.quoted.ephemeralMessage.message.documentMessage =
                    documentMessage;
            } else {
                mek.quoted.documentMessage = documentMessage;
            }

            message.message = mek.quoted;

            // Send the modified message
            await conn.forwardMessage(chat, message, false);
            await reply(
                `✅ Document successfully renamed and forwarded to ${chat}!`,
            );
        } catch (e) {
            console.error("Error in rename command:", e);
            await reply(`An error occurred: ${e.message || e}`);
        }
    },
);

cmd(
    {
        pattern: "forward",
        react: "⏭️",
        alias: ["f", "share", "sendfile"],
        desc: "Forward quoted media/message to given JID(s)",
        category: "owner",
        use: "forward <jid or jid1,jid2,...>",
        filename: __filename,
    },
    async (conn, mek, m, { from, q, isOwners, reply }) => {
        // Deep-strip null values — protobuf crashes on null strings but skips undefined
        const stripNulls = (v) => {
            if (v === null || v === undefined) return undefined;
            if (Buffer.isBuffer(v) || v instanceof Uint8Array) return v;
            if (typeof v !== 'object') return v;
            const out = {};
            for (const [k, val] of Object.entries(v)) {
                const c = stripNulls(val);
                if (c !== undefined) out[k] = c;
            }
            return out;
        };

        try {
            if (!isOwners) return await reply(ownerMg);
            if (!m.quoted)
                return await reply(
                    "*Please reply to a file or message to forward.* ❓",
                );

            const sendList = [];

            // Get quoted message type
            const qMsgType = m.quoted.type;
            const isImage = qMsgType === "imageMessage";
            const isVideo = qMsgType === "videoMessage";

            // Prepare target list
            let targets = [];
            if (!q) {
                targets.push(from);
            } else if (q.includes(",")) {
                targets = q.split(",").map((j) => j.trim());
            } else {
                targets.push(q.trim());
            }

            // Forward to each target
            for (let jid of targets) {
                if (isImage) {
                    await conn.sendMessage(jid, {
                        image: await m.quoted.download(),
                        caption: m.quoted.imageMessage?.caption || "",
                    });
                } else if (isVideo) {
                    await conn.sendMessage(jid, {
                        video: await m.quoted.download(),
                        caption: m.quoted.videoMessage?.caption || "",
                    });
                } else {
                    const cleanMsg = {
                        key: m.quoted.fakeObj.key,
                        message: stripNulls(m.quoted.fakeObj.message),
                    };
                    await conn.forwardMessage(jid, cleanMsg, false);
                }
                sendList.push(jid);
            }

            // React & reply
            await conn.sendMessage(from, {
                react: { text: "✔", key: mek.key },
            });
            await reply(
                `*✅ File sent to:*\n${sendList.map((x) => `• ${x}`).join("\n")}`,
            );
        } catch (e) {
            await conn.sendMessage(from, {
                react: { text: "❌", key: mek.key },
            });
            await reply(errorMg);
            console.error(e);
        }
    },
);

cmd(
    {
        pattern: "update",
        react: "🔁",
        desc: "Update bot (skips if already on latest commit; .update force to redo)",
        category: "owner",
        use: "update [force]",
        filename: __filename,
    },
    async (conn, mek, m, { from, reply, isOwners, userName, repoName, q }) => {
        try {
            if (!isOwners) return await reply(ownerMg);

            const force = /^(force|f)$/i.test((q || "").trim());
            const rootPath = path.resolve(__dirname, "..");

            // Latest commit + release version from the update repo.
            const [latestCommit, releaseVersion] = await Promise.all([
                updateState.fetchLatestCommit(userName, repoName),
                updateState.fetchReleaseVersion(userName, repoName),
            ]);
            const latest = {
                commit: latestCommit?.commit || null,
                version: releaseVersion || null,
            };

            if (!latest.commit && !latest.version) {
                return await reply(
                    "❌ *Update check failed*\n\n" +
                    "Could not reach the update server.\n" +
                    "Nothing was changed. Try again later.",
                );
            }

            // Installed commit: local state file and/or the copy mirrored
            // in the database config (the DB copy is the one that survives
            // ephemeral-filesystem hosts wiping the local file on restart).
            const saved = updateState.resolveSaved(
                updateState.readState(rootPath),
                config,
            );
            const dbTable = dbData.tableName || tableName;

            const decision = updateState.decideUpdate(saved, latest, force);
            if (decision.action === "up-to-date") {
                // Self-heal whichever copy is missing/stale so the next
                // check still says up to date after a restart/redeploy.
                if (latest.commit && (config.UPDATE_COMMIT !== latest.commit || saved?.source !== "local")) {
                    await updateState.recordInstalled(latest, rootPath, ymd_db, dbTable)
                        .catch(() => {});
                }
                const when = saved?.updatedAt
                    ? `\n📅 Updated: ${String(saved.updatedAt).slice(0, 10)}`
                    : "";
                return await reply(
                    "✅ *Already up to date*\n\n" +
                    `🔖 Commit: ${updateState.shortSha(latest.commit || saved?.commit)}\n` +
                    `📦 Version: ${latest.version || saved?.version || dbData.VERSION || "?"}` +
                    when +
                    "\n\nNo new update. Use *.update force* to reinstall anyway.",
                );
            }

            // State missing/stale but files already at latest (fresh deploy
            // or redeploy downloaded the newest core, ephemeral restart
            // wiped the state file): record the commit, do not reinstall.
            if (!force && latest.commit) {
                const installed = await safeUpdate.verifyInstalledFiles({
                    user: userName, repo: repoName,
                    commit: latest.commit, rootDir: rootPath,
                }).catch(() => null);
                if (installed?.match) {
                    const recorded = await updateState.recordInstalled(
                        latest, rootPath, ymd_db, dbTable,
                    ).catch(() => null);
                    return await reply(
                        "✅ *Already up to date*\n\n" +
                        `🔖 Commit: ${updateState.shortSha(latest.commit)}\n` +
                        `📦 Version: ${latest.version || dbData.VERSION || "?"}\n\n` +
                        "Installed files already match the latest commit" +
                        (recorded?.dbSaved
                            ? "; commit saved to the database."
                            : "; commit recorded locally (database save failed, will retry on startup).") +
                        "\nNo reinstall needed. Use *.update force* to reinstall anyway.",
                    );
                }
            }

            const msg = await conn.sendMessage(from, {
                text:
                    "🔁 *Updating bot...*\n\n" +
                    `🔖 ${updateState.shortSha(saved?.commit)} ➜ ${updateState.shortSha(latest.commit)}\n` +
                    `📦 Version: ${latest.version || "?"}\n\n` +
                    "⬇️ Downloading new files first.\n" +
                    "Nothing is deleted until every file is verified.",
            }, { quoted: mek });
            // Progress edits are best-effort: a failed edit must never
            // abort (or worse, half-finish) an update.
            const progress = (text) => {
                conn.sendMessage(from, { text, edit: msg.key }).catch(() => {});
            };

            // Download + verify + backup + swap. On any failure this
            // throws with the specific reason and the running core is
            // untouched, so we simply do not restart.
            const result = await safeUpdate.performSafeUpdate({
                user: userName,
                repo: repoName,
                commit: latest.commit,
                rootDir: rootPath,
                onProgress: progress,
            });

            // Record what was installed NOW, in the database too, before
            // restarting: on ephemeral-filesystem hosts the restart wipes
            // the local state/pending files, so saving only after restart
            // meant the commit was never saved and every .update
            // reinstalled. Startup promotion remains as a backup path.
            const recorded = await updateState.recordInstalled(
                latest, rootPath, ymd_db, dbTable,
            ).catch((e) => {
                console.log("update state save failed:", e?.message);
                return null;
            });
            if (latest.commit && !recorded?.dbSaved) {
                console.log("⚠️ Update commit could not be saved to the database; startup will retry.");
            }

            progress(
                `✅ *Update installed* (${result.files} files)\n\n` +
                "Previous version kept in .prince-backup.\n" +
                restartMg,
            );
            await sleep(1000);
            platformAwareRestart();
        } catch (error) {
            console.error("❌ Update failed:", error);
            await conn.sendMessage(from, {
                text:
                    "❌ *Update failed*\n\n" +
                    `Reason: ${safeUpdate.describeError(error)}\n\n` +
                    "Your current version was not changed and the bot was not restarted. " +
                    "Try again later; if it keeps failing, send this reason to the developer.",
            }, { quoted: mek }).catch(() => {});
        }
    },
);

cmd(
    {
        pattern: "movie_setup",
        react: "🧩",
        alias: ["movieset", "moviealive", "exmovie"],
        desc: "Show Movie details variable keys.",
        category: "owner",
        use: "movie_setup",
        filename: __filename,
    },
    async (conn, mek, m, { from, prefix, pushname, reply, isOwners }) => {
        try {
            if (!isOwners) return await reply(ownerMg);

            const keysList = [
                "`${movieTitle}` - Movie title",
                "`${movieReleasedate}` - Release date",
                "`${movieCountry}` - Country",
                "`${movieRuntime}` - Runtime",
                "`${movieCategories}` - Categories",
                "`${movieImdbRate}` - IMDb rating",
                "`${movieDirector}` - Director",
                "`${movieCast}` - Main cast",
            ];

            const msgText =
                `Movie Details Keys Guide

You can use the following variables in your MOVIE_DETAILS_CARD:

` +
                keysList.map((k) => "➠ " + k).join("\n") +
                `

Example:
➠ Title       : ${movieTitle}
➠ Released    : ${movieReleasedate}
➠ Country     : ${movieCountry}
➠ Duration    : ${movieRuntime}
➠ Genre       : ${movieCategories}
➠ IMDb Rating : ${movieImdbRate}
➠ Directed By : ${movieDirector}
➠ Cast        : ${movieCast}

➠ After setting the message, use ${prefix}setenv to apply changes.
`;

            const sentMsg = await conn.sendMessage(from, {
                    text: msgText,
                },
                { quoted: mek },
            );
        } catch (e) {
            console.log(e);
            await reply(errorMg);
        }
    },
);

cmd(
    {
        pattern: "episode_setup",
        react: "🧩",
        alias: ["episodeset", "epset", "ep_setup"],
        desc: "Show Episode details variable keys.",
        category: "owner",
        use: "episode_setup",
        filename: __filename,
    },
    async (conn, mek, m, { from, prefix, pushname, reply, isOwners }) => {
        try {
            if (!isOwners) return await reply(ownerMg);

            const keysList = [
                "`${epTitle}` -  Episode Title",
                "`${epOriginalTitle}` - Episode Original Title",
                "`${epReleasedate}` - Episode Release Date",
                "`${epUrl}` - Episode Url",
            ];

            const msgText =
                `Episode Details Keys Guide

You can use the following variables in your EPISODE_DETAILS_CARD:

` +
                keysList.map((k) => "➠ " + k).join("\n") +
                `

Example:

➠ ${epOriginalTitle}
➠ Episode Title : ${epTitle}
➠ Release Date  : ${epReleasedate}
➠ Watch Now     : ${epUrl}

➠ After setting the message, use ${prefix}setenv to apply changes.
`;
            const sentMsg = await conn.sendMessage(from, {
                    text: msgText,
                },
                { quoted: mek },
            );
        } catch (e) {
            console.log(e);
            await reply(errorMg);
        }
    },
);

cmd(
    {
        pattern: "allgroup",
        alias: ["allgroups", "mygroups", "listgroup", "grouplist"],
        desc: "List all groups the bot is in",
        category: "owner",
        use: ".allgroup",
        filename: __filename,
    },
    async (conn, mek, m, { reply, isOwners }) => {
        try {
            if (!isOwners)
                return reply("❌ Only bot owner can use this command.");

            const myGroups = await getMyGroupDetails(conn);

            if (myGroups.length === 0)
                return reply("🤖 I'm not in any groups.");

            let groupList = `📄 *Bot is in ${myGroups.length} groups:*\n\n`;

            myGroups.forEach((g, i) => {
                groupList += `${i + 1}. *${g.name}*\n📍 ${g.jid}\n\n`;
            });

            return reply(groupList.trim());
        } catch (e) {
            console.error(e);
            reply("❌ Error occurred while fetching group list.");
        }
    },
);

cmd(
    {
        pattern: "prefix",
        desc: "Change command prefix (or none for no prefix)",
        category: "owner",
        react: "⌨️",
        use: ".prefix <symbol> | .prefix none",
        filename: __filename,
    },
    async (conn, mek, m, { reply, isOwners, q, prefix }) => {
        try {
            if (!isOwners) return reply(ownerMg);
            const input = (q || "").trim();
            const current = displayPrefix(config.PREFIX);
            if (!input) {
                return reply(
                    `*Prefix:* ${current}\n\n` +
                    `Usage:\n` +
                    `${prefix}prefix , - use ,play\n` +
                    `${prefix}prefix none - just say play\n` +
                    `${prefix}prefix . - back to dot\n\n` +
                    (current === "none"
                        ? `Dot commands do not trigger in none mode.`
                        : `Recovery: .prefix always works.`),
                );
            }
            const check = validatePrefix(input);
            if (!check.ok) {
                if (check.error === "reserved") {
                    return reply(
                        "⛔ You cannot use ] as prefix.\n" +
                        "It is reserved for developers.",
                    );
                }
                return reply(
                    "⚠️ Prefix must be 1-3 characters or none.\n" +
                    "Letters, numbers 0-9 and special characters are allowed.\n" +
                    `Example: ${prefix}prefix x  |  ${prefix}prefix 9  |  ${prefix}prefix !  |  ${prefix}prefix none`,
                );
            }
            await ymd_db.input(tableName, "PREFIX", check.value);
            config.PREFIX = normalizePrefix(check.value);
            if (check.value === "none") {
                return reply(
                    "✅ *No-prefix mode ON*\n\n" +
                    "Just say: play faded\n" +
                    "Dot commands will not trigger.\n" +
                    "Change back: prefix .",
                );
            }
            return reply(
                `✅ *Prefix updated:* ${check.value}\n\n` +
                `Example: ${check.value}play faded\n` +
                `Recovery: .prefix always works.`,
            );
        } catch (e) {
            console.error(e);
            await reply(errorMg, "❌");
        }
    },
);

cmd(
    {
        pattern: "setname",
        desc: "Change bot name",
        category: "owner",
        react: "🦹‍♀️",
        use: ".setname <name> | .setname default",
        filename: __filename,
    },
    async (conn, mek, m, { reply, isOwners, q, prefix }) => {
        try {
            if (!isOwners) return reply(ownerMg);
            const name = (q || "").trim();
            if (!name) {
                const current =
                    config.BOT_NAME && config.BOT_NAME !== "default"
                        ? config.BOT_NAME
                        : "PRINCE-MDX (default)";
                return reply(
                    `*Bot name:* ${current}\n\n` +
                    `Usage:\n` +
                    `${prefix}setname <name> - set bot name\n` +
                    `${prefix}setname default - reset`,
                );
            }
            const isReset = name.toLowerCase() === "default";
            const value = isReset ? "default" : name.slice(0, 60);
            await ymd_db.input(tableName, "BOT_NAME", value);
            config.BOT_NAME = value;
            // Also update the WhatsApp profile name, best effort
            try {
                await conn.updateProfileName(isReset ? "PRINCE-MDX" : value);
            } catch (e) {
                console.log("setname profile update failed:", e?.message);
            }
            reply(
                isReset
                    ? "✅ Bot name reset to default: *PRINCE-MDX*"
                    : `✅ Bot name updated to: *${value}*`,
            );
        } catch (e) {
            console.error(e);
            await reply(errorMg, "❌");
        }
    },
);

cmd(
    {
        pattern: "setownername",
        desc: "Change owner name",
        category: "owner",
        react: "👑",
        use: ".setownername <name> | .setownername default",
        filename: __filename,
    },
    async (conn, mek, m, { reply, isOwners, q, prefix }) => {
        try {
            if (!isOwners) return reply(ownerMg);
            const name = (q || "").trim();
            if (!name) {
                return reply(
                    `*Owner name:* ${config.OWNER_NAME || "PRINCE"}\n\n` +
                    `Usage:\n` +
                    `${prefix}setownername <name> - set owner name\n` +
                    `${prefix}setownername default - reset`,
                );
            }
            const isReset = name.toLowerCase() === "default";
            const value = isReset ? "PRINCE" : name.slice(0, 60);
            await ymd_db.input(tableName, "OWNER_NAME", value);
            config.OWNER_NAME = value;
            reply(`✅ Owner name updated to: *${value}*`);
        } catch (e) {
            console.error(e);
            await reply(errorMg, "❌");
        }
    },
);

cmd(
    {
        pattern: "setownernumber",
        desc: "Change owner number",
        category: "owner",
        react: "📱",
        use: ".setownernumber <number>",
        filename: __filename,
    },
    async (conn, mek, m, { reply, isOwners, q, prefix }) => {
        try {
            if (!isOwners) return reply(ownerMg);
            const input = (q || "").trim();
            if (!input) {
                return reply(
                    `*Owner number:* ${config.OWNER_NUMBER || "not set"}\n\n` +
                    `Usage:\n` +
                    `${prefix}setownernumber 2376xxxxxxx`,
                );
            }
            const digits = input.replace(/[+\s-]/g, "");
            if (!/^\d{7,15}$/.test(digits)) {
                return reply(
                    "⚠️ Invalid number. Use 7-15 digits with country code.\n" +
                    `Example: ${prefix}setownernumber 2376xxxxxxx`,
                );
            }
            await ymd_db.input(tableName, "OWNER_NUMBER", digits);
            config.OWNER_NUMBER = digits;
            reply(`✅ Owner number updated to: *${digits}*`);
        } catch (e) {
            console.error(e);
            await reply(errorMg, "❌");
        }
    },
);

cmd(
    {
        pattern: "settimezone",
        desc: "Change bot time zone",
        category: "owner",
        react: "🕐",
        use: ".settimezone <zone> | .settimezone default",
        filename: __filename,
    },
    async (conn, mek, m, { reply, isOwners, q, prefix }) => {
        try {
            if (!isOwners) return reply(ownerMg);
            const input = (q || "").trim();
            if (!input) {
                return reply(
                    `*Time zone:* ${config.TIME_ZONE || "Africa/Douala"}\n\n` +
                    `Usage:\n` +
                    `${prefix}settimezone Africa/Douala\n` +
                    `${prefix}settimezone UTC\n` +
                    `${prefix}settimezone default - reset`,
                );
            }
            let zone = input;
            if (input.toLowerCase() === "default") {
                zone = "Africa/Douala";
            } else {
                try {
                    zone = new Intl.DateTimeFormat(undefined, {
                        timeZone: input,
                    }).resolvedOptions().timeZone;
                } catch (e) {
                    return reply(
                        "⚠️ Invalid time zone.\n" +
                        `Examples: ${prefix}settimezone Africa/Douala | ${prefix}settimezone UTC`,
                    );
                }
            }
            await ymd_db.input(tableName, "TIME_ZONE", zone);
            config.TIME_ZONE = zone;
            reply(`✅ Time zone updated to: *${zone}*`);
        } catch (e) {
            console.error(e);
            await reply(errorMg, "❌");
        }
    },
);

cmd(
    {
        pattern: "setabout",
        desc: "Change bot about",
        category: "owner",
        react: "💫",
        use: ".setabout NewAbout",
        filename: __filename,
    },
    async (conn, mek, m, { reply, isOwners, q }) => {
        try {
            if (!isOwners) return reply(ownetMg);
            if (!q)
                return reply(
                    "❗ Please provide about text.\nExample: .setabout Powerd By Dark",
                );

            await conn.updateProfileStatus(q);
            reply("✅ Bot about updated successfully!");
        } catch (e) {
            console.error(e);
            await reply(errorMg, "❌");
        }
    },
);

cmd(
    {
        pattern: "setpp",
        alias: ["pp", "botpp"],
        desc: "Change bot profile picture",
        react: "🔮",
        category: "owner",
        use: ".setpp (reply to image)",
        filename: __filename,
    },
    async (conn, mek, m, { reply, isOwners }) => {
        try {
            if (!isOwners) return reply(ownerMg);
            if (!m.quoted || m.quoted.type !== "imageMessage")
                return reply("*Please reply to an image!*");

            let img = await m.quoted.download();
            await conn.updateProfilePicture(conn.user.id, img);

            await reply(await tr("✅ Bot profile picture updated!", lang));
        } catch (e) {
            console.error(e);
            await reply(errorMg, "❌");
        }
    },
);

cmd(
    {
        pattern: "gcpp",
        alias: ["setgcpp", "gcfullpp", "fullgcpp", "grouppp"],
        desc: "Set group profile picture (full image, no crop)",
        react: "🔮",
        category: "group",
        use: ".gcpp (reply to image)",
        filename: __filename,
    },
    async (conn, mek, m, { from, reply, isGroup, isAdmins, isBotAdmins }) => {
        try {
            if (!isGroup)
                return reply("*This command can only be used in groups!*");
            if (!isAdmins) return reply("*Admin only command!*");
            if (!isBotAdmins)
                return reply(
                    "*I need to be an admin to update the group picture!*",
                );
            if (!m.quoted || m.quoted.type !== "imageMessage")
                return reply("*Please reply to an image!*");

            const buffer = await m.quoted.download();
            const sharp = require("sharp");

            const resized = await sharp(buffer)
                .resize(720, 720, {
                    fit: "contain",
                    background: { r: 0, g: 0, b: 0, alpha: 1 },
                })
                .jpeg()
                .toBuffer();

            await conn.updateProfilePicture(from, resized);
            await reply("✅ Group profile picture updated successfully!");
        } catch (e) {
            console.error("Error updating group profile picture:", e);
            if (
                e.message?.includes("not-authorized") ||
                e.message?.includes("forbidden")
            ) {
                await reply(
                    "*I need to be an admin to update the group picture!*",
                );
            } else {
                await reply(
                    `❌ Failed to update group profile picture: ${e.message}`,
                );
            }
        }
    },
);

cmd(
    {
        pattern: "getgcpp",
        alias: ["gcpic", "grouppic", "groupicon"],
        desc: "Get the group's profile picture",
        react: "📸",
        category: "group",
        use: ".getgcpp",
        filename: __filename,
    },
    async (conn, mek, m, { from, reply, isGroup, pushname }) => {
        try {
            if (!isGroup)
                return reply("*This command can only be used in groups!*");

            let ppUrl;
            try {
                ppUrl = await conn.profilePictureUrl(from, "image");
            } catch {
                return reply("*This group has no profile picture!*");
            }

            const metadata = await conn.groupMetadata(from).catch(() => null);
            const groupName = metadata?.subject || "Unknown Group";

            await conn.sendMessage(from, {
                    image: { url: ppUrl },
                    caption: `📸 *${groupName}*\n\n_Group profile picture_`,
                },
                { quoted: mek },
            );
        } catch (e) {
            console.error("Error getting group profile picture:", e);
            await reply(`❌ ${e.message}`);
        }
    },
);

cmd(
    {
        pattern: "setautoreply",
        react: "💾",
        alias: ["setreply", "addreply"],
        desc: "Set an auto-reply trigger and its response.",
        category: "owner",
        use: "setautoreply <trigger>➕<response>",
        filename: __filename,
    },
    async (
        conn,
        mek,
        m,
        { from, args, reply, prefix, q, senderNumber, isOwners, client },
    ) => {
        if (!isOwners) return reply(ownerMg);

        try {
            let [trigger, response] = q.split("➕");

            if (!trigger || !response) {
                return reply(
                    "⚠ *Usage:* `setautoreply <trigger>➕<response>`",
                );
            }

            trigger = trigger.trim().toUpperCase();
            response = response.trim();

            await auto_rep.saveAutoReply(trigger, response);
            await reply(
                `✅ *Auto-reply saved!*\n\n📌 *Trigger:* ${trigger}\n💬 *Response:* ${response}`,
            );
            await m.react("💾");
        } catch (error) {
            console.error("❌ Error in setautoreply:", error);
            await reply(`❌ Error: ${error.message}`);
        }
    },
);

cmd(
    {
        pattern: "delautoreply",
        react: "🚮",
        alias: ["delreply", "delreply"],
        desc: "Delete a specific auto-reply by its trigger.",
        category: "owner",
        use: "delautoreply <trigger>",
        filename: __filename,
    },
    async (
        conn,
        mek,
        m,
        { from, args, reply, prefix, q, senderNumber, isOwners, client },
    ) => {
        if (!isOwners) return reply(ownerMg);

        try {
            if (!q) {
                return reply("⚠ *Usage:* `delautoreply <trigger>`");
            }

            var trigger = q.trim().toUpperCase();
            const deleted = await auto_rep.deleteAutoReply(trigger);

            if (deleted) {
                await reply(
                    `✅ *Auto-reply Deleted!*\n\n📌 *Trigger:* ${trigger}`,
                );
                await m.react("✅");
            } else {
                await reply(`❌ *No auto-reply found for trigger:* ${trigger}`);
                await m.react("❌");
            }
        } catch (error) {
            console.error("❌ Error in delautoreply:", error);
            await reply(`❌ Error: ${error.message}`);
        }
    },
);

cmd(
    {
        pattern: "delallautoreply",
        react: "🗑",
        alias: ["delallreply", "delallreply"],
        desc: "Delete all auto-replies.",
        category: "owner",
        use: "delallautoreply",
        filename: __filename,
    },
    async (
        conn,
        mek,
        m,
        { from, args, reply, prefix, q, senderNumber, isOwners, client },
    ) => {
        if (!isOwners) return reply(ownerMg);

        try {
            // We need to add this method to GitHubDB
            await auto_rep.deleteAllAutoReplies();
            await reply("✅ All auto-replies deleted!");
            await m.react("🗑");
        } catch (error) {
            console.error("❌ Error in delallautoreply:", error);
            await reply(`❌ Error: ${error.message}`);
        }
    },
);

cmd(
    {
        pattern: "getallreplies",
        react: "📜",
        alias: ["listautoreplies", "showautoreplies"],
        desc: "Get all stored auto-replies.",
        category: "owner",
        use: "getallreplies",
        filename: __filename,
    },
    async (
        conn,
        mek,
        m,
        { from, args, reply, prefix, q, senderNumber, isOwners, client },
    ) => {
        if (!isOwners) return reply(ownerMg);

        try {
            const autoReplies = await auto_rep.getAllReplies();

            if (autoReplies && Object.keys(autoReplies).length > 0) {
                let msg = `📜 *${toSmallCaps("List of All Auto-Replies")}:*\n\n`;

                Object.entries(autoReplies).forEach(([trigger, data]) => {
                    msg += `📌 *${toSmallCaps("Trigger")}:* ${trigger}\n💬 *${toSmallCaps("Response")}:* ${data.response}\n\n`;
                });

                await reply(msg);
                await m.react("📜");
            } else {
                await reply("❌ No auto-replies found.");
                await m.react("❌");
            }
        } catch (error) {
            console.error("❌ Error in getallreplies:", error);
            await reply(`❌ Error: ${error.message}`);
        }
    },
);

// Command to update an existing auto-reply
cmd(
    {
        pattern: "updateautoreply",
        react: "🔄",
        alias: ["editreply", "editautoreply"],
        desc: "Update an existing auto-reply.",
        category: "owner",
        use: "updateautoreply <trigger>➕<new_response>",
        filename: __filename,
    },
    async (
        conn,
        mek,
        m,
        { from, args, reply, prefix, q, senderNumber, isOwners, client },
    ) => {
        if (!isOwners) return reply(ownerMg);

        try {
            let [trigger, newResponse] = q.split("➕");

            if (!trigger || !newResponse) {
                return reply(
                    "⚠ *Usage:* `updateautoreply <trigger>➕<new_response>`",
                );
            }

            trigger = trigger.trim().toUpperCase();
            newResponse = newResponse.trim();

            const updated = await auto_rep.updateAutoReply(
                trigger,
                newResponse,
            );
            if (updated) {
                await reply(
                    `✅ *Auto-reply updated!*\n\n📌 *Trigger:* ${trigger}\n💬 *New Response:* ${newResponse}`,
                );
                await m.react("🔄");
            } else {
                await reply(`❌ *No auto-reply found for trigger:* ${trigger}`);
                await m.react("❌");
            }
        } catch (error) {
            console.error("❌ Error in updateautoreply:", error);
            await reply(`❌ Error: ${error.message}`);
        }
    },
);

// Command to check if a specific trigger exists
cmd(
    {
        pattern: "checkautoreply",
        react: "🔍",
        alias: ["checkreply", "findreply"],
        desc: "Check if a specific auto-reply trigger exists.",
        category: "owner",
        use: "checkautoreply <trigger>",
        filename: __filename,
    },
    async (
        conn,
        mek,
        m,
        { from, args, reply, prefix, q, senderNumber, isOwners, client },
    ) => {
        if (!isOwners) return reply(ownerMg);

        try {
            if (!q) {
                return reply("⚠ *Usage:* `checkautoreply <trigger>`");
            }

            const trigger = q.trim().toUpperCase();
            const replyData = await auto_rep.findReply(trigger);

            if (replyData) {
                await reply(
                    `✅ *Auto-reply found!*\n\n📌 *Trigger:* ${trigger}\n💬 *Response:* ${replyData.response}\n📅 *Created/Updated:* ${replyData.timestamp}`,
                );
                await m.react("✅");
            } else {
                await reply(`❌ *No auto-reply found for trigger:* ${trigger}`);
                await m.react("❌");
            }
        } catch (error) {
            console.error("❌ Error in checkautoreply:", error);
            await reply(`❌ Error: ${error.message}`);
        }
    },
);

// ============================================= BODY ============================================= //

// Delete message command (owner only)
cmd(
    {
        pattern: "delete",
        alias: ["del"],
        desc: "Delete a message (reply to the message)",
        category: "owner",
        use: ".del (reply to message)",
        react: "🗑️",
        filename: __filename,
    },
    async (conn, mek, m, { from, quoted, reply, isOwners }) => {
        try {
            if (!isOwners) return reply(ownerMg);
            if (!quoted) return reply("*Reply to a message to delete it.*");

            const key = {
                remoteJid: from,
                fromMe: quoted.fromMe,
                id: quoted.id,
                participant: quoted.sender,
            };

            await conn.sendMessage(from, { delete: key });
        } catch (e) {
            console.log("Delete error:", e.message);
            reply("*Failed to delete message.*");
        }
    },
);


// ── Chat management (ported from V6 Testm Cmds/Owner.js) ─────────────────
// Pin/unpin a replied message, pin/unpin/archive/unarchive/clear/mute the
// chat itself on the bot account. Chat actions use the Baileys chatModify
// helpers when present (prince-baileys), else raw chatModify app-state
// patches, exactly like V6. Owner-only (pin message also allows group
// admins, as in V6), confirmation is a ✅ reaction only.
function chatTargetJid(from, q) {
    const match = String(q || "").match(/(\d{6,}(-\d+)?@g\.us|\d{6,}@(s\.whatsapp\.net|lid))/);
    return match ? match[0] : from;
}

function chatLastMessages(mek) {
    return mek?.key ? [{ key: mek.key, messageTimestamp: mek.messageTimestamp }] : undefined;
}

async function modifyChat(conn, jid, mek, action) {
    const recent = chatLastMessages(mek);
    if (typeof conn[action.method] === "function") {
        await conn[action.method](jid, ...action.args(recent));
    } else {
        await conn.chatModify(action.mod(recent), jid);
    }
}

async function reactDone(conn, mek, m) {
    try {
        if (typeof m?.react === "function") return await m.react("✅");
    } catch (_) {}
    try { await conn.sendMessage(mek.key.remoteJid, { react: { text: "✅", key: mek.key } }); } catch (_) {}
}

function quotedMessageKey(from, quoted) {
    if (quoted?.fakeObj?.key?.id) return quoted.fakeObj.key;
    if (quoted?.key?.id) return quoted.key;
    if (quoted?.id) {
        return {
            remoteJid: from,
            fromMe: !!quoted.fromMe,
            id: quoted.id,
            participant: quoted.sender || quoted.participant,
        };
    }
    return null;
}

const PIN_DURATIONS = {
    "1": { seconds: 86400, label: "1 day" },
    "2": { seconds: 604800, label: "7 days" },
    "3": { seconds: 2592000, label: "30 days" },
};

function pinMessageGuard({ isGroup, isAdmins, isBotAdmins, isOwners }) {
    if (isOwners) return null;
    if (isGroup) {
        if (!isAdmins) return "❌ Only group admins can do that!";
        if (!isBotAdmins) return "❌ This bot is not an admin";
        return null;
    }
    return ownerMg;
}

cmd(
    {
        pattern: "pin",
        alias: ["pinmsg", "pinmessage"],
        desc: "Pin a replied message (1 = 1 day, 2 = 7 days, 3 = 30 days)",
        category: "owner",
        use: ".pin 1 (reply to message)",
        react: "📌",
        filename: __filename,
    },
    async (conn, mek, m, { from, q, reply, quoted, isGroup, isAdmins, isBotAdmins, isOwners }) => {
        try {
            const problem = pinMessageGuard({ isGroup, isAdmins, isBotAdmins, isOwners });
            if (problem) return reply(problem);
            const key = quotedMessageKey(from, m.quoted || quoted);
            if (!key) return reply("❌ Reply to a message to pin it!");
            const choice = String(q || "").trim().split(/\s+/)[0];
            const selected = PIN_DURATIONS[choice];
            if (!selected) {
                return reply(
                    "⏱️ Specify the duration!\n\n*Options:*\n" +
                    "• .pin 1 = 1 day\n• .pin 2 = 7 days\n• .pin 3 = 30 days"
                );
            }
            await conn.sendMessage(from, { pin: key, type: 1, time: selected.seconds });
            await reactDone(conn, mek, m);
        } catch (e) {
            console.log("Pin error:", e.message || e);
            reply("❌ Failed to pin the message.");
        }
    },
);

cmd(
    {
        pattern: "unpin",
        alias: ["unpinmsg", "unpinmessage"],
        desc: "Unpin a replied message",
        category: "owner",
        use: ".unpin (reply to pinned message)",
        react: "📍",
        filename: __filename,
    },
    async (conn, mek, m, { from, reply, quoted, isGroup, isAdmins, isBotAdmins, isOwners }) => {
        try {
            const problem = pinMessageGuard({ isGroup, isAdmins, isBotAdmins, isOwners });
            if (problem) return reply(problem);
            const key = quotedMessageKey(from, m.quoted || quoted);
            if (!key) return reply("❌ Reply to the pinned message to unpin it!");
            await conn.sendMessage(from, { pin: key, type: 2 });
            await reactDone(conn, mek, m);
        } catch (e) {
            console.log("Unpin error:", e.message || e);
            reply("❌ Failed to unpin the message.");
        }
    },
);

function chatManageCmd({ pattern, alias, desc, use, react, action, guard }) {
    cmd(
        { pattern, alias, desc, category: "owner", use, react, filename: __filename },
        async (conn, mek, m, { from, q, reply, isOwners }) => {
            try {
                if (!isOwners) return reply(ownerMg);
                const jid = chatTargetJid(from, q);
                if (guard) {
                    const problem = guard(jid, q);
                    if (problem) return reply(problem);
                }
                await modifyChat(conn, jid, mek, action(q, jid));
                await reactDone(conn, mek, m);
            } catch (e) {
                console.log(`${pattern} error:`, e.message || e);
                reply(`❌ Failed: ${String(e.message || e).slice(0, 160)}`);
            }
        },
    );
}

chatManageCmd({
    pattern: "pinchat",
    alias: ["pinthischat"],
    desc: "Pin this chat to the top of the chat list (off = unpin)",
    use: ".pinchat",
    react: "📌",
    action: (q) => {
        const pin = !/\boff\b/i.test(q || "");
        return { method: "pinChat", args: () => [pin], mod: () => ({ pin }) };
    },
});

chatManageCmd({
    pattern: "unpinchat",
    alias: ["unpinthischat"],
    desc: "Unpin this chat from the top of the chat list",
    use: ".unpinchat",
    react: "📍",
    action: () => ({ method: "pinChat", args: () => [false], mod: () => ({ pin: false }) }),
});

chatManageCmd({
    pattern: "archive",
    alias: ["archivechat"],
    desc: "Archive this chat (off = unarchive)",
    use: ".archive",
    react: "🗄️",
    guard: (jid) => (jid.endsWith("@broadcast") || jid.endsWith("@newsletter"))
        ? "❌ This type of chat cannot be archived." : null,
    action: (q) => {
        const archive = !/\boff\b/i.test(q || "");
        return {
            method: "archiveChat",
            args: (recent) => [archive, recent],
            mod: (recent) => ({ archive, lastMessages: recent }),
        };
    },
});

chatManageCmd({
    pattern: "unarchive",
    alias: ["unarchivechat"],
    desc: "Unarchive this chat",
    use: ".unarchive",
    react: "📂",
    action: () => ({
        method: "archiveChat",
        args: () => [false],
        mod: () => ({ archive: false }),
    }),
});

chatManageCmd({
    pattern: "clearchat",
    alias: ["wipe", "clearview"],
    desc: "Clear all messages in this chat (bot account side)",
    use: ".clearchat",
    react: "🧹",
    action: () => ({
        method: "clearChat",
        args: (recent) => [recent],
        mod: (recent) => ({ clear: true, lastMessages: recent }),
    }),
});

chatManageCmd({
    pattern: "mutechat",
    alias: [],
    desc: "Mute this chat: .mutechat (8 hours), .mutechat <hours>, .mutechat always",
    use: ".mutechat 8",
    react: "🔇",
    action: (q, jid) => {
        const arg = String(q || "").replace(jid, "").trim().toLowerCase();
        let muteEnd;
        if (arg === "always") {
            muteEnd = Date.now() + 10 * 365 * 24 * 60 * 60 * 1000;
        } else {
            const hours = parseFloat(arg) || 8;
            if (hours <= 0 || hours > 24 * 365) throw new Error("Hours must be between 1 and 8760, or use 'always'.");
            muteEnd = Date.now() + hours * 60 * 60 * 1000;
        }
        return { method: "__chatModifyOnly", args: () => [], mod: () => ({ mute: muteEnd }) };
    },
});

chatManageCmd({
    pattern: "unmutechat",
    alias: [],
    desc: "Unmute this chat",
    use: ".unmutechat",
    react: "🔊",
    action: () => ({ method: "__chatModifyOnly", args: () => [], mod: () => ({ mute: null }) }),
});

// ── Anti-call ────────────────────────────────────────────────────
// anticall on/off: reject incoming calls (existing behaviour).
// Reply to a video with "anticall video": clip is auto-detected
// (duration/orientation/size), saved, and incoming video calls are
// answered with it playing inside the call when the optional VoIP
// stack loads on this host; otherwise the call is rejected silently
// and nothing is sent to the caller. See lib/anticall.js.
cmd(
    {
        pattern: "anticall",
        alias: ["anti-call", "anticallvideo"],
        desc: "Anti-call: reject calls, or answer video calls with a saved clip",
        category: "owner",
        use: ".anticall video (reply to a video)",
        react: "📞",
        filename: __filename,
    },
    async (conn, mek, m, { from, q, quoted, reply, prefix, isOwners }) => {
        try {
            if (!isOwners) return reply(ownerMg);
            const p = prefix || ".";
            const parsed = anticall.parseAnticallArgs(q);
            const saveSetting = async (key, value) => {
                config[key] = value;
                try { await ymd_db.input(tableName, key, value); } catch (_) {}
                config[key] = value;
            };

            if (parsed.kind === "help") {
                return reply(
                    `📞 *Anti-Call*\n` +
                    `${p}anticall on/off — reject calls\n` +
                    `Reply a video: ${p}anticall video\n` +
                    `Reply audio/voice: ${p}anticall audio\n` +
                    `${p}anticall video/audio off\n` +
                    `${p}anticall status`,
                );
            }
            if (parsed.kind === "on" || parsed.kind === "off") {
                await saveSetting("ANTI_CALL", parsed.kind === "on" ? "true" : "false");
                return reply(parsed.kind === "on"
                    ? "✅ Anti-Call *ON* — incoming calls will be rejected."
                    : "✅ Anti-Call *OFF*.");
            }
            if (parsed.kind === "video-off") {
                await saveSetting("ANTI_CALL_VIDEO", "false");
                return reply("✅ Anti-Call *video OFF* — video calls will be rejected like normal calls.");
            }
            if (parsed.kind === "audio-off") {
                await saveSetting("ANTI_CALL_AUDIO", "false");
                return reply("✅ Anti-Call *audio OFF* — audio calls will be rejected like normal calls.");
            }
            if (parsed.kind === "status") {
                // Restore/migrate clips with the database first.
                await anticall.syncClipsWithDb().catch(() => {});
                const clip = anticall.loadClip();
                const audioClip = anticall.loadAudioClip();
                if (clip && !clip.optimized) anticall.ensureOptimizedClip().catch(() => {});
                if (audioClip && !audioClip.pcmPath) anticall.ensureOptimizedAudio().catch(() => {});
                const db = anticall.dbSyncState();
                return reply(
                    `📞 *Anti-Call:* ${anticall.isOn(config, "ANTI_CALL") ? "ON" : "OFF"}\n` +
                    `🎬 *Video clip mode:* ${anticall.isOn(config, "ANTI_CALL_VIDEO") ? "ON" : "OFF"}\n` +
                    `🎙️ *Audio clip mode:* ${anticall.isOn(config, "ANTI_CALL_AUDIO") ? "ON" : "OFF"}\n` +
                    `💾 *Saved video:* ${clip ? `yes${anticall.clipSummary(clip)}${clip.optimized ? ` · optimized ${clip.optimized.width}x${clip.optimized.height} ${clip.optimized.fps}fps` : " · optimizing…"}` : "none — reply a video with " + p + "anticall video"}\n` +
                    `💾 *Saved audio:* ${audioClip ? `yes (${audioClip.seconds}s)` : "none — reply audio/voice with " + p + "anticall audio"}\n` +
                    `🗄️ *Database:* ${db.status}${db.bytes ? ` (${(db.bytes / 1024).toFixed(0)}KB)` : ""}${db.reason ? ` — ${db.reason}` : ""} — clips survive update/redeploy\n` +
                    `📡 *In-call playback:* ${anticall.voipActive(conn) ? `ready (dialer: ${anticall.voipState(conn).dialer || "default"}${anticall.voipState(conn).warmed ? ", warmed" : ""})` : `not loaded — ${anticall.voipState(conn).reason || "calls rejected silently"}`}\n` +
                    `📞 *Last call:* ${anticall.formatLastAttempt()}`,
                );
            }

            if (parsed.kind === "audio-on") {
                let buffer = null;
                let metaHint = {};
                const currentAudio = mek?.message?.audioMessage;
                if (currentAudio) {
                    metaHint = currentAudio;
                    buffer = await downloadMediaMessage(mek, "buffer", {}, {
                        reuploadRequest: conn.updateMediaMessage, logger: console,
                    });
                } else {
                    const target = quoted?.download ? quoted : (m?.quoted?.download ? m.quoted : null);
                    const type = target?.type || target?.mtype || "";
                    const mimetype = target?.mimetype || target?.msg?.mimetype || "";
                    if (target && (type === "audioMessage" || mimetype.startsWith("audio/"))) {
                        metaHint = target.msg || target.audioMessage || {};
                        buffer = await target.download();
                    }
                }
                let audioClip = anticall.loadAudioClip();
                if (Buffer.isBuffer(buffer) && buffer.length) {
                    audioClip = anticall.saveAudioClip(buffer, metaHint);
                }
                if (!audioClip) {
                    return reply(`🎙️ Reply to an audio or voice note with *${p}anticall audio* so I can save it as the anti-call audio.`);
                }
                if (!audioClip.optimized) {
                    await reply("⏳ Optimizing audio for in-call playback…");
                    audioClip = await anticall.ensureOptimizedAudio() || audioClip;
                }
                await saveSetting("ANTI_CALL", "true");
                await saveSetting("ANTI_CALL_AUDIO", "true");
                const db = await anticall.persistClipsToDb();
                const voip = await anticall.ensureVoipWithInstall(conn, config, {
                    onInstall: () => reply("⏳ Installing call playback support (one time)…"),
                });
                return reply(anticall.formatAudioOn(audioClip, voip.active, voip.reason, db.saved)
                    + (db.saved ? "" : `\n⚠️ Database save: ${db.reason}`));
            }

            // video-on: save a replied/current video if one is attached.
            let buffer = null;
            let metaHint = {};
            const currentVideo = mek?.message?.videoMessage;
            if (currentVideo) {
                metaHint = currentVideo;
                buffer = await downloadMediaMessage(mek, "buffer", {}, {
                    reuploadRequest: conn.updateMediaMessage, logger: console,
                });
            } else {
                const target = quoted?.download ? quoted : (m?.quoted?.download ? m.quoted : null);
                const type = target?.type || target?.mtype || "";
                const mimetype = target?.mimetype || target?.msg?.mimetype || "";
                if (target && (type === "videoMessage" || mimetype.startsWith("video/"))) {
                    metaHint = target.msg || target.videoMessage || {};
                    buffer = await target.download();
                }
            }

            let clip = anticall.loadClip();
            if (Buffer.isBuffer(buffer) && buffer.length) {
                clip = anticall.saveClip(buffer, metaHint);
            }
            if (!clip) {
                return reply(`🎬 Reply to a video with *${p}anticall video* so I can save it as the anti-call clip.`);
            }
            // Pre-transcode once to the call profile (360x640 max,
            // 15fps, ~450kbps, IDR every 1s) so calls play it
            // passthrough with no live ffmpeg stutter.
            if (!clip.optimized) {
                await reply("⏳ Optimizing clip for smooth in-call playback…");
                clip = await anticall.ensureOptimizedClip() || clip;
            }

            await saveSetting("ANTI_CALL", "true");
            await saveSetting("ANTI_CALL_VIDEO", "true");
            const db = await anticall.persistClipsToDb();

            // Load the VoIP stack (ESM import); install it on demand
            // once if needed, then retry the load either way.
            const voip = await anticall.ensureVoipWithInstall(conn, config, {
                onInstall: () => reply("⏳ Installing call playback support (one time)…"),
            });
            return reply(anticall.formatVideoOn(clip, voip.active, voip.reason, db.saved)
                + (db.saved ? "" : `\n⚠️ Database save: ${db.reason}`));
        } catch (e) {
            console.log("Anticall error:", e.message || e);
            try { await m.react("❌"); } catch (_) {}
            reply(`❌ Anti-Call failed: ${String(e.message || e).slice(0, 160)}`);
        }
    },
);

// ── Chat theme (ported from V6 Testm Cmds/Owner.js) ──────────────
// Colour + doodle theme for everyone in the chat: preset themes,
// solid colours, scheme ids, clear. Owner-only, ✅ reaction only on
// success; help/list/invalid get a compact reply. Optional target
// group by JID or invite link, like V6.
const chatTheme = require("../lib/chat-theme");

cmd(
    {
        pattern: "theme",
        alias: ["settheme", "chattheme"],
        desc: "Set or clear the chat theme",
        category: "owner",
        use: ".theme pink",
        react: "🎨",
        filename: __filename,
    },
    async (conn, mek, m, { from, q, reply, prefix, isOwners, isGroup, isBotAdmins, groupMetadata }) => {
        try {
            if (!isOwners) return reply(ownerMg);
            const p = prefix || ".";

            const target = chatTheme.extractThemeTarget(q);
            let targetJid = target.targetJid || from;
            if (target.inviteCode) {
                try {
                    if (typeof conn.groupGetInviteInfo !== "function") throw new Error("groupGetInviteInfo unavailable");
                    const info = await conn.groupGetInviteInfo(target.inviteCode);
                    if (!info || !info.id) throw new Error("no group id in invite info");
                    targetJid = info.id;
                } catch (_) {
                    try { await m.react("❌"); } catch (_) {}
                    return reply("❌ That group link didn't work. Check it and try again.");
                }
            }

            const presets = chatTheme.getChatThemePresets();
            const parsed = chatTheme.parseThemeArgs(target.text, presets);
            if (parsed.kind === "help") return reply(chatTheme.themeHelp(p));
            if (parsed.kind === "list") return reply(chatTheme.themeList(p, presets));
            if (parsed.kind === "invalid") {
                return reply(parsed.reason === "unknown-preset"
                    ? `❌ Unknown theme. Use \`${p}theme list\` to see them.`
                    : chatTheme.themeHelp(p));
            }

            if (!chatTheme.hasNativeThemeMethod(conn, parsed)
                && targetJid === from
                && chatTheme.themeGroupBlocked({ isGroup, isBotAdmin: isBotAdmins, groupMetadata })) {
                try { await m.react("❌"); } catch (_) {}
                return reply(chatTheme.themeBlockedMessage());
            }

            await chatTheme.sendChatTheme(conn, targetJid, parsed);
            await reactDone(conn, mek, m);
        } catch (e) {
            console.log("Theme error:", e.message || e);
            try { await m.react("❌"); } catch (_) {}
            reply(`❌ Theme failed: ${String(e.message || e).slice(0, 160)}`);
        }
    },
);

// ── Chat wallpaper (ported from V6 Testm Cmds/Owner.js) ──────────
// V6 .wallpaper sets a custom chat background from a replied image;
// V5 .wallpaper downloads wallpapers, so this is .setwallpaper.
// Owner-only, ✅ reaction only on success. Optional image URL and
// optional target group by JID or invite link; clear removes it.
cmd(
    {
        pattern: "setwallpaper",
        alias: ["chatwallpaper", "setchatwallpaper"],
        desc: "Set chat wallpaper from a replied image",
        category: "owner",
        use: ".setwallpaper (reply to image)",
        react: "🖼️",
        filename: __filename,
    },
    async (conn, mek, m, { from, q, quoted, reply, prefix, isOwners, isGroup, isBotAdmins, groupMetadata }) => {
        try {
            if (!isOwners) return reply(ownerMg);
            const p = prefix || ".";

            const parsed = chatTheme.parseWallpaperArgs(q);
            let targetJid = parsed.targetJid || from;
            if (parsed.inviteCode) {
                try {
                    if (typeof conn.groupGetInviteInfo !== "function") throw new Error("groupGetInviteInfo unavailable");
                    const info = await conn.groupGetInviteInfo(parsed.inviteCode);
                    if (!info || !info.id) throw new Error("no group id in invite info");
                    targetJid = info.id;
                } catch (_) {
                    try { await m.react("❌"); } catch (_) {}
                    return reply("❌ That group link didn't work. Check it and try again.");
                }
            }

            // WhatsApp drops type-34 settings in a group where only
            // admins can edit group info and the bot is not admin.
            if (targetJid === from
                && chatTheme.themeGroupBlocked({ isGroup, isBotAdmin: isBotAdmins, groupMetadata })) {
                try { await m.react("❌"); } catch (_) {}
                return reply(chatTheme.themeBlockedMessage());
            }

            if (parsed.kind === "clear") {
                await chatTheme.sendChatTheme(conn, targetJid, chatTheme.parseThemeArgs("clear"));
                return reactDone(conn, mek, m);
            }

            // Image source: current image (caption command) or the
            // quoted image wins; a URL is only used without one.
            let buffer = null;
            if (mek?.message?.imageMessage) {
                buffer = await downloadMediaMessage(mek, "buffer", {}, {
                    reuploadRequest: conn.updateMediaMessage, logger: console,
                });
            } else {
                const target = quoted?.download ? quoted : (m?.quoted?.download ? m.quoted : null);
                const type = target?.type || target?.mtype || "";
                const mimetype = target?.mimetype || target?.msg?.mimetype || "";
                if (target && (type === "imageMessage" || mimetype.startsWith("image/"))) {
                    buffer = await target.download();
                }
            }
            if (!Buffer.isBuffer(buffer) || !buffer.length) {
                if (!parsed.url) return reply(chatTheme.wallpaperHelp(p));
                const axios = require("axios");
                const res = await axios.get(parsed.url, {
                    responseType: "arraybuffer", timeout: 60000,
                    maxContentLength: 20 * 1024 * 1024,
                });
                buffer = Buffer.from(res.data);
            }
            if (!Buffer.isBuffer(buffer) || !buffer.length) {
                try { await m.react("❌"); } catch (_) {}
                return reply("❌ Could not download that image. Try again.");
            }

            buffer = await chatTheme.prepareWallpaperImage(buffer);
            await chatTheme.sendChatWallpaper(conn, targetJid, buffer);
            await reactDone(conn, mek, m);
        } catch (e) {
            console.log("Setwallpaper error:", e.message || e);
            try { await m.react("❌"); } catch (_) {}
            reply(`❌ Wallpaper failed: ${String(e.message || e).slice(0, 160)}`);
        }
    },
);

// Update the auto-reply handler to use GitHubDB
cmd(
    {
        on: "body",
    },
    async (conn, mek, m, { from, isOwners, client }) => {
        try {
            if (mek.key && config.AUTO_REPLY === "true" && !isOwners) {
                // Use GitHubDB's handleAutoReply method
                await auto_rep.handleAutoReply(conn, mek, isOwners);
            }
        } catch (e) {
            console.log("❌ Error in auto reply handler:", e.message);
        }
    },
);

// Export the shared resolver so index.js shortcuts use the same safe media path as vv/vv2.
module.exports.handleViewOnceCommand = handleViewOnceCommand;
