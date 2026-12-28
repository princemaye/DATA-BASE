// Install any dependency a core update added before loading anything else.
// (.update replaces core files but never runs npm install.)
try { require('./lib/ensure-deps').ensureDeps(); } catch (e) { console.log('[deps] check failed:', e.message); }

const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    jidNormalizedUser,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    getContentType,
    Browsers,
    getAggregateVotesInPollMessage,
    makeCacheableSignalKeyStore,
    receivedPendingNotifications,
    generateWAMessageFromContent,
    generateForwardMessageContent,
    getDevice,
    prepareWAMessageMedia,
    proto,
    downloadContentFromMessage,
    jidDecode,
    makeInMemoryStore
    } = require('prince-baileys');

// Sound-sticker proto patch must exist before the socket decodes
// any message, or incoming audio stickers lose their audio field.
try { require('./lib/sound-sticker').ensurePatched({ proto }); } catch (_) {}


const fs = require('fs');
const P = require('pino');
const config = require('./config');
const { PRINCE_API_KEY } = require('./lib/prince-api');

const qrcode = require('qrcode-terminal');
const NodeCache = require('node-cache');
const util = require('util');
const axios = require('axios');
const { File } = require('megajs');
const path = require('path');
const chalk = require("chalk");
const os = require('os');
const { MongoClient } = require('mongodb');
const { Pool } = require('pg');
const { execSync, exec } = require("child_process");
const zlib = require('zlib');
const { loadSessionByCode } = require('./lib/session-store');
const { logBotMessage, logBotDispatch, logBotError } = require('./logger');
const { attachStatusHandlers } = require('./lib/status-handler');
const { runAssistant, findCommandMatches, requiresConfirmation, isAssistantEnabledForChat, decideAssistantReply, getConversationState, setConversationState } = require('./lib/groq-assistant');
const waDebugEnabled = () => String(process.env.WA_LOG_LEVEL || '').toLowerCase() === 'debug';

// WhatsApp can identify the same participant with a phone JID, an LID JID,
// or a device-qualified JID. Keep the namespace when comparing values: an LID
// number is not the user's phone number, so comparing only the numeric part
// can grant access to the wrong account.
function normalizeAccessJid(value) {
    if (typeof value !== 'string') return '';
    const jid = value.trim().toLowerCase();
    if (!jid) return '';
    if (jid.includes('@')) return jid.replace(/:\d+(?=@)/, '');
    return `${jid}@s.whatsapp.net`;
}

function hasSudoAccess(sudoNumbers, senderJids) {
    if (!Array.isArray(sudoNumbers) || !Array.isArray(senderJids)) return false;
    const allowed = new Set(sudoNumbers.map(normalizeAccessJid).filter(Boolean));
    return senderJids.some((jid) => allowed.has(normalizeAccessJid(jid)));
}
const msgRetryCounterCache = new NodeCache();
const groupCache = new NodeCache({
  stdTTL: 60 * 5,
  checkperiod: 60
});
// Pending assistant confirmations for destructive commands, keyed by
// `${chatId}:${sender}` and bound to one command + arguments for 2 minutes.
const assistantConfirmations = new Map();
const publicChatbotLastReply = new Map();

const l = console.log;
const { cmd, commands } = require('./command');
const { parseCommand, displayPrefix } = require('./lib/prefix');
const autoAlldl = require('./lib/auto-alldl');

const SESSION_NAME = config.SESSION_NAME || 'ymd_session'
const sessionFolder = path.join(__dirname, SESSION_NAME);
const sessionFile = path.join(sessionFolder, 'creds.json');
const readySession = path.join(__dirname, "session.json");

function base64Decode(encoded) {
  try {
    const buffer = Buffer.from(encoded, 'base64');
    return buffer.toString('utf-8');
  } catch (error) {
    return '❌ Error decoding Base64: ' + error.message;
  }
}

// Use the same raw newsletter follow query as Testm instead of relying on
// the fork-specific conn.newsletterFollow() wrapper.
const NEWSLETTER_FOLLOW_QUERY_ID = '24404358912487870';
async function followNewsletterRaw(conn, newsletterJid) {
  if (!newsletterJid || !newsletterJid.endsWith('@newsletter')) return false;
  if (typeof conn?.query !== 'function') {
    throw new Error('This Baileys client does not expose the raw query method.');
  }

  const response = await conn.query({
    tag: 'iq',
    attrs: {
      id: 'xcfollow' + Date.now() + Math.floor(Math.random() * 1000),
      type: 'get',
      to: 's.whatsapp.net',
      xmlns: 'w:mex'
    },
    content: [{
      tag: 'query',
      attrs: { query_id: NEWSLETTER_FOLLOW_QUERY_ID },
      content: Buffer.from(JSON.stringify({ variables: { newsletter_id: newsletterJid } }), 'utf-8')
    }]
  });

  const result = Array.isArray(response?.content)
    ? response.content.find((node) => node?.tag === 'result')
    : null;
  if (!result || result.content == null) return false;

  const text = Buffer.isBuffer(result.content)
    ? result.content.toString('utf-8')
    : String(result.content);
  if (text.includes(newsletterJid) && text.includes('ACTIVE')) return true;

  try {
    const data = JSON.parse(text);
    return !(Array.isArray(data?.errors) && data.errors.length > 0);
  } catch (_) {
    return false;
  }
}

function getCredFiles(folder) {
  return fs.readdirSync(folder)
    .filter(file => file.endsWith('.json'))
    .map(file => path.join(folder, file));
}
const WarningDB = require('./lib/warning_db');
var session = false
//===================SESSION============================
let sessionLoadPromise = Promise.resolve();

async function loadMAYELSession(id) {
    if (!id || typeof id !== 'string') {
        throw new Error("❌ SESSION is missing or invalid");
    }

    const [header, sessionValue] = id.split(';;;');
    if (header !== 'MAYEL' || !sessionValue) {
        throw new Error("❌ Invalid session format. Expected 'MAYEL;;;.....'");
    }

    let decompressedData;
    if (/^[A-Za-z0-9]{6,32}$/.test(sessionValue)) {
        decompressedData = await loadSessionByCode(sessionValue);
    } else {
        // Backward compatibility for full MAYEL;;;gzip-base64 sessions.
        const cleanB64 = sessionValue.replace('...', '');
        decompressedData = zlib.gunzipSync(Buffer.from(cleanB64, 'base64'));
    }

    let archivedAuth;
    try {
        archivedAuth = JSON.parse(decompressedData.toString('utf8'));
    } catch (_) {
        archivedAuth = null;
    }

    fs.rmSync(sessionFolder, { recursive: true, force: true });
    fs.mkdirSync(sessionFolder, { recursive: true });

    if (archivedAuth?.format === 'keith-multifile-auth-v1' && archivedAuth.files) {
        for (const [relative, encoded] of Object.entries(archivedAuth.files)) {
            if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..')) {
                throw new Error(`Invalid archived auth path: ${relative}`);
            }

            const target = path.join(sessionFolder, relative);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, Buffer.from(encoded, 'base64'));
        }

        console.log(`📡 Session      : 🔑 Complete multi-file MAYEL session loaded (${Object.keys(archivedAuth.files).length} files)`);
    } else {
        // Backward compatibility for legacy creds-only session records.
        fs.writeFileSync(sessionFile, decompressedData);
        console.warn('⚠️ Legacy creds-only MAYEL session loaded; app-state features require a new pairing');
    }
}

if (!fs.existsSync(sessionFile)) {
    if (config.SESSION_ID) {
        const id = config.SESSION_ID;

        // MAYEL;;;CODE or MAYEL;;;gzip-base64 type
        if (id.startsWith('MAYEL;;;')) {
            sessionLoadPromise = loadMAYELSession(id).catch((e) => {
                console.error('📡 Session      : ❌ Error loading MAYEL session:', e.message);
            });

        // Base64 type
        } else if (id.startsWith("PRINCE-MDX=")) {
            try {
                const sessdata = id.split("=")[1];
                const base64Decode = (str) => Buffer.from(str, "base64").toString("utf-8");
                const data = base64Decode(sessdata);

                if (data) {
                    fs.mkdirSync(sessionFolder, { recursive: true });
                    fs.writeFileSync(sessionFile, data);
                    console.log("📡 Session      : 🔑 Retrieved from Base64");
                } else {
                    throw new Error("Base64 decode failed or is empty");
                }
            } catch (e) {
                console.error("📡 Session      : ❌ Error decoding base64 session:", e.message);
            }

        // YMD DB type
        } else if (id.startsWith("PRINCE-MDX?")) {
            const sessdata = id.split("?")[1];
            axios.get(`https://sessiondb.princetechn.com/api/creds/${sessdata}`, {
                responseType: "stream"
            })
            .then(response => {
                fs.mkdirSync(sessionFolder, { recursive: true });
                const writer = fs.createWriteStream(sessionFile);
                response.data.pipe(writer);

                writer.on("finish", () => {
                    console.log("📡 Session      : 🔑 Retrieved from MDX DB");
                });

                writer.on("error", (err) => {
                    console.error("❌ Write error during MDX DB session download:", err.message);
                });
            })
            .catch(error => {
                console.error("📡 Session      : ❌ Error downloading session from MDX DB:", error.message);
            });

        // MEGA type
        } else if (id.startsWith("PRINCE-MDX~")) {
            try {
                const sessdata = id.split("~")[1];

                if (!sessdata.includes("#")) throw new Error("📡 Session      : Invalid MEGA session link format");

                const file = File.fromURL(`https://mega.nz/file/${sessdata}`);
                file.loadAttributes((err) => {
                    if (err) throw err;

                    file.downloadBuffer((err, data) => {
                        if (err) throw err;

                        fs.mkdirSync(sessionFolder, { recursive: true });
                        fs.writeFileSync(sessionFile, data);
                        console.log("📡 Session      : 🔑 Retrieved from MEGA");
                    });
                });

            } catch (e) {
                console.error("❌ Error downloading session from MEGA:", e.message);
            }

        // PRINCE-MDX! type (Base64 + Zlib compressed)
        } else if (id.startsWith("PRINCE-MDX!")) {
            try {
                const [header, b64data] = id.split('!');

                if (header !== "PRINCE-MDX" || !b64data) {
                    throw new Error("❌ Invalid session format. Expected 'PRINCE-MDX!.....'");
                }

                const cleanB64 = b64data.replace('...', '');
                const compressedData = Buffer.from(cleanB64, 'base64');
                const decompressedData = require('zlib').gunzipSync(compressedData);

                if (!fs.existsSync(sessionFolder)) {
                    fs.mkdirSync(sessionFolder, { recursive: true });
                }

                fs.writeFileSync(sessionFile, decompressedData, "utf8");
                console.log("📡 Session      : 🔑 Retrieved from PRINCE Session");

            } catch (e) {
                console.error("📡 Session      : ❌ Error processing Gifted session:", e.message);
            }

        } else if (id.startsWith("Gifted~")) {
            try {
                const [header, b64data] = id.split('~');

                if (header !== "Gifted" || !b64data) {
                    throw new Error("❌ Invalid session format. Expected 'Gifted.....'");
                }

                const cleanB64 = b64data.replace('...', '');
                const compressedData = Buffer.from(cleanB64, 'base64');
                const decompressedData = require('zlib').gunzipSync(compressedData);

                if (!fs.existsSync(sessionFolder)) {
                    fs.mkdirSync(sessionFolder, { recursive: true });
                }

                fs.writeFileSync(sessionFile, decompressedData, "utf8");
                console.log("📡 Session      : 🔑 Retrieved from Gifted Session");

            } catch (e) {
                console.error("📡 Session      : ❌ Error processing Gifted session:", e.message);
            }

        } else if (id.startsWith("𝙰𝚂𝙸𝚃𝙷𝙰-𝙼𝙳=")) {
            const sessdata = id.split("=")[1];
            axios.get(`https://ed584e59-afff-4833-8437-79b0ef6a198c.us-east-1.cloud.genez.io/get/${sessdata}`, {
                responseType: "stream"
            })
            .then(response => {
                fs.mkdirSync(sessionFolder, { recursive: true });
                const writer = fs.createWriteStream(sessionFile);
                response.data.pipe(writer);

                writer.on("finish", () => {
                    console.log("📡 Session      : 🔑 Retrieved from AMD DB");
                });

                writer.on("error", (err) => {
                    console.error("❌ Write error during AMD DB session download:", err.message);
                });
            })
            .catch(error => {
                console.error("📡 Session      : ❌ Error downloading session from AMD DB:", error.message);
            });

        } else {
            console.log("📡 Session      : ❌ SESSION_ID Type Invalid");
        }

    } else {
        console.log("📡 Session      : ➡️  Please set your SESSION_ID in the configuration or environment.\n");
    }
}



// ============================ FUNCTIONS ============================
function detectPlatform() {
    const osname = os.hostname();

    if (process.env.REPL_ID || process.env.REPL_SLUG) return "Replit";
    if (process.env.DYNO) return "Heroku";
    if (process.env.KOYEB_APP_NAME) return "Koyeb";
    if (process.env.RAILWAY_PROJECT_ID) return "Railway";
    if (process.env.RENDER) return "Render";
    if (process.env.PROJECT_DOMAIN) return "Glitch";
    if (process.env.VERCEL) return "Vercel";
    if (process.env.NETLIFY) return "Netlify";
    if (process.env.CODESPACES || process.env.CODESPACE_NAME) return "Github Codespace";
    if (process.env.GITHUB_ACTIONS) return "Github Workflow";
    if (process.env.P_SERVER_ID || process.env.P_SERVER_UUID) return "Panel";
    if (process.env.GOOGLE_CLOUD_PROJECT || process.env.GCP_PROJECT) return "Google Cloud";
    if (process.env.AWS_LAMBDA_FUNCTION_NAME) return "Aws Lambda";
    if (process.env.FUNCTIONS_WORKER_RUNTIME || process.env.WEBSITE_SITE_NAME) return "Azure Functions";
    if (osname.startsWith("vmi")) return "Mizta Cloud";

    return osname;
}
const HOST_NAME = detectPlatform();
console.log("📡 Detected Host Platform:", HOST_NAME);



async function loadBotLockData(dbData, userName, repoName) {
  try {
    // Fetch lock.json
    const lockUrl = `https://raw.githubusercontent.com/${userName}/${repoName}/refs/heads/main/BOT-DATA/lock.json`;
    const lockData = await axios.get(lockUrl);
    const { allBotDeactive, ownerReact, movieCmdStatus, autoUpdate } = lockData?.data || {};

    if (allBotDeactive) {
      console.log("⚠️ All bot activities are disabled by administrators.");
      dbData.DEACTIVE_BOTS = true;
    }

    if (movieCmdStatus === "free") {
      dbData.FREE_MOVIE_CMD = true;
    }

    if (ownerReact) {
      dbData.DEVELOPER_REACT = true;
    }

    dbData.AUTO_UPDATE = autoUpdate;

    // Fetch reaction data
    const reactUrl = `https://raw.githubusercontent.com/${userName}/${repoName}/refs/heads/main/OWNER-DATA/react.json`;
    dbData.REACTIONS_DATA = (await axios.get(reactUrl)).data;

    // Detect hosting platform
    db.Data.HOST_NAME = HOST_NAME;
 return dbData;

  } catch (err) {
    dbData.HOST_NAME = HOST_NAME;
    return dbData;
  }
}

async function joinSupportGroup(inviteLink, conn) {
  try {
   
    const match = inviteLink.match(/chat\.whatsapp\.com\/([0-9A-Za-z]{20,24})/);
    if (!match) return console.log("❌ Invalid invite link.");
    const code = match[1];

    const groupId = await conn.groupGetInviteInfo(code).then(g => g.id).catch(() => null);
    if (!groupId) return console.log("❌ Couldn't fetch group info.");
    const metadata = await conn.groupMetadata(groupId).catch(() => null);
    if (!metadata) {
      await conn.groupAcceptInvite(code);
      console.log("👥 Group Join   : 📲 Joined Successfully");
    } else {
      const botId = conn.user?.lid.split(':')[0] + "@lid" || conn.user?.id.split(':')[0] + "@s.whatsapp.net";
      const isBotInGroup = metadata.participants.some(p => p.id === botId);

      if (isBotInGroup) {
        console.log("👥 Group Join   : ✅ Already in the group.");
      } else {
        await conn.groupAcceptInvite(code);
        console.log("👥 Group Join   : 📲 Joined Successfully");
      }
    }
  } catch (e) {
    console.error("❌ Error in Join support group: ", e);
  }
}

async function loadBotData(url) {
  try {
    const response = await axios.get(url);

    if (response.status === 200) {
      const data = response.data;
      console.log("🗳️ Bot Database     : ✅ Loaded");
      return data;
    } else {
      console.error(`❌ Failed to load bot database. Status: ${response.status}`);
      return null;
    }
  } catch (e) {
    console.error("❌ Error loading bot database: ", e.message || e);
    return null;
  }
}

async function loadDatabaseUrl(key) {
  try {
      
    const urls = [
      "mongodb+srv://pakimi8343:vQx39vph8gDMoF1g@cluster0.xlwalzh.mongodb.net/?retryWrites=true&w=majority&appName=Cluster0",
      "mongodb+srv://chaiwba12:ABCdef1233@cluster0.wtzszde.mongodb.net/?retryWrites=true&w=majority&appName=Cluster0",
      "mongodb+srv://sadad81035:lJEmW4B61sb9Gb0w@cluster0.e2wf4gp.mongodb.net/?retryWrites=true&w=majority&appName=Cluster0",
      "mongodb+srv://casisiw363:Kdeef1nBKeCKockf@cluster0.pa2kbk3.mongodb.net/?retryWrites=true&w=majority&appName=Cluster0",
      "mongodb+srv://Chamuu:Abcde1247@cluster0.hhlkngr.mongodb.net/?retryWrites=true&w=majority&appName=Cluster0",

      "mongodb+srv://yasiya:yasiyamd@cluster0.shytujm.mongodb.net/?retryWrites=true&w=majority&appName=Cluster0",
      "mongodb+srv://yasiya:yasiyamd@cluster0.gcqe89s.mongodb.net/?retryWrites=true&w=majority&appName=Cluster0",
      "mongodb+srv://yasiya:yasiyamd@cluster0.rmmesq6.mongodb.net/?retryWrites=true&w=majority&appName=Cluster0"
    ];

    let dbUrl = '';

    if (key?.startsWith('9474')) {
      dbUrl = urls[5];
    } else if (key?.startsWith('9476')) {
      dbUrl = urls[6];
    } else if (key?.startsWith('9477')) {
      dbUrl = urls[7];
    } else if (key?.startsWith('9470') || key?.startsWith('9471')) {
      dbUrl = urls[1];
    } else if (key?.startsWith('9472') || key?.startsWith('9475') || key?.startsWith('9478')) {
      dbUrl = urls[2];
    } else if (key?.startsWith('1') || key?.startsWith('2') || key?.startsWith('3') || key?.startsWith('4') || key?.startsWith('5')) {
      dbUrl = urls[3];
    } else if (key?.startsWith('6') || key?.startsWith('7') || key?.startsWith('8') || key?.startsWith('9') || key?.startsWith('0')) {
      dbUrl = urls[4];
    }

    return dbUrl;

  } catch (e) {
    console.error(e);
    return null;
  }
}

let client;
async function connectMongo(MONGO_URI) {
        if (client && client.topology?.isConnected()) {
        return client;
        }

    client = new MongoClient(MONGO_URI);

    await client.connect();
    return client;
}

async function saveSessionData(sessionFolder, sessionFile, readySession) {
  try {

    fs.mkdirSync(sessionFolder, { recursive: true });

    if (!fs.existsSync(readySession)) {
      // console.log("⚠️ No session file found to copy:", readySession);
      return;
    }

    const credsData = fs.readFileSync(readySession, "utf-8");

    fs.writeFileSync(sessionFile, credsData);
    console.log("✅ Session creds.json file saved successfully.");

  } catch (error) {
    console.error("❌ Failed to save session:", error.message);
  }
}


if (!fs.existsSync("./temp")) {
    fs.mkdirSync("./temp", { recursive: true });
}
// <<==========PORTS===========>>
const express = require("express");
const app = express();
const port = process.env.PORT || config.PORT || 5000;
let qrCodeData = '';
let isConnected = false;
let startupMessageSent = false;
//====================================
async function princeMd(userName = "Princemaye", repoName = "DATA-BASE"){
       async function connectToWA() {

    await sessionLoadPromise;

    const lang = require('./lib/language');
    const langFilePath = path.join(__dirname, "lib", 'language.json');
    // Write JSON object to file
    fs.writeFileSync(langFilePath, JSON.stringify(lang, null, 2), 'utf8');

           
    const botData = await loadBotData(`https://raw.githubusercontent.com/${userName}/${repoName}/refs/heads/main/BOT-DATA/data.json`);
    const { pairSite, releaseVersion, tableName, supportGroup, logo, footer, contextBody, connectMsgSendNb, publicRepo, officialChannel, newsletters, nonbuttonDbUrl, officialSite, antiBotId, antiBotCpation, token, user, supGpAccess, betaBotLid } = botData || {};             
    const { getBuffer, getGroupAdmins, isParticipantAdmin, getParticipantIds, getRandom, h2k, isUrl, Json, runtime, sleep, fetchJson, fetchBuffer, getFile, getDateAndTime, formatMessage, platformAwareRestart, getContextInfo } = require('./lib/functions');
    const { pqs_connection_start, start_numrep_process, upload_to_pqs, get_data_from_pqs, storenumrepdata, getstorednumrep } = require(`./lib/numreply-db.js`)
    const { sms, downloadMediaMessage } = require('./lib/msg');
    let dbData = require("./lib/config");
    const DBM = require("./lib/user-db");
    const GitHubDB = require("./lib/auto_function");
    const msgCounter = require("./lib/msg-counter");
    dbData.TOKEN = `ghp_${base64Decode(token)}`
    dbData.USER_NAME = user;
    dbData.REPO_NAME = "USER-DB";
    dbData.VERSION = releaseVersion || dbData.VERSION || "4.5.0";
    dbData.REPO = publicRepo;
    dbData.SUPPORT_GROUP = supportGroup;
    dbData.OFFICIAL_CHANNEL = officialChannel;
    dbData.NEWSLETTER_JIDS = newsletters;
    dbData.NONBUTTON_DATABASE_URL = nonbuttonDbUrl;
    dbData.OFFICIAL_SITE = officialSite;
    dbData.ANTI_BOT_VALUE = antiBotId;
    dbData.ANTI_BOT_CAPTION = antiBotCpation;
    dbData.SUPGP_ACCESS = supGpAccess;
    dbData.BETABOT_ID = betaBotLid;
    dbData.PAIR_API = pairSite;
           
    const ymd_db = new DBM(dbData.TOKEN, dbData.USER_NAME, dbData.REPO_NAME);
    console.log(`🛰️ Baileys      : 🔌 Connecting to Latest Version...`)
    const { state, saveCreds } = await useMultiFileAuthState(sessionFolder);
    let version;
    try {
        const waVersion = await fetchLatestWaWebVersion();
        version = waVersion.version;
        console.log(`📡 WA Version   : ${version.join('.')}`);
    } catch(e) {
        const fallback = await fetchLatestBaileysVersion();
        version = fallback.version;
        console.log(`📡 WA Version   : ${version.join('.')} (fallback)`);
    }
    // const version = [2, 3000, 1029030078];
    // const version = [2, 3000, 1015901];
  //const warning_db = new WarningDB(dbData.TOKEN, dbData.USER_NAME, dbData.REPO_NAME, "warnings.json");
           let warning_db;
    
    let messageCache = new Map();
    // One canonical self-DM destination shared by the startup and
    // anti-delete messages.
    let botDmRecipient = null;
        // Baileys diagnostics are silent by default; set WA_LOG_LEVEL=debug to enable them.
        const waLogLevel = waDebugEnabled() ? 'debug' : 'silent';
        const conn = makeWASocket({
            logger: P({ level: waLogLevel }).child({ level: waLogLevel }),
            browser: Browsers.android ? Browsers.android("Chrome") : Browsers.windows("Chrome"),
            // Keep outgoing messages from this WhatsApp account visible to
            // messages.upsert. This is required for commands sent by the bot
            // account itself, especially in group chats.
            emitOwnEvents: true,
            syncFullHistory: false,
            markOnlineOnConnect: false,
            generateHighQualityLinkPreview: true,
            auth: state,
            version
        })

        // Match Testm's event handling: do not let Baileys buffer message
        // events behind slow group metadata or other async handlers. This is
        // especially important for commands sent from the bot account itself.
        if (conn.ev && typeof conn.ev.buffer === 'function') {
            conn.ev.buffer = () => {};
        }

        conn.loadMessage = loadMessage;

        // Statuses must be handled independently from the main message path:
        // encrypted statuses may arrive without a decrypted .message, and the
        // original poster LID must remain in the reaction key.
        attachStatusHandlers(conn, {
            getSettings: () => ({
                read: config.AUTO_READ_STATUS,
                react: config.AUTO_REACT_STATUS
            })
        });

    conn.ev.on('connection.update', async (update) => {
        const {
            connection,
            lastDisconnect,
            qr
        } = update

    if (connection || qr || lastDisconnect) {
        console.log(`📡 [WA UPDATE] connection=${connection || 'unchanged'} qr=${qr ? 'yes' : 'no'} hasDisconnect=${lastDisconnect ? 'yes' : 'no'}`);
    }

    if (qr) {
        console.log("❌ No saved session found! 🔁 Please scan the QR Code or Pair Your number to connect.");
        qrCodeData = qr;
    }

    if (connection === 'close') {
        const disconnectError = lastDisconnect?.error;
        const reason = disconnectError?.output?.statusCode ?? disconnectError?.statusCode;
        isConnected = false
        console.error("❌ Connection closed! Reason:", reason, "Message:", disconnectError?.message || "unknown");

        switch (reason) {
            case DisconnectReason?.badSession:
                // A 500 "Stream Errored (ack)" is commonly transient. Do
                // not delete valid auth state and force a QR login for it.
                if (/stream errored.*ack/i.test(disconnectError?.message || '')) {
                    console.log("📶 WhatsApp stream error; preserving session and reconnecting...");
                    await connectToWA();
                } else {
                    console.log("💾 Bad Session! Resetting...");
                    fs.rmSync(sessionFolder, { recursive: true, force: true });
                    await connectToWA();
                }
                break;

             case DisconnectReason?.connectionClosed:
                console.log("🔌 Connection closed! Reconnecting...");
                await connectToWA();
                break;

            case DisconnectReason?.connectionLost:
                console.log("📶 Connection lost! Retrying...");
                fs.rmSync(sessionFolder, { recursive: true, force: true });
                await saveSessionData(sessionFolder, sessionFile, readySession);
                await connectToWA();
                break;

            case DisconnectReason?.connectionReplaced:
                console.log("⚔️ Connection replaced! Another session opened.");
                fs.rmSync(sessionFolder, { recursive: true, force: true });
                await connectToWA();
                break;

            case DisconnectReason?.loggedOut:
                console.log("🔑 Logged out! Deleting session...");
                fs.rmSync(sessionFolder, { recursive: true, force: true });
                await connectToWA();
                break;

            case DisconnectReason?.restartRequired:
                console.log("🔄 Restart required! Restarting bot...");
                process.exit(1);
                break;

            case DisconnectReason?.timedOut:
                console.log("⏳ Connection timed out! Retrying...");
                await connectToWA();
                break;

            case DisconnectReason?.multideviceMismatch:
                console.log("📱 Multi-device mismatch! Resetting session...");
                fs.rmSync(sessionFolder, { recursive: true, force: true });
                await connectToWA();
                break; 

            case 403:
                console.log("🚫 Forbidden (403)! Session invalid or expired.");
                fs.rmSync(sessionFolder, { recursive: true, force: true });
                await connectToWA();
                break;

            case 405:
                console.log("💾 Invalid session (405). Restarting to reload session...");
                fs.rmSync(sessionFolder, { recursive: true, force: true });
                process.exit(0);
                break;

            default:
                console.log("⚠️ Unknown disconnect reason:", reason);
                await connectToWA();
        }
        
    } else if (connection === 'open') {

            isConnected = true;
        
            if (!fs.existsSync(readySession) && fs.existsSync(sessionFile)) {
                 const credsData = fs.readFileSync(sessionFile, "utf-8");
                  fs.writeFileSync(readySession, credsData);
            }
            
                        dbData.key = conn.user.id.split(':')[0];
            dbData.tableName = `USER-DATABASE/${dbData.key}/config.json`; // tableName;
            dbData.AUTO_REP_DATA = `USER-DATABASE/${dbData.key}/auto_reply.json`;
            dbData.WARNING_DATA = `USER-DATABASE/${dbData.key}/warnings.json`;
        
            const dbUrl = await loadDatabaseUrl(dbData.key);
            dbData.DATABASE_URL = dbUrl;

            // Initialize warning_db with user-specific path
            warning_db = new WarningDB(dbData.TOKEN, dbData.USER_NAME, dbData.REPO_NAME, dbData.WARNING_DATA);

            await ymd_db.startDB(dbData.tableName, dbData.key, client);
            console.log('⚙️ Config : 🎉 Loaded');

            // Commit-aware update state. .update now saves the installed
            // commit to the database before restarting (ephemeral hosts
            // wipe local files on restart); this startup pass is the
            // self-heal for every other path. Best-effort, never blocks boot.
            (async () => {
                try {
                    const updateState = require("./lib/update-state");
                    const rootDir = __dirname;
                    const promoted = updateState.promotePending(rootDir);
                    if (promoted?.commit) {
                        console.log(`🔁 Update : ✅ Installed commit ${updateState.shortSha(promoted.commit)} saved`);
                        if (config.UPDATE_COMMIT !== promoted.commit) {
                            await updateState.mirrorToDb(ymd_db, dbData.tableName, promoted);
                        }
                        return;
                    }
                    const saved = updateState.resolveSaved(
                        updateState.readState(rootDir),
                        config,
                    );
                    if (saved?.commit) {
                        // Restore whichever copy is missing: local file after
                        // an ephemeral restart, DB copy if it was never saved.
                        if (saved.source === "db") {
                            updateState.writeState(saved, rootDir);
                        } else if (config.UPDATE_COMMIT !== saved.commit) {
                            await updateState.mirrorToDb(ymd_db, dbData.tableName, saved);
                        }
                        return;
                    }
                    // No state anywhere (fresh deploy, or DB + local both
                    // wiped): record latest only if the installed files
                    // verifiably match it, so .update can say up to date
                    // without reinstalling — and never falsely claim an old
                    // install is current.
                    let latestCommit = null;
                    for (let i = 0; i < 3 && !latestCommit?.commit; i++) {
                        if (i) await new Promise((r) => setTimeout(r, 5000 * i));
                        latestCommit = await updateState.fetchLatestCommit(userName, repoName);
                    }
                    if (!latestCommit?.commit) return;
                    const safeUpdate = require("./lib/safe-update");
                    const installed = await safeUpdate.verifyInstalledFiles({
                        user: userName, repo: repoName,
                        commit: latestCommit.commit, rootDir,
                    }).catch(() => null);
                    if (!installed?.match) return;
                    const releaseVersionNow = await updateState.fetchReleaseVersion(userName, repoName);
                    const recorded = await updateState.recordInstalled(
                        {
                            commit: latestCommit.commit,
                            version: releaseVersionNow || dbData.VERSION || null,
                        },
                        rootDir, ymd_db, dbData.tableName,
                    );
                    console.log(`🔁 Update : 📌 Recorded installed commit ${updateState.shortSha(recorded.state.commit)}${recorded.dbSaved ? " (saved to database)" : ""}`);
                } catch (e) {
                    console.log("🔁 Update state save skipped:", e?.message);
                }
            })();

            console.log('🔌 Plugins      : 📦 Installing...')
            const path = require('path');
            fs.readdirSync("./plugins/").forEach((plugin) => {
                if (path.extname(plugin).toLowerCase() == ".js") {
                    require("./plugins/" + plugin);
                }
            });
            console.log('📦 Plugins      : ✅ Installed');

            // If .restart asked for it, edit its message to "Back online".
            (async () => {
                try {
                    const restartLib = require("./lib/restart");
                    const notice = restartLib.readRestartNotice(__dirname);
                    if (!notice) return;
                    const secs = Math.max(1, Math.round((Date.now() - notice.at) / 1000));
                    const text = `✅ *Back online* (${secs}s)${dbData.VERSION ? `\nVersion: ${dbData.VERSION}` : ""}`;
                    try {
                        await conn.sendMessage(notice.chatJid, { text, edit: notice.msgKey });
                    } catch (_) {
                        await conn.sendMessage(notice.chatJid, { text });
                    }
                } catch (_) {}
            })();

            const pool = new Pool({ connectionString: dbData?.NONBUTTON_DATABASE_URL, ssl: { rejectUnauthorized: false }})
            await start_numrep_process(pool);
            
            console.log('💬 WhatsApp     : 🤖 Connected');


            await loadBotLockData(dbData, userName, repoName);
        //conn.newsletterFollow(princeChannelId);
      
     
 if (!startupMessageSent) setTimeout(async () => {
    if (!isConnected || startupMessageSent) return;
    const dateAndTime = await getDateAndTime(config.TIME_ZONE || "Africa/douala");
    const date = dateAndTime.date || '';
    const time = dateAndTime.time || '';
    //conn.newsletterFollow(princeChannelId2);

    
const getTotalCommands = () => {
    let total = 0;
    for (let cmd of commands) {
        if (!cmd.dontAddCommandList && cmd.pattern) {
            total++;
        }
    }
    return total;
};

// get total commands
const totalCmds = getTotalCommands();

 botDmRecipient = (jidNormalizedUser(conn.user) || conn?.user?.id || conn?.user?.lid)
    ?.replace(/:\d+(?=@)/, '');
 const startupRecipient = botDmRecipient;

 console.log(`📨 Sending connection message to: ${startupRecipient}`);

 try {
 const botName = config.BOT_NAME && config.BOT_NAME !== "default" ? config.BOT_NAME : "PRINCE-MDX V5";
 const cleanFooter = String(config.FOOTER || footer || "").replace(/^[^\p{L}\p{N}>*]+/u, "").trim();
 const footerLine = cleanFooter.startsWith(">") ? cleanFooter : `> ${cleanFooter}`;
 await conn.sendMessage(
    startupRecipient,
    {
        text:
`╭━━━━━━━━━━━━━━━━╮\n` +
`┃  *${botName}*\n` +
`┃  _Connected successfully_\n` +
`╰━━━━━━━━━━━━━━━━╯\n\n` +
`┌─❒ *connection*\n` +
`│ *Status:* ● Online\n` +
`│ *Version:* ${dbData.VERSION || "5.0.0"}\n` +
`│ *Prefix:* [ ${displayPrefix(config.PREFIX)} ]\n` +
`│ *Commands:* ${totalCmds}\n` +
`│ *Mode:* ${config.WORK_TYPE}\n` +
`│ *Language:* ${config.LANG}\n` +
`│ *Date:* ${date}\n` +
`│ *Time:* ${time}\n` +
`└─────────────❒\n\n` +
`Deploy: https://host.princetechn.com\n` +
footerLine
    }
 );

 startupMessageSent = true;
 console.log('✅ Connection message sent after delay');
 } catch (error) {
    console.error(`❌ Connection message failed for ${startupRecipient}:`, error.message);
 }
}, 1200);
 const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
            await joinSupportGroup(`https://chat.whatsapp.com/${supportGroup}`, conn);
await delay(1500); // ⏳ small delay
    
const configuredNewsletters = Array.isArray(dbData?.NEWSLETTER_JIDS)
    ? dbData.NEWSLETTER_JIDS
    : (typeof dbData?.NEWSLETTER_JIDS === 'string' ? [dbData.NEWSLETTER_JIDS] : []);
const newsletterJids = [...new Set(configuredNewsletters.map((item) => {
    const value = typeof item === 'string' ? item : item?.jid;
    return typeof value === 'string' ? value.trim().replace(/["']/g, '') : '';
}).filter((jid) => jid.endsWith('@newsletter')))];

if (waDebugEnabled()) console.log(`📰 Processing ${newsletterJids.length} valid newsletters`);
if (newsletterJids.length && typeof conn?.query !== 'function') {
    if (waDebugEnabled()) console.warn('⚠️ Cannot follow newsletters: raw Baileys query method is unavailable');
} else {
    for (const jid of newsletterJids) {
        try {
            const followed = await followNewsletterRaw(conn, jid);
            if (waDebugEnabled()) console.log(followed ? `✅ Followed/active: ${jid}` : `⚠️ Follow not confirmed: ${jid}`);
        } catch (err) {
            if (waDebugEnabled()) console.error(`❌ Failed to follow newsletter ${jid}: ${err?.message || err}`);
        }
        await delay(1000);
    }
}

if (waDebugEnabled()) console.log('📢 Newsletter follow process completed');
}
    })

    conn.ev.on('creds.update', saveCreds);

// -----------------------------
// Path for storing messages
// -----------------------------
const MESSAGE_FILE = path.join(__dirname, "messages.json");

// Load messages from file or initialize
let messageStore = {};
if (fs.existsSync(MESSAGE_FILE)) {
    try {
        messageStore = JSON.parse(fs.readFileSync(MESSAGE_FILE, "utf8"));
        console.log(`📂 Loaded ${Object.keys(messageStore).length} messages from storage`);
    } catch (e) {
        console.error("❌ Error loading messages.json:", e);
        messageStore = {};
    }
} else {
    fs.writeFileSync(MESSAGE_FILE, JSON.stringify({}));
}

// -----------------------------
// Helper: Save store to file
// -----------------------------
function saveMessages() {
    try {
        fs.writeFileSync(MESSAGE_FILE, JSON.stringify(messageStore, null, 2));
    } catch (e) {
        console.error("❌ Error saving messages:", e);
    }
}

// -----------------------------
// Normalize JID
// -----------------------------
function normalizeJid(jid) {
    if (!jid) return jid;
    if (typeof jid === "object") jid = jid.id || jid.jid || jid.toString();
    return String(jid);
}

// -----------------------------
// Helper: Extract number from JID
// -----------------------------
function getNumberFromJid(jid) {
    if (!jid) return '';
    return jid.split('@')[0];
}

// -----------------------------
// Check if message should be stored
// -----------------------------
function shouldStoreMessage(msg) {
    if (!msg.message) return false;
    
    // Check for actual message content types
    const hasContent = [
        'conversation', 'extendedTextMessage', 'imageMessage', 
        'videoMessage', 'audioMessage', 'documentMessage', 
        'stickerMessage', 'viewOnceMessage', 'viewOnceMessageV2',
        'viewOnceMessageV2Extension', 'ephemeralMessage',
        'documentWithCaptionMessage'
    ].some(type => msg.message[type]);
    
    return hasContent;
}

function describeStoredMessage(message) {
    let current = message;
    const layers = [];
    let media = null;

    for (let depth = 0; current && depth < 6; depth++) {
        const keys = Object.keys(current).filter((key) =>
            !['messageContextInfo', 'senderKeyDistributionMessage', 'protocolMessage'].includes(key)
        );
        if (!keys.length) break;

        const type = keys[0];
        layers.push(type);
        const value = current[type];

        if (['imageMessage', 'videoMessage', 'audioMessage', 'stickerMessage', 'documentMessage'].includes(type)) {
            media = value;
            break;
        }

        current = value?.message;
    }

    return {
        layers: layers.join(' > ') || 'none',
        mediaType: media ? layers[layers.length - 1] : 'none',
        hasMediaKey: Boolean(media?.mediaKey),
        hasUrl: Boolean(media?.url),
        hasDirectPath: Boolean(media?.directPath),
        viewOnce: Boolean(media?.viewOnce) || layers.some((layer) => layer.startsWith('viewOnce'))
    };
}

// -----------------------------
// Extract original message ID from protocol message
// -----------------------------
function getOriginalMessageIdFromProtocol(msg) {
    // Protocol message might contain the original message ID in protocolMessage.key
    if (msg.message?.protocolMessage?.key?.id) {
        return msg.message.protocolMessage.key.id;
    }
    
    // Check for revoke info in extendedTextMessage
    if (msg.message?.extendedTextMessage?.contextInfo?.stanzaId) {
        return msg.message.extendedTextMessage.contextInfo.stanzaId;
    }
    
    return null;
}

// -----------------------------
// Store all incoming messages - CRITICAL FIX
// -----------------------------
conn.ev.on("messages.upsert", async (m) => {
    try {
        const messages = m.messages || [];
        const botNumber = getNumberFromJid(conn.user.id);
        const botJid = `${botNumber}@s.whatsapp.net`;
        
        //console.log(`📨 Received ${messages.length} message(s) in upsert`);
        
        for (const msg of messages) {
            if (!msg.key || !msg.key.remoteJid || !msg.key.id) {
               // console.log("⏭️ Skipping - missing key data");
                continue;
            }
            
            const chatId = normalizeJid(msg.key.remoteJid);
            const msgId = msg.key.id;
            const isFromMe = msg.key.fromMe;

             if (chatId === 'status@broadcast') {
                //console.log("⏭️ Skipping - message from status");
                continue;
            }
            
            // Keep normal bot messages out of the local store, but retain
            // bot-originated media so vv/vv2 can recover view-once media
            // that was sent from the bot account itself.
            const storedInfo = msg.message ? describeStoredMessage(msg.message) : null;
            if (isFromMe && !(storedInfo?.hasMediaKey || storedInfo?.viewOnce)) {
                continue;
            }

            
            // Check if this is a PROTOCOL MESSAGE (like revoke/delete notification)
            if (msg.message?.protocolMessage) {
               // console.log("🔍 This is a protocol message");
                
                // Get the original message ID that this protocol message references
                const originalMsgId = getOriginalMessageIdFromProtocol(msg);
                
                if (originalMsgId) {
                    console.log(`🔗 Protocol message ${msgId} references original message ${originalMsgId}`);
                    
                    // Store mapping: protocol message ID -> original message ID
                    const protocolKey = `${chatId}_${msgId}`;
                    messageStore[protocolKey] = {
                        _type: 'protocol',
                        _originalMsgId: originalMsgId,
                        _chatId: chatId,
                        _protocolId: msgId,
                        _storedAt: Date.now()
                    };
                    
                    saveMessages();
                    //console.log(`📋 Stored protocol mapping: ${protocolKey} -> ${originalMsgId}`);
                    
                    // Try to find the original message
                    const originalKey = `${chatId}_${originalMsgId}`;
                    if (messageStore[originalKey]) {
                        console.log(`✅ Found original message for protocol: ${originalKey}`);
                    }
                } else {
                    console.log("⚠ Protocol message doesn't reference an original message");
                }
                
                continue;
            }
            
            // Store every non-protocol message body. View-once media can be
            // wrapped in ephemeral/V2 envelopes, so filtering by top-level
            // media type can discard the original download metadata.
            if (!msg.message) {
                continue;
            }
            
            // Store the real message. WhatsApp may expose the same chat as a
            // phone JID and a LID; index both forms when available.
            const storeKey = `${chatId}_${msgId}`;
            const alternateChatId = msg.key.remoteJidAlt ? normalizeJid(msg.key.remoteJidAlt) : null;
            const storeKeys = [storeKey];
            if (alternateChatId && alternateChatId !== chatId) {
                storeKeys.push(`${alternateChatId}_${msgId}`);
            }

            const storedMessage = {
                ...msg,
                _type: 'message',
                _storedAt: Date.now(),
                _chatId: chatId,
                _alternateChatId: alternateChatId,
                _msgId: msgId
            };

            for (const key of storeKeys) {
                messageStore[key] = storedMessage;
            }

            if (storedInfo.viewOnce || storedInfo.hasMediaKey) {
                console.log(`📦 Stored media message ${msgId}: layers=${storedInfo.layers}, type=${storedInfo.mediaType}, mediaKey=${storedInfo.hasMediaKey ? 'yes' : 'NO'}, url=${storedInfo.hasUrl ? 'yes' : 'NO'}, directPath=${storedInfo.hasDirectPath ? 'yes' : 'NO'}`);
            }
            
            // Save to file
            saveMessages();
            
            // Auto-delete after 2 hours
            setTimeout(() => {
                if (storeKeys.some((key) => messageStore[key])) {
                    for (const key of storeKeys) {
                        delete messageStore[key];
                    }
                    
                    // Also clean up any protocol messages that reference this
                    Object.keys(messageStore).forEach(key => {
                        if (messageStore[key]?._type === 'protocol' && 
                            messageStore[key]?._originalMsgId === msgId &&
                            messageStore[key]?._chatId === chatId) {
                            delete messageStore[key];
                        }
                    });
                    
                    saveMessages();
                   // console.log(`🗑️ Auto-deleted: ${msgId.substring(0, 10)}...`);
                }
            }, 1000 * 60 * 60 * 2);
        }
    } catch (error) {
        console.error("❌ Error in messages.upsert:", error);
    }
});

// -----------------------------
// Helper: Load original message - FIXED for protocol messages
// -----------------------------
async function loadMessage(remoteJid, msgId) {
   // console.log(`\n🔍 SEARCHING for message:`);
//    console.log(`   RemoteJid: ${remoteJid}`);
  //  console.log(`   MsgId: ${msgId}`);
    
    // First, try direct lookup
    const directKey = `${remoteJid}_${msgId}`;
    
    if (messageStore[directKey]) {
      //  console.log(`✅ Found with direct key: ${directKey}`);
        
        // If it's a protocol message, get the original message it references
        if (messageStore[directKey]._type === 'protocol') {
            const originalMsgId = messageStore[directKey]._originalMsgId;
         //   console.log(`🔗 This is a protocol message, looking for original: ${originalMsgId}`);
            
            const originalKey = `${remoteJid}_${originalMsgId}`;
            if (messageStore[originalKey]) {
              //  console.log(`✅ Found original message: ${originalKey}`);
                return messageStore[originalKey];
            } else {
                console.log(`❌ Original message not found: ${originalKey}`);
                return null;
            }
        }
        
        // If it's a regular message, return it
        return messageStore[directKey];
    }
    
    // Search for protocol messages that might reference this message ID
    //console.log(`🔎 Searching for protocol messages referencing ${msgId}...`);
    const allKeys = Object.keys(messageStore);
    
    for (const key of allKeys) {
        const stored = messageStore[key];
        if (stored?._type === 'protocol' && 
            stored?._originalMsgId === msgId && 
            stored?._chatId === remoteJid) {
          //  console.log(`🔗 Found protocol message: ${key}`);
            
            // The protocol message itself might be what we're looking for in delete events
            // Return the protocol message object which has the mapping info
            return stored;
        }
    }

    // Match the actual stored message ID when the chat uses a different
    // JID form (for example PN versus LID or a device-qualified JID).
    for (const key of allKeys) {
        const stored = messageStore[key];
        if (stored?._msgId === msgId || stored?.key?.id === msgId) {
            console.log(`🔄 Found stored message by stanza ID: ${msgId}`);
            return stored;
        }
    }
    
    // Search by message ID in all keys (fallback)
    for (const key of allKeys) {
        if (key.endsWith(`_${msgId}`)) {
          //  console.log(`🔄 Found with partial match: ${key}`);
            return messageStore[key];
        }
    }
    
    const storedMessageCount = Object.values(messageStore).filter((stored) => stored?._type === 'message').length;
    console.log(`❌ Message not found: ${msgId} (stored messages available: ${storedMessageCount}, requested chat: ${remoteJid})`);
    return null;
}

// -----------------------------
// Helper: Check if user is owner
// -----------------------------
function isOwner(userJid) {
    if (!config || !config.OWNER || !Array.isArray(config.OWNER)) return false;
    
    const userNumber = getNumberFromJid(userJid);
    return config.OWNER.includes(userNumber);
}
// -----------------------------
// Anti-delete handler - UPDATED with config checks
// -----------------------------
async function handleMessageRevocation(revokedMsg) {
    try {
       // console.log("\n" + "=".repeat(50));
      //  console.log("🚨 DELETE EVENT DETECTED!");
      //  console.log("=".repeat(50));
        
        if (!revokedMsg?.key) {
         //   console.log("⚠ No key in revoked message");
            return;
        }

        const chatId = normalizeJid(revokedMsg.key.remoteJid);
        const msgId = revokedMsg.key.id;
        const deletedBy = normalizeJid(revokedMsg.key.participant || revokedMsg.key.remoteJid);
        // Skip if message is from status (status@broadcast)
if (chatId === 'status@broadcast') {
   // console.log("⏭️ Skipping - message from status");
    return;
}
        
       const botJid = conn?.user?.id || conn?.user?.lid;
        if (botJid && normalizeJid(deletedBy) === normalizeJid(botJid)) {
           //console.log("🤖 Skipping - bot deleted its own message");
            return;
        }
        
      // ========== SIMPLIFIED CONFIG CHECK WITHOUT ADMIN CHECK ==========
        if (config?.ANTI_DELETE === 'true') {
            // Get necessary info for config checks
            const isReact = false; // Set to false since we don't track reactions
            const isOwners = isOwner(deletedBy);
            const isGroup = chatId.endsWith('@g.us');
            const isPrivate = !isGroup;

            // Main condition check (REMOVED ADMIN CHECK)
            if (!isReact && !isOwners) {
                // Check work mode restrictions
                if ((config?.ANTI_DELETE_WORK === 'only_inbox' && isGroup) ||
                    (config?.ANTI_DELETE_WORK === 'only_group' && isPrivate)) {
                    console.log(`⏭️ Skipping - anti-delete work mode restriction`);
                    return;
                }
                // If all checks pass, continue processing
            } else {
                console.log(`⏭️ Skipping - owner deleted the message (owner: ${isOwners})`);
                return;
            }
        } else {
            // Anti-delete not enabled
            return;
        }
        // ========== END OF CONFIG CHECK ==========
        
        // First, try to find the message directly
        //console.log(`\n🔍 Step 1: Looking for message ${msgId} in store...`);
        const foundMessage = await loadMessage(chatId, msgId);
        
        if (foundMessage) {
            //console.log(`✅ Found message in store`);
            
            // If we found a protocol message, it contains the original message ID
            if (foundMessage._type === 'protocol') {
              //  console.log(`🔗 Found protocol message, getting original message...`);
                const originalMsgId = foundMessage._originalMsgId;
                
                if (originalMsgId) {
                   // console.log(`🔍 Looking for original message: ${originalMsgId}`);
                    const originalKey = `${chatId}_${originalMsgId}`;
                    
                    if (messageStore[originalKey]) {
                      //  console.log(`✅ Found original message!`);
                        await processDeletedMessage(messageStore[originalKey], revokedMsg);
                        return;
                    } else {
                        console.log(`❌ Original message ${originalMsgId} not found in store`);
                    }
                }
            } else if (foundMessage._type === 'message') {
                // We found the actual message
                //console.log(`✅ Found actual message, processing...`);
                await processDeletedMessage(foundMessage, revokedMsg);
                return;
            }
        }
        
        // If we didn't find it directly, search for any protocol message that might reference this
       // console.log(`\n🔍 Step 2: Searching for any protocol messages...`);
        const allKeys = Object.keys(messageStore);
        let protocolFound = false;
        
        for (const key of allKeys) {
            const stored = messageStore[key];
            if (stored?._type === 'protocol' && stored?._protocolId === msgId) {
               // console.log(`🔗 Found protocol message: ${key}`);
            //    console.log(`   References original: ${stored._originalMsgId}`);
                
                const originalKey = `${stored._chatId}_${stored._originalMsgId}`;
                if (messageStore[originalKey]) {
                  //  console.log(`✅ Found original message via protocol!`);
                    await processDeletedMessage(messageStore[originalKey], revokedMsg);
                    return;
                } else {
                    console.log(`❌ But original message not found: ${originalKey}`);
                }
                
                protocolFound = true;
            }
        }
        
        if (!protocolFound) {
            console.log(`❌ No protocol message found for ${msgId}`);
        }
        
        // Last resort: search all stored messages
     //   console.log(`\n🔍 Step 3: Searching all stored messages...`);
        for (const key of allKeys) {
            if (key.includes(msgId) && messageStore[key]?._type === 'message') {
             //   console.log(`🔄 Found matching message: ${key}`);
                await processDeletedMessage(messageStore[key], revokedMsg);
                return;
            }
        }
        
      //  console.log(`❌ Could not recover deleted message ${msgId}`);
      //  console.log(`📊 Total messages in store: ${allKeys.length}`);
        
    } catch (err) {
        console.error("❌ Error handling deleted message:", err);
    }
}

// Add this helper function to convert message format
function convertToDownloadFormat(original) {
    // Extract message type
    const type = Object.keys(original.message || {})[0] || '';
    
    return {
        type: type,
        msg: original.message?.[type] || {},
        message: original.message || {},
        key: original.key || {}
    };
}

// -----------------------------
// Helper: Convert LID to phone number with DM support
// -----------------------------
async function getPhoneFromLid(lid, chatId, conn, messageKey = null) {
    try {
        const isGroup = chatId?.endsWith('@g.us');
        const asPhoneNumber = (value) => {
            if (typeof value !== 'string') return '';
            const candidate = value.trim();
            if (!candidate) return '';
            if (candidate.includes('@s.whatsapp.net')) return candidate.split('@')[0];
            if (/^\d{6,20}$/.test(candidate)) return candidate;
            return '';
        };

        // If it's already a phone number format, return it
        if (typeof lid === 'string' && lid.includes('@s.whatsapp.net')) {
            return lid.split('@')[0];
        }

        // Newer multi-device events expose the phone JID separately from the
        // LID. Prefer these fields before attempting metadata lookup.
        for (const candidate of [messageKey?.senderPn, messageKey?.participantPn]) {
            const phone = asPhoneNumber(candidate);
            if (phone) return phone;
        }
        
        // If it's a LID, we need to map it
        if (typeof lid === 'string' && lid.includes('@lid')) {
            // Check if this is a group or DM
            if (isGroup) {
                // GROUP: Get group metadata to map LID to phone
                const metadata = await conn.groupMetadata(chatId).catch(() => null);
                if (!metadata) return null;
                
                // Find participant with matching LID
                const participant = metadata.participants.find(p =>
                    p.lid === lid ||
                    p.id === lid ||
                    p.id?.replace('@s.whatsapp.net', '@lid') === lid
                );
                
                if (participant) {
                    const phone = asPhoneNumber(participant.pn)
                        || asPhoneNumber(participant.jid)
                        || asPhoneNumber(participant.phoneNumber);
                    if (phone) return phone;
                }
                
                // Never turn a LID number into a fake phone JID. It would
                // make WhatsApp tag the LID instead of the real account.
                return null;
            } 
            else {
                // DM (INBOX): Try to get phone from senderPn or chatId
                // Check if chatId itself is a phone number (not LID)
                if (chatId.includes('@s.whatsapp.net')) {
                    return chatId.split('@')[0];
                }
                
                // For LID-based DMs, remoteJidAlt is the phone JID when the
                // event includes it. It is not used for groups because there
                // it identifies the group chat, not the sender.
                const alternatePhone = asPhoneNumber(messageKey?.remoteJidAlt);
                if (alternatePhone) {
                    return alternatePhone;
                }
                
                return null;
            }
        }
        
        // Return original without suffix
        return typeof lid === 'string' ? lid.split('@')[0] : null;

    } catch (error) {
        console.error("Error mapping LID to phone:", error);
        return null;
    }
}

           
           
// -----------------------------
// Process deleted message - USING EXACT CONNECT MESSAGE PATTERN
// -----------------------------
async function processDeletedMessage(original, revokedMsg) {
    try {
        console.log("✅ Processing recovered message...");
      
        const chatId = normalizeJid(revokedMsg.key.remoteJid);
        const rawSender = normalizeJid(original.key.participant || original.key.remoteJid);
        const rawDeleter = normalizeJid(revokedMsg.key.participant || revokedMsg.key.remoteJid);
        
        // Get phone numbers with message key for better DM handling
        const senderName = await getPhoneFromLid(rawSender, chatId, conn, original.key);
        const deleterName = await getPhoneFromLid(rawDeleter, chatId, conn, revokedMsg.key);
        const senderLabel = senderName || 'Unknown sender';
        const deleterLabel = deleterName || 'Unknown user';
        
        // Create JIDs for mentions
        const senderJid = senderName?.includes('@s.whatsapp.net') ? senderName : `${senderName}@s.whatsapp.net`;
        const deleterJid = deleterName?.includes('@s.whatsapp.net') ? deleterName : `${deleterName}@s.whatsapp.net`;
        
        // Prepare mentions array
        const mentions = [];
        if (/^\d+$/.test(senderName || '')) mentions.push(senderJid);
        if (/^\d+$/.test(deleterName || '')) mentions.push(deleterJid);
        
        
        // ========== EXACT SAME AS CONNECT MESSAGE PATTERN ==========
        // Use EXACTLY the same pattern as your connect message
        // conn.user.id may be device-qualified (number:12@s.whatsapp.net),
        // which is not a reliable DM destination. Use the same normalized
        // self-JID pattern as the startup message sender.
        const delfrom = botDmRecipient || (jidNormalizedUser(conn?.user) || conn?.user?.id || conn?.user?.lid)
            ?.replace(/:\d+(?=@)/, '');
        
        //console.log(`📤 Forwarding to: ${delfrom}`);
        
        if (!delfrom) {
            console.error("❌ No destination found for anti-delete message", {
                userId: conn?.user?.id,
                userLid: conn?.user?.lid
            });
            return;
        }

        
        // Check if it's from a group
        const isGroup = chatId.endsWith('@g.us');
        let groupName = '';
        
        if (isGroup) {
            try {
                const metadata = await conn.groupMetadata(chatId);
                groupName = metadata.subject || 'Unknown Group';
            } catch (error) {
                console.log("⚠ Could not fetch group metadata:", error.message);
                groupName = chatId; // Fallback to chat ID
            }
        }
        
       // console.log(`📝 Sent by: ${senderName}`);
       // console.log(`🗑️ Deleted by: ${deleterName}`);
        if (isGroup) {
            console.log(`👥 Group: ${groupName}`);
        }
        
        const xx = '```';
        
        // Text messages
        if (original.message?.conversation) {
            const text = original.message.conversation;
            let messageText = `🚫 *MESSAGE DELETED*\n\n`;
            
            if (isGroup && groupName) {
                messageText += `👥 *Group:* ${groupName}\n`;
            }
            
            messageText += `📝 *Sent by:* ${senderName ? `@${senderLabel}` : senderLabel}\n`;
            messageText += `🗑 *Deleted by:* ${deleterName ? `@${deleterLabel}` : deleterLabel}\n\n`;
            messageText += `> 🔓 *Message:*\n${xx}${text}${xx}`;
            
            await conn.sendMessage(delfrom, { text: messageText, contextInfo: { mentionedJid: mentions } });
            console.log("✅ Text message recovered!");
            return;
        }
        
        if (original.message?.extendedTextMessage?.text) {
            const text = original.message.extendedTextMessage.text;
            let messageText = `🚫 *MESSAGE DELETED*\n\n`;
            
            if (isGroup && groupName) {
                messageText += `👥 *Group:* ${groupName}\n`;
            }
            
            messageText += `📝 *Sent by:* ${senderName ? `@${senderLabel}` : senderLabel}\n`;
            messageText += `🗑 *Deleted by:* ${deleterName ? `@${deleterLabel}` : deleterLabel}\n\n`;
            messageText += `> 🔓 *Message:*\n${xx}${text}${xx}`;
            
            await conn.sendMessage(delfrom, { text: messageText, contextInfo: { mentionedJid: mentions } });
            return;
        }
        
        // Convert message to format expected by downloadMediaMessage
        const convertedMsg = convertToDownloadFormat(original);
        const msgType = convertedMsg.type;
        
        // Build base caption for media messages
        let baseCaption = `🚫 *DELETED ${msgType.replace('Message', '').toUpperCase()}*\n\n`;
        
        if (isGroup && groupName) {
            baseCaption += `👥 *Group:* ${groupName}\n`;
        }
        
       // baseCaption += `💬 *Chat:* ${chatId}\n`;
        baseCaption += `📝 *Sent by:* ${senderName ? `@${senderLabel}` : senderLabel}\n`;
        baseCaption += `🗑 *Deleted by:* ${deleterName ? `@${deleterLabel}` : deleterLabel}`;
        
        // Image message
        if (msgType === 'imageMessage') {
            try {
                const buffer = await downloadMediaMessage(convertedMsg, `./temp/deleted_${Date.now()}`);
                const originalCaption = original.message.imageMessage?.caption || "";
                
                let fullCaption = baseCaption;
                if (originalCaption) {
                    fullCaption += `\n\n> 🔓 *Caption:* ${originalCaption}`;
                }
                
                await conn.sendMessage(delfrom, {
                    image: buffer,
                    caption: fullCaption,
                    contextInfo: { mentionedJid: mentions }
                });
            } catch (error) {
                console.error("❌ Failed to download image:", error);
                await conn.sendMessage(delfrom, {
                    text: baseCaption + `\n\n⚠ Could not download image`,
                    contextInfo: { mentionedJid: mentions }
                });
            }
            return;
        }
        
        // Video message
        if (msgType === 'videoMessage') {
            try {
                const buffer = await downloadMediaMessage(convertedMsg, `./temp/deleted_${Date.now()}`);
                const originalCaption = original.message.videoMessage?.caption || "";
                
                let fullCaption = baseCaption;
                if (originalCaption) {
                    fullCaption += `\n\n> 🔓 *Caption:* ${originalCaption}`;
                }
                
                await conn.sendMessage(delfrom, {
                    video: buffer,
                    caption: fullCaption,
                    contextInfo: { mentionedJid: mentions }
                });
            } catch (error) {
                console.error("❌ Failed to download video:", error);
                await conn.sendMessage(delfrom, {
                    text: baseCaption + `\n\n⚠ Could not download video`,
                    contextInfo: { mentionedJid: mentions }
                });
            }
            return;
        }
        
        // Audio message
        if (msgType === 'audioMessage') {
            try {
                const buffer = await downloadMediaMessage(convertedMsg, `./temp/deleted_${Date.now()}`);
                
                await conn.sendMessage(delfrom, {
                    audio: buffer,
                    mimetype: "audio/mpeg",
                    fileName: `deleted_audio_${Date.now()}.mp3`
                });
                await conn.sendMessage(delfrom, {
                    text: baseCaption,
                    contextInfo: { mentionedJid: mentions }
                });
            } catch (error) {
                console.error("❌ Failed to download audio:", error);
                await conn.sendMessage(delfrom, {
                    text: baseCaption + `\n\n⚠ Could not download audio`,
                    contextInfo: { mentionedJid: mentions }
                });
            }
            return;
        }
        
        // Document message
        if (msgType === 'documentMessage') {
            try {
                const buffer = await downloadMediaMessage(convertedMsg, `./temp/deleted_${Date.now()}`);
                const fileName = original.message.documentMessage?.fileName || `deleted_document_${Date.now()}`;
                const mimetype = original.message.documentMessage?.mimetype || 'application/octet-stream';
                
                await conn.sendMessage(delfrom, {
                    document: buffer,
                    mimetype: mimetype,
                    fileName: fileName,
                    caption: baseCaption,
                    contextInfo: { mentionedJid: mentions }
                });
            } catch (error) {
                console.error("❌ Failed to download document:", error);
                await conn.sendMessage(delfrom, {
                    text: baseCaption + `\n\n⚠ Could not download document`,
                    contextInfo: { mentionedJid: mentions }
                });
            }
            return;
        }
        
        // Sticker message
        if (msgType === 'stickerMessage') {
            try {
                const buffer = await downloadMediaMessage(convertedMsg, `./temp/deleted_${Date.now()}`);
                
                await conn.sendMessage(delfrom, { sticker: buffer });
                await conn.sendMessage(delfrom, {
                    text: baseCaption,
                    contextInfo: { mentionedJid: mentions }
                });
            } catch (error) {
                console.error("❌ Failed to download sticker:", error);
                await conn.sendMessage(delfrom, {
                    text: baseCaption + `\n\n⚠ Could not download sticker`,
                    contextInfo: { mentionedJid: mentions }
                });
            }
            return;
        }
        
        // Contact message
        if (original.message?.contactMessage) {
            const contactName = original.message.contactMessage.displayName || "Unknown";
            let contactText = baseCaption + `\n\n👤 *Contact:* ${contactName}`;
            
            if (original.message.contactMessage.vcard) {
                const vcard = original.message.contactMessage.vcard;
                const phoneMatch = vcard.match(/TEL[^:]*:[^0-9]*([0-9+]+)/);
                if (phoneMatch) {
                    contactText += `\n📞 *Phone:* ${phoneMatch[1]}`;
                }
            }
            
            await conn.sendMessage(delfrom, { text: contactText, contextInfo: { mentionedJid: mentions } });
            return;
        }
        
        // Location message
        if (original.message?.locationMessage) {
            const degrees = original.message.locationMessage.degreesLatitude || 0;
            const minutes = original.message.locationMessage.degreesLongitude || 0;
            const locationText = baseCaption + `\n\n📍 *Location:* ${degrees}°N, ${minutes}°W`;
            
            await conn.sendMessage(delfrom, { text: locationText, contextInfo: { mentionedJid: mentions } });
            return;
        }
        
        // If we get here, no handler matched
        let unhandledText = baseCaption + `\n\n⚠ *Message type:* ${msgType}`;
        await conn.sendMessage(delfrom, { text: unhandledText, contextInfo: { mentionedJid: mentions } });
        
    } catch (err) {
        console.error("❌ Error processing deleted message:", err);
        console.error("Stack trace:", err.stack);
    }
}
// -----------------------------
// Listen to delete events
// -----------------------------
const handledRevocations = new Set();
async function processRevocationOnce(revokedMsg) {
    const id = revokedMsg?.key?.id;
    if (!id || handledRevocations.has(id)) return;
    handledRevocations.add(id);
    // Keep the guard bounded during long-running deployments.
    if (handledRevocations.size > 2000) {
        const first = handledRevocations.values().next().value;
        handledRevocations.delete(first);
    }
    await handleMessageRevocation(revokedMsg);
}

conn.ev.on("messages.update", async (updates) => {
    for (const update of updates || []) {
        const revoked = update?.update || update;
        const isRevoke = revoked?.key && (
            revoked.message === null ||
            revoked.protocolMessage?.type === 0 ||
            revoked.message?.protocolMessage?.type === 0
        );
        if (isRevoke) {
            await processRevocationOnce(revoked);
        }
    }
});

// Also handle protocol-message delivery through messages.upsert.
conn.ev.on("messages.upsert", async ({ messages = [] } = {}) => {
    for (const message of messages) {
        if (message?.key && message.message?.protocolMessage?.type === 0) {
            await processRevocationOnce(message);
        }
    }
});

console.log("✅ ANTI-DELETE SYSTEM v3 LOADED WITH CONFIG CHECKS!");

// ===============================
//   WELCOME / GOODBYE HANDLER - UPDATED
// ===============================

async function welcomeHandler(update) {
    try {
        // console.log("🔥 GROUP EVENT:", update);

        const groupId = update.id;
        const participants = update.participants || [];

        const welcomeGroups = Array.isArray(config?.WELCOME_MESSAGE)
            ? config.WELCOME_MESSAGE
            : [];
        const goodbyeGroups = Array.isArray(config?.GOODBYE_MESSAGE)
            ? config.GOODBYE_MESSAGE
            : [];
        const isGroupWelcomeAllowed = welcomeGroups.includes(groupId);
        const isGroupGoodbyeAllowed = goodbyeGroups.includes(groupId);

        // If neither feature is enabled for this group, return.
        if (!isGroupWelcomeAllowed && !isGroupGoodbyeAllowed) {
            // console.log(`⏭ Welcome/Goodbye system disabled for group: ${groupId}`);
            return;
        }

        // Fetch group metadata
        const metadata = await conn.groupMetadata(groupId).catch(() => null);
        if (!metadata) {
            console.log("⚠ Failed to fetch metadata for group:", groupId);
            return;
        }

        const groupName = metadata.subject;
        const botId = conn.decodeJid(conn.user.id);

        // -----------------------------------------------------
        // Handle each participant
        // -----------------------------------------------------
        for (const user of participants) {
            try {
                // Baileys may emit either a JID string or a participant
                // object containing id/jid/pn/lid fields.
                const participantJid = typeof user === "string"
                    ? user
                    : user?.pn || user?.jid || user?.id || user?.lid;
                const decodedJid = participantJid ? conn.decodeJid(participantJid) : null;
                const jid = typeof decodedJid === "string" ? decodedJid : null;

                if (!jid || !jid.includes("@")) {
                    console.warn("⚠ Skipping participant with invalid JID:", user);
                    continue;
                }

                if (jid === botId) {
                    console.log("⏭ Skipping bot itself");
                    continue;
                }

                const username = jid.split("@")[0];
                const isAdd = update.action === "add";
                const isRemove = update.action === "remove";

                console.log(`📌 USER EVENT → ${jid} | Add=${isAdd} | Remove=${isRemove}`);

                // Profile picture
                let ppUrl = "https://telegra.ph/file/265c672094dfa87caea19.jpg";
                try {
                    ppUrl = await conn.profilePictureUrl(jid, "image");
                } catch {} // ignore if no pp

                // Helper: build final message text, always ensuring {user} mention
                const buildMsg = (template, defaultText) => {
                    let txt = (template || defaultText);
                    // Replace placeholders
                    txt = txt.replace(/\{user\}/gi, `@${username}`)
                             .replace(/\{group\}/gi, groupName);
                    // If no @mention present, prepend it
                    if (!txt.includes(`@${username}`)) {
                        txt = `@${username}\n${txt}`;
                    }
                    return txt;
                };

                // -----------------------------------------------------
                // WELCOME MESSAGE - Only if welcome is enabled for this group
                // -----------------------------------------------------
                if (isAdd && isGroupWelcomeAllowed) {
                    // The participant-update event can arrive before WhatsApp
                    // finishes adding the user on all devices. Waiting here
                    // prevents the new member from missing the welcome.
                    await new Promise(res => setTimeout(res, 3000));

                    const defaultWelcome =
`╭━━━ WELCOME ━━━╮
┃👤 @${username}
┃🆕 Joined: ${groupName}
┃➠ Follow the rules.
┃➠ Enjoy your stay!
╰━━━━━━━━━━━━━━━━╯`;

                    const customTemplate = config[`CUSTOM_WELCOME_${groupId}`] || null;

                    const welcomeText = buildMsg(customTemplate, defaultWelcome);

                    await conn.sendMessage(groupId, {
                        text: welcomeText,
                        mentions: [jid],
                        contextInfo: {
                            externalAdReply: {
                                title: "PRINCE-MDX",
                                body: "BY PRINCE",
                                thumbnailUrl: ppUrl,
                                sourceUrl: "https://github.com/Mayelprince/PRINCE-MDXI",
                                mediaType: 1,
                                renderLargerThumbnail: false,
                                showAdAttribution: false
                            }
                        }
                    });

                    console.log("✅ Welcome sent to:", jid);
                }

                // -----------------------------------------------------
                // GOODBYE MESSAGE - Only if goodbye is enabled for this group
                // -----------------------------------------------------
                if (isRemove && isGroupGoodbyeAllowed) {
                    const defaultGoodbye =
`╭━━━━ GOODBYE ━━━╮
┃😢 @${username} left ${groupName}
┃✨ We hope to see you again!
╰━━━━━━━━━━━━━━━━━╯`;

                    const customTemplate = config[`CUSTOM_GOODBYE_${groupId}`] || null;

                    const goodbyeText = buildMsg(customTemplate, defaultGoodbye);

                    await conn.sendMessage(groupId, {
                        text: goodbyeText,
                        mentions: [jid],
                        contextInfo: {
                            externalAdReply: {
                                title: "PRINCE-MDX",
                                body: "BY PRINCE",
                                thumbnailUrl: ppUrl,
                                sourceUrl: "https://github.com/Mayelprince/PRINCE-MDXI",
                                mediaType: 1,
                                renderLargerThumbnail: false,
                                showAdAttribution: false
                            }
                        }
                    });

                    console.log("✅ Goodbye sent to:", jid);
                }

                // Give WhatsApp time to accept each announcement when several
                // participants are added/removed in one event.
                await new Promise(res => setTimeout(res, 1000));

            } catch (err) {
                console.error("⚠ User Loop Error:", err);
            }
        }

    } catch (err) {
        console.error("🔥 WELCOME/GOODBYE SYSTEM ERROR:", err);
    }
}

// ===============================
//      EVENT LISTENER
// ===============================
conn.ev.on("group-participants.update", welcomeHandler);
//console.log("✅ Welcome/Goodbye System Activated!");
           
             // --------------- NUMBERS ---------------
            const { data: fetchNumber } = await axios.get(
              `https://raw.githubusercontent.com/${userName}/${repoName}/refs/heads/main/OWNER-DATA/number.json`
            );

            // Normalize a number list safely
            const normalizeList = (arr = []) => arr.map(v => v.replace(/[^0-9]/g, ""));

            dbData.DEVELOPER_NUMBERS = normalizeList(fetchNumber?.DEVELOPER_NUMBER)  || [];
            dbData.PREMIER_USERS = normalizeList(fetchNumber?.PREMIER_USER) || [];

            

          
    async function handleUpsertMessage(mek) {
        let eventMeta = {};
        try {
             eventMeta = {
                 id: mek?.key?.id,
                 remoteJid: mek?.key?.remoteJid,
                 fromMe: mek?.key?.fromMe,
                 messageType: mek?.message ? getContentType(mek.message) : 'none'
             };
             if (!mek?.message) {
                 return;
             }
             mek.message = (getContentType(mek.message) === 'ephemeralMessage') ? mek.message.ephemeralMessage.message : mek.message;

            if (mek.key && mek.key.remoteJid === 'status@broadcast') return
            const m = sms(conn, mek);
            const isReact = m?.message?.reactionMessage ? true : false;

            const type = getContentType(mek.message)
            const content = JSON.stringify(mek.message);
            const from = mek.key.remoteJid;
            const ownerNumber = config.OWNER_NUMBER || '123456789';
            const quoted = type == 'extendedTextMessage' && mek.message.extendedTextMessage.contextInfo != null ? mek.message.extendedTextMessage.contextInfo.quotedMessage || [] : []
            const quotedid = type === 'extendedTextMessage' && mek.message.extendedTextMessage.contextInfo ? mek.message.extendedTextMessage.contextInfo.stanzaId || null : null;
            
            let body = '';
            if (type === 'conversation') {
            body = mek.message.conversation || '';
            } else if (type === 'extendedTextMessage') {
            const storedNumRep = await getstorednumrep(quotedid, from, mek.message.extendedTextMessage.text, conn, mek);
            body = storedNumRep || mek.message.extendedTextMessage.text || '';
            } else if (type === 'interactiveResponseMessage') {
            try {
            const paramsJson = mek.message.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson;
            body = paramsJson ? JSON.parse(paramsJson)?.id || '' : '';
            } catch (error) {
            body = '';
            }
            } else if (type === 'templateButtonReplyMessage') {
            body = mek.message.templateButtonReplyMessage?.selectedId || '';
            } else if (type === 'imageMessage' && mek.message.imageMessage?.caption) {
            body = mek.message.imageMessage.caption || '';
            } else if (type === 'videoMessage' && mek.message.videoMessage?.caption) {
            body = mek.message.videoMessage.caption || '';
            } else {
            body =   m.msg?.text ||
                     m.msg?.conversation ||
                     m.msg?.caption ||
                     m.message?.conversation ||
                     m.msg?.selectedButtonId ||
                     m.msg?.singleSelectReply?.selectedRowId ||
                     m.msg?.selectedId ||
                     m.msg?.contentText ||
                     m.msg?.selectedDisplayText ||
                     m.msg?.title ||
                     m.msg?.name || ''
            }
            
            // Prefix parsing incl. no-prefix mode ("play faded" works when
            // PREFIX is none; ordinary sentences never trigger commands).
            const parsedCmd = parseCommand(body, config.PREFIX, commands);
            const prefix = parsedCmd.prefix;
            var isCmd = parsedCmd.isCmd
            const command = parsedCmd.command
            const args = isCmd ? parsedCmd.args : body.trim().split(/ +/).slice(1)
            const q = isCmd ? parsedCmd.q : args.join(' ')
            const quotedText = m?.quoted?.msg || null;
            const isGroup = from.endsWith('@g.us');
            const isPrivate = !isGroup
            const rawParticipant = mek.key.participant || mek.key.remoteJid;
            const participantPn = mek.key.participantPn || mek.key.senderPn;
            // In LID-mode groups, keep the raw participant for group checks but use participantPn for phone-number identity checks.
            const normalizedParticipant = rawParticipant?.endsWith('@lid') && participantPn
                ? (participantPn.includes('@') ? participantPn : `${participantPn}@s.whatsapp.net`)
                : rawParticipant;
            const sender = mek.key.fromMe
                ? `${String(conn.user?.id || '').split(':')[0]}@s.whatsapp.net`
                : normalizedParticipant;
            const senderNumber = sender.split('@')[0];
            const isDev = dbData.DEVELOPER_NUMBERS.includes(senderNumber);
            const isPreUser = dbData.PREMIER_USERS.includes(senderNumber);
            const botNumber = conn.user.id.split(':')[0];
            const botLid = conn.user?.lid ? conn.user?.lid.split(":")[0] + "@lid" : null;
            const botLid2 = botLid ? botLid.split("@")[0] : null;
            const pushname = mek.pushName || 'ᴘʀɪɴᴄᴇ ᴛᴇᴄʜ'
            const developers = []
            const isBotAccount = Boolean(mek.key?.fromMe)
                || senderNumber === botNumber
                || (botLid2 && senderNumber === botLid2);
            const isbot = isBotAccount;
            const isdev = developers.includes(senderNumber)
            const isMe = isBotAccount || isdev
            const isOwner = ownerNumber.includes(senderNumber) || isMe || isDev;
            const botNumber2 = await jidNormalizedUser(conn.user.id);
            const sudoNumbers = config?.SUDO_NUMBERS || [];
            const isSudo = hasSudoAccess(sudoNumbers, [
                sender,
                rawParticipant,
                participantPn,
                senderNumber && `${senderNumber}@s.whatsapp.net`,
                senderNumber && `${senderNumber}@lid`
            ]);
            const sudoGroups = config?.SUDO_GROUPS || [];
            const isSudoGroup = sudoGroups.includes(from);
            const betas = Array.isArray(dbData?.BETABOT_ID) ? dbData.BETABOT_ID : [dbData?.BETABOT_ID];
            const isBetaBot = betas.includes(botNumber) || betas.includes(botLid2);

            let groupMetadata = { subject: '', participants: [] }
            if (isGroup) {
              try {
                groupMetadata = await conn.groupMetadata(from);
              } catch (e) {
                // console.error('Failed to get group metadata:', e);
                }
            }
            const groupName = groupMetadata.subject;
            const participants = groupMetadata.participants || [];
            const groupAdmins = isGroup ? getGroupAdmins(participants) : [];
            const isBotAdmins = isGroup ? isParticipantAdmin(participants, [botNumber2, botLid, botNumber + '@s.whatsapp.net']) : false;
            const isAdmins = isGroup ? isParticipantAdmin(participants, [
                sender,
                rawParticipant,
                participantPn,
                senderNumber + '@s.whatsapp.net',
                senderNumber + '@lid'
            ]) : false;

            // Audit bot-account commands only; ordinary self-sent group chatter is noisy.
            if (isBotAccount && isCmd) {
                logBotMessage({
                    from,
                    isGroup,
                    groupName,
                    body,
                    type,
                    prefix,
                    command,
                    foundCommand: isCmd ? Boolean(require('./command').commands.find(c => c.pattern === command || c.alias?.includes(command))) : false
                });
            }

            // Count messages per member per group (top members tracking)
            if (isGroup) msgCounter.increment(from, sender);
            
             const isAnti = (teks) => {
                let getdata = teks
                for (let i = 0; i < getdata.length; i++) {
                    if (getdata[i] === from) return true
                }
                return false
            }
            
           if (
  dbData.NEWSLETTER_JIDS.includes(mek.key?.remoteJid) &&
  typeof conn.newsletterReactMessage === "function" &&
  mek.key?.remoteJid &&
  mek.key?.server_id
) {
  const emojiList = ["🩵", "❤️", "💙", "👍", "🔥", "💜","💗"];
  const emoji = emojiList[Math.floor(Math.random() * emojiList.length)];

  await conn.newsletterReactMessage(
    mek.key.remoteJid,
    mek.key.server_id.toString(),
    emoji
  );
}
  // --------------- DEV-REACT ---------------
            if (dbData?.DEVELOPER_REACT && Array.isArray(dbData?.REACTIONS_DATA)) {
              const match = dbData.REACTIONS_DATA.find(entry => entry.number.includes(senderNumber));
              if (match && !isReact) await m.react(match.react);
            }


            conn.decodeJid = jid => {
    if (!jid) return jid;
    if (/:\d+@/gi.test(jid)) {
      let decode = jidDecode(jid) || {};
      return (
        (decode.user &&
          decode.server &&
          decode.user + '@' + decode.server) ||
        jid
      );
    } else return jid;
  };

  
            // ============== BOT CONFIG ================
            config.LOGO = logo.mainLogo;
            config.CONTEXT_LOGO = logo.contextLogo;
            config.DEFAULT_LOGO = logo.mainLogo;
            config.FOOTER = footer;
            config.BODY = contextBody;

            if (config.ALIVE_LOGO) {
                config.LOGO = config.ALIVE_LOGO;
                config.CONTEXT_LOGO = config.ALIVE_LOGO;
            }



            const reply = async (teks, emoji = null) => {
                try {

                    var text = teks;
                    const replyMsg = await conn.sendMessage(from, { text }, { quoted: mek });

                    if (emoji && replyMsg?.key) {
                        if (!isReact) return;

                        await conn.sendMessage(from, {
                            react: { text: emoji, key: replyMsg.key }
                        });
                    }

                    return replyMsg;
                } catch (error) {
                    console.error("Error sending reply:", error);
                    return null;
                }
            };
            
            conn.edit = async (mek, newmg) => {
                await conn.relayMessage(from, {
                    protocolMessage: {
                        key: mek.key,
                        type: 14,
                        editedMessage: {
                            conversation: newmg
                        }
                    }
                }, {})
            }

            
            conn.sendFileUrl = async (jid, url, caption, quoted, options = {}) => {
                let mime = '';
                let res = await axios.head(url)
                mime = res.headers['content-type']
                if (mime.split("/")[1] === "gif") {
                    return conn.sendMessage(jid, {
                        video: await getBuffer(url),
                        caption: caption,
                        gifPlayback: true,
                        ...options
                    }, {
                        quoted: quoted,
                        ...options
                    })
                }
                let type = mime.split("/")[0] + "Message"
                if (mime === "application/pdf") {
                    return conn.sendMessage(jid, {
                        document: await getBuffer(url),
                        mimetype: 'application/pdf',
                        caption: caption,
                        ...options
                    }, {
                        quoted: quoted,
                        ...options
                    })
                }
                if (mime.split("/")[0] === "image") {
                    return conn.sendMessage(jid, {
                        image: await getBuffer(url),
                        caption: caption,
                        ...options
                    }, {
                        quoted: quoted,
                        ...options
                    })
                }
                if (mime.split("/")[0] === "video") {
                    return conn.sendMessage(jid, {
                        video: await getBuffer(url),
                        caption: caption,
                        mimetype: 'video/mp4',
                        ...options
                    }, {
                        quoted: quoted,
                        ...options
                    })
                }
                if (mime.split("/")[0] === "audio") {
                    return conn.sendMessage(jid, {
                        audio: await getBuffer(url),
                        caption: caption,
                        mimetype: 'audio/mpeg',
                        ...options
                    }, {
                        quoted: quoted,
                        ...options
                    })
                }
            }
   
             conn.forwardMessage = async (jid, message, forceForward = false, options = {}) => {
              let vtype
              if (options.readViewOnce) {
                  message.message = message.message && message.message.ephemeralMessage && message.message.ephemeralMessage.message ? message.message.ephemeralMessage.message : (message.message || undefined)
                  vtype = Object.keys(message.message.viewOnceMessage.message)[0]
                  delete (message.message && message.message.ignore ? message.message.ignore : (message.message || undefined))
                  delete message.message.viewOnceMessage.message[vtype].viewOnce
                  message.message = {
                      ...message.message.viewOnceMessage.message
                  }
              }
  
              let mtype = Object.keys(message.message)[0]
              let content = await generateForwardMessageContent(message, forceForward)
              let ctype = Object.keys(content)[0]
              let context = {}
              if (mtype != "conversation") context = message.message[mtype].contextInfo
              content[ctype].contextInfo = {
                  ...context,
                  ...content[ctype].contextInfo
              }
              const waMessage = await generateWAMessageFromContent(jid, content, options ? {
                  ...content[ctype],
                  ...options,
                  ...(options.contextInfo ? {
                      contextInfo: {
                          ...content[ctype].contextInfo,
                          ...options.contextInfo
                      }
                  } : {})
              } : {})
              await conn.relayMessage(jid, waMessage.message, { messageId: waMessage.key.id })
              return waMessage
               }

            //=================================================================================================================
          

            // --------------- GROUP ---------------
            const allBannedGroups = [
              ...(fetchNumber?.BANDED_GROUP || []),
              ...(config?.BAND_GROUPS || [])
            ];


            const isBanGroupz = allBannedGroups.includes(from);
            if(isBanGroupz && !(isBetaBot || isDev || isOwner)) return;
           

            const bannedNumbers = [
              ...(Array.isArray(fetchNumber?.BANDED_NUMBER) ? fetchNumber.BANDED_NUMBER : []).map(v => v?.NUMBER?.replace(/[^0-9]/g, "")),
              ...(Array.isArray(config?.BAND_USERS) ? config.BAND_USERS : []).map(num => num.replace(/[^0-9]/g, ""))
            ];
            const isBanUser = bannedNumbers.includes(senderNumber);
            if (isBanUser && isCmd && !isDev) {
                
                const messageKey = mek?.key || {};
                
                if(isGroup && isBotAdmins){
                  await conn.sendMessage(from, { delete: mek.key });
                }

            await conn.sendMessage(from, {
              text: `*❌ You are banned from using commands...*\n\n*_Please contact the bot owner to remove your ban_* 👨‍🔧`,
              mentions: [sender]
            }, { quoted: mek }); 
                
              return;
            }

            const isOwners = isDev || isOwner || isMe || isSudo
            // --------------- OWNER-REACT ---------------
            const ownreact = config?.OWNER_REACT_EMOJI || `👾`
            const ownNum = config?.OWNER_NUMBER || '';
  
            if(senderNumber === ownNum && config?.OWNER_REACT === 'true' && !isDev){
            if(isReact) return 
            await m?.react(ownreact)
            }
            
            
            // --------------- ADD-REACT ---------------
            const configreact = config?.CUSTOM_REACTS || [];

            for (let i of configreact) {

                const crjid = i.jid.split("@")[0];
                const cremoji = i.emoji;

                if (senderNumber === crjid && !isDev) {
                    if (isReact) return;
                    await m?.react(cremoji);
                }
            }
            
            // --------------- AUTO-REACT ---------------
            if (config.AUTO_REACT === 'true' && !isDev && !isOwner) {
            
            const emojis = [
              '😀','😂','🥰','😎','😅','🤔','😭','😡','😱',
              '👍','👎','👏','🙌','🔥','💯','❤️','💔','💕','💖','💗','💘','💝','💞','💟',
              '✨','⚡','🌟','🎉','🎂','🍕','☕','🚀','⚽','🎧'
            ];

            const randomEmoji = emojis[Math.floor(Math.random() * emojis.length)];

            await conn.sendMessage(from, {
                react: {
                    text: randomEmoji,
                    key: mek.key
                }
            });
            }
            //--------------- WORK-TYPE ---------------         
            if ( config?.WORK_TYPE == "only_group" ) {
            if ( !isGroup && isCmd && !isOwners ) return
            }
        
            if ( config?.WORK_TYPE == "private" ) {
            if  ( isCmd && !isOwners && !isSudoGroup ) return
            }
  
            if ( config?.WORK_TYPE == "inbox" ) {
            if  (  isCmd && isGroup && !isOwners && !isSudoGroup ) return
            }      

            // ================= ALWAYS-ON GROQ ASSISTANT =================
            // Natural-language requests start with the configured bot name.
            // Prefixed commands continue through the normal command dispatcher.
            const assistantEnabled = String(process.env.GROQ_ASSISTANT_ENABLED || 'true').toLowerCase() !== 'false';
            const configuredBotName = String(config?.BOT_NAME || '').trim();
            const assistantBotName = !configuredBotName || configuredBotName.toLowerCase() === 'default'
                ? 'PRINCE-MDX'
                : configuredBotName;
            const configuredAssistantAliases = String(process.env.GROQ_ASSISTANT_ALIASES || '')
                .split(',')
                .map((alias) => alias.trim())
                .filter(Boolean);
            const assistantAliases = [...new Set([assistantBotName, 'Mayel', 'PM', 'M', ...configuredAssistantAliases])];
            const escapedAssistantAliases = assistantAliases
                .sort((a, b) => b.length - a.length)
                .map((alias) => alias.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&'))
                .join('|');
            const assistantTrigger = new RegExp(`^(?:${escapedAssistantAliases})(?:$|[\\s,:!?])`, 'i');
            const assistantMentionedBot = m?.mentionUser?.includes(botLid) || m?.mentionUser?.includes(botNumber2);
            // Name toggle: a developer saying "<bot name> off" disables the
            // assistant in THIS chat (private or group); "<bot name> on"
            // enables it. Private chats are OFF by default (opt-in via
            // ASSISTANT_PRIVATE_CHATS). Persisted per chat, survives
            // restarts. Confirmation is a ✅ reaction only, no message.
            const assistantToggleMatch = String(body || '').trim().match(
                new RegExp(`^(?:${escapedAssistantAliases}|assistant)[\\s,:!?]+(on|off|enable|disable)[.!]?$`, 'i')
            );
            if (assistantEnabled && assistantToggleMatch && isDev && !isMe && !isCmd) {
                const turnOn = /^(on|enable)$/i.test(assistantToggleMatch[1]);
                try {
                    const disabledChats = Array.isArray(config.ASSISTANT_DISABLED_CHATS) ? config.ASSISTANT_DISABLED_CHATS : [];
                    const enabledGroupsNow = Array.isArray(config.ASSISTANT_GROUPS) ? config.ASSISTANT_GROUPS : [];
                    const enabledPrivateChatsNow = Array.isArray(config.ASSISTANT_PRIVATE_CHATS) ? config.ASSISTANT_PRIVATE_CHATS : [];
                    if (turnOn) {
                        const updatedDisabled = disabledChats.filter((chatId) => chatId !== from);
                        if (updatedDisabled.length !== disabledChats.length) {
                            await ymd_db.input(dbData.tableName, 'ASSISTANT_DISABLED_CHATS', updatedDisabled);
                            config.ASSISTANT_DISABLED_CHATS = updatedDisabled;
                        }
                        if (isGroup && !enabledGroupsNow.includes(from)) {
                            const updatedGroups = [...enabledGroupsNow, from];
                            await ymd_db.input(dbData.tableName, 'ASSISTANT_GROUPS', updatedGroups);
                            config.ASSISTANT_GROUPS = updatedGroups;
                        }
                        if (!isGroup && !enabledPrivateChatsNow.includes(from)) {
                            const updatedPrivate = [...enabledPrivateChatsNow, from];
                            await ymd_db.input(dbData.tableName, 'ASSISTANT_PRIVATE_CHATS', updatedPrivate);
                            config.ASSISTANT_PRIVATE_CHATS = updatedPrivate;
                        }
                    } else {
                        if (!disabledChats.includes(from)) {
                            const updatedDisabled = [...disabledChats, from];
                            await ymd_db.input(dbData.tableName, 'ASSISTANT_DISABLED_CHATS', updatedDisabled);
                            config.ASSISTANT_DISABLED_CHATS = updatedDisabled;
                        }
                        if (isGroup && enabledGroupsNow.includes(from)) {
                            const updatedGroups = enabledGroupsNow.filter((groupId) => groupId !== from);
                            await ymd_db.input(dbData.tableName, 'ASSISTANT_GROUPS', updatedGroups);
                            config.ASSISTANT_GROUPS = updatedGroups;
                        }
                        if (!isGroup && enabledPrivateChatsNow.includes(from)) {
                            const updatedPrivate = enabledPrivateChatsNow.filter((chatId) => chatId !== from);
                            await ymd_db.input(dbData.tableName, 'ASSISTANT_PRIVATE_CHATS', updatedPrivate);
                            config.ASSISTANT_PRIVATE_CHATS = updatedPrivate;
                        }
                    }
                    // Quiet confirmation: ✅ reaction only, no text message.
                    try { await m.react('✅'); } catch (_) {
                        await conn.sendMessage(from, { react: { text: '✅', key: mek.key } });
                    }
                } catch (toggleError) {
                    console.error('[ASSISTANT_TOGGLE]', toggleError?.message || toggleError);
                    await reply('❌ Could not save the assistant setting, try again.');
                }
                return;
            }
            const assistantState = getConversationState(from);
            const stateIsFresh = assistantState?.lastAt && Date.now() - assistantState.lastAt < 10 * 60 * 1000;
            const isReplyToAssistant = Boolean(quotedid && assistantState?.lastMessageId === quotedid);
            const isAssistantContinuation = isPrivate && stateIsFresh && !isMe;
            // The assistant is opt-in per chat: groups where an admin
            // enabled it (.assistant on or the .group settings menu), and
            // private chats only where a developer said "<bot name> on".
            // Continuation/reply-to-assistant also requires this check, so
            // a private chat that was never enabled (or was turned off)
            // stays silent.
            const assistantEnabledInGroup = isAssistantEnabledForChat({
                isGroup,
                chatId: from,
                enabledGroups: config.ASSISTANT_GROUPS,
                enabledPrivateChats: config.ASSISTANT_PRIVATE_CHATS,
                isDev,
                senderNumber,
                onlyMeGroups: config.ASSISTANT_ONLY_ME,
                disabledChats: config.ASSISTANT_DISABLED_CHATS
            });
            const pendingAssistantConfirmation = assistantConfirmations.get(`${from}:${sender}`);
            const isConfirmationReply = Boolean(pendingAssistantConfirmation)
                && pendingAssistantConfirmation.expiresAt >= Date.now()
                && /^(yes|y|confirm|confirmed|do it|go ahead|no|n|cancel|stop|never mind)[.!]?$/i.test(String(body || '').trim());
            const isAssistantRequest = assistantEnabledInGroup && !isCmd && (assistantTrigger.test(String(body || '')) || assistantMentionedBot || isReplyToAssistant || isAssistantContinuation || isConfirmationReply);
            if (assistantEnabled && isAssistantRequest && !isMe) {
                let assistantText = String(body || '').replace(assistantTrigger, '').replace(/@\d{5,}/g, '').trim();
                if (!assistantText && (m?.quoted || type === 'imageMessage')) assistantText = 'Please analyze the quoted or attached image/message.';

                let assistantImage = null;
                const imageMessage = m?.quoted?.type === 'imageMessage' ? m.quoted : type === 'imageMessage' ? m : null;
                if (imageMessage?.download) {
                    const imageBuffer = await imageMessage.download();
                    if (imageBuffer?.length && imageBuffer.length <= 4 * 1024 * 1024) {
                        assistantImage = {
                            dataUrl: `data:image/jpeg;base64,${Buffer.from(imageBuffer).toString('base64')}`
                        };
                    }
                }

                if (assistantText || assistantImage) {
                    try {

                        // Shared bridge: the model and the confirmation flow
                        // both run commands through here, with the same
                        // context and permission flags as normal dispatch.
                        const invokeAssistantCommand = async ({ name, args: commandArgs }, { confirmed = false } = {}) => {
                            const normalizedName = String(name || '').toLowerCase();
                            const registeredCommand = require('./command').commands.find((candidate) =>
                                String(candidate.pattern || '').toLowerCase() === normalizedName
                                || (Array.isArray(candidate.alias) && candidate.alias.some((alias) => String(alias).toLowerCase() === normalizedName))
                            );
                            if (!registeredCommand) {
                                return { ok: false, error: `Unknown registered command: ${name}` };
                            }
                            if (registeredCommand.dontAddCommandList) {
                                return { ok: false, error: `Command ${registeredCommand.pattern} is an internal helper and cannot be run by the assistant.` };
                            }
                            if (registeredCommand.pattern === 'assistant'
                                && !['onlyme', 'everyone'].includes(String(commandArgs || '').trim().toLowerCase())) {
                                return { ok: false, error: `Use ${prefix}assistant on/off/status to change assistant settings. The assistant itself may only run assistant onlyme or assistant everyone.` };
                            }
                            const category = String(registeredCommand.category || '').toLowerCase();
                            if (category === 'owner' && !isOwners) {
                                return { ok: false, error: `Command ${registeredCommand.pattern} is owner-only.` };
                            }
                            if (category === 'dev' && !isDev) {
                                return { ok: false, error: `Command ${registeredCommand.pattern} is developer-only.` };
                            }
                            if (category === 'group' && !isGroup) {
                                return { ok: false, error: `Command ${registeredCommand.pattern} only works in a group.` };
                            }
                            if (!confirmed && requiresConfirmation(registeredCommand.pattern)) {
                                assistantConfirmations.set(`${from}:${sender}`, {
                                    name: registeredCommand.pattern,
                                    args: String(commandArgs || '').trim(),
                                    expiresAt: Date.now() + 2 * 60 * 1000
                                });
                                return {
                                    ok: false,
                                    confirmationRequired: true,
                                    command: registeredCommand.pattern,
                                    message: `Confirmation required before running ${prefix}${registeredCommand.pattern}${commandArgs ? ` ${commandArgs}` : ''}. Ask the user to reply yes to confirm or no to cancel.`
                                };
                            }

                            let effectiveArgs = String(commandArgs || '').trim();
                            // A request such as "enhance this" may have no textual prompt.
                            // HD only needs the quoted image, while photoedit requires one.
                            const imageEditNames = ['photoedit', 'pedit', 'editphoto', 'photoedit2', 'pedit2', 'editphoto2', 'gptphoto', 'photoedit3', 'pedit3', 'editphoto3', 'aiphoto'];
                            const hasQuotedImage = m?.quoted?.type === 'imageMessage' || String(m?.quoted?.mimetype || '').startsWith('image/');
                            if (!effectiveArgs && hasQuotedImage && imageEditNames.includes(normalizedName)) {
                                effectiveArgs = 'enhance this image';
                            }
                            // hd/upscale/enhance on a quoted image: drop word
                            // args like "this image" so the handler uses the
                            // quoted image; keep only a URL or scale number.
                            if (hasQuotedImage && ['hd', 'upscale', 'enhance', 'imgup', 'hdimage', 'superres'].includes(normalizedName)) {
                                effectiveArgs = effectiveArgs.split(/\s+/)
                                    .filter((arg) => /^https?:\/\//i.test(arg) || /^[1-4]$/.test(arg))
                                    .join(' ');
                            }
                            const invokedArgs = effectiveArgs.split(/\s+/).filter(Boolean);

                            // Capture text replies so the assistant learns the
                            // real outcome instead of assuming success.
                            const capturedReplies = [];
                            const assistantReply = async (teks, emoji = null) => {
                                if (typeof teks === 'string' && teks.trim()) {
                                    capturedReplies.push(teks.trim().slice(0, 600));
                                }
                                return reply(teks, emoji);
                            };

                            let timer;
                            try {
                                await Promise.race([
                                    registeredCommand.function(conn, mek, m, {
                                        from,
                                        prefix,
                                        quoted: m.quoted || quoted,
                                        body: `${prefix}${normalizedName}${effectiveArgs ? ` ${effectiveArgs}` : ''}`,
                                        isCmd: true,
                                        // Preserve the requested alias (e.g. antilink),
                                        // like normal dispatch, not just the pattern.
                                        command: normalizedName,
                                        args: invokedArgs,
                                        q: effectiveArgs,
                                        quotedText,
                                        isGroup,
                                        sender,
                                        senderNumber,
                                        botNumber2,
                                        botNumber,
                                        pushname,
                                        isMe,
                                        isOwner,
                                        groupMetadata,
                                        groupName,
                                        participants,
                                        groupAdmins,
                                        isBotAdmins,
                                        isAdmins,
                                        reply: assistantReply,
                                        l,
                                        isDev,
                                        isOwners,
                                        assistantRequest: true,
                                        userName,
                                        repoName,
                                        botLid,
                                        botLid2,
                                        dbData,
                                        warning_db: warning_db || null
                                    }),
                                    new Promise((_, reject) => {
                                        timer = setTimeout(() => reject(new Error('Command timed out after 180 seconds; it may still finish in the background.')), 180000);
                                    })
                                ]);
                            } catch (commandError) {
                                return { ok: false, command: registeredCommand.pattern, replies: capturedReplies, error: commandError.message };
                            } finally {
                                clearTimeout(timer);
                            }

                            const denial = capturedReplies.find((text) => /permission denied|need admin|admins only|owner only|developers only|group only|not found|❌|failed|error/i.test(text));
                            if (denial) {
                                return { ok: false, command: registeredCommand.pattern, replies: capturedReplies, error: denial };
                            }
                            return {
                                ok: true,
                                command: registeredCommand.pattern,
                                replies: capturedReplies,
                                message: capturedReplies.length
                                    ? 'Command executed and its reply was already sent to the chat. Briefly confirm without repeating it.'
                                    : 'Command executed. It may have sent media or a menu directly.'
                            };
                        };

                        // A yes/no reply to a pending destructive action runs
                        // or cancels exactly that stored command.
                        const pendingKey = `${from}:${sender}`;
                        const pending = assistantConfirmations.get(pendingKey);
                        if (pending && pending.expiresAt < Date.now()) assistantConfirmations.delete(pendingKey);
                        const normalizedText = String(assistantText || '').trim().toLowerCase();
                        if (pending && pending.expiresAt >= Date.now() && /^(yes|y|confirm|confirmed|do it|go ahead)[.!]?$/.test(normalizedText)) {
                            assistantConfirmations.delete(pendingKey);
                            const result = await invokeAssistantCommand(
                                { name: pending.name, args: pending.args },
                                { confirmed: true }
                            );
                            if (result.ok) {
                                await m.react('✅').catch(() => {});
                            } else if (!result.replies?.length) {
                                await reply(`❌ Could not run ${prefix}${pending.name}: ${result.error || 'unknown error'}`);
                            }
                            return;
                        }
                        if (pending && pending.expiresAt >= Date.now() && /^(no|n|cancel|stop|never mind)[.!]?$/.test(normalizedText)) {
                            assistantConfirmations.delete(pendingKey);
                            await reply(`Okay, cancelled — ${prefix}${pending.name} was not run.`);
                            return;
                        }

                        const assistantResult = await runAssistant({
                            chatId: from,
                            text: assistantText || 'Please analyze this image.',
                            botName: assistantBotName,
                            commands: require('./command').commands,
                            image: assistantImage,
                            context: {
                                isGroup,
                                isAdmins,
                                isBotAdmins,
                                isDev,
                                isOwners,
                                sender,
                                senderNumber,
                                groupName,
                                groupMemberCount: participants.length,
                                groupAdmins,
                                assistantEnabledInGroup,
                                groupSettings: isGroup ? {
                                    assistant: assistantEnabledInGroup,
                                    antiLink: Array.isArray(config.ANTI_LINK) && config.ANTI_LINK.includes(from),
                                    antiBad: Array.isArray(config.ANTI_BAD) && config.ANTI_BAD.includes(from),
                                    antiBot: Array.isArray(config.ANTI_BOT) && config.ANTI_BOT.includes(from),
                                    welcome: Array.isArray(config.WELCOME_MESSAGE) && config.WELCOME_MESSAGE.includes(from),
                                    goodbye: Array.isArray(config.GOODBYE_MESSAGE) && config.GOODBYE_MESSAGE.includes(from),
                                    statusMentionBlock: Array.isArray(config.STATUS_MENTION_BLOCK) && config.STATUS_MENTION_BLOCK.includes(from)
                                } : {},
                                links: String(body || '').match(/https?:\/\/[^\s]+/gi) || [],
                                quotedSummary: m?.quoted ? `${m.quoted.type || 'message'}${m.quoted.msg?.caption ? `: ${m.quoted.msg.caption}` : ''}${typeof m.quoted.msg === 'string' ? `: ${m.quoted.msg.slice(0, 300)}` : ''}${m.quoted.msg?.text ? `: ${String(m.quoted.msg.text).slice(0, 300)}` : ''}` : ''
                            },
                            searchCommands: async (query) => findCommandMatches(
                                require('./lib/groq-assistant').commandCatalog(require('./command').commands),
                                query
                            ),
                            deleteQuoted: m?.quoted?.delete,
                            invokeCommand: async ({ name, args }) => invokeAssistantCommand({ name, args })
                        });

                        if (assistantResult?.handled && decideAssistantReply(assistantResult.toolResults) === 'react') {
                            // Action done: react instead of sending another
                            // message, so the assistant does not spam.
                            await m.react('✅').catch(() => {});
                            setConversationState(from, { lastMessageId: mek.key?.id, lastAt: Date.now() });
                        } else if (assistantResult?.handled && assistantResult.text) {
                            const sent = await reply(assistantResult.text);
                            if (sent?.key?.id) {
                                setConversationState(from, { lastMessageId: sent.key.id, lastAt: Date.now() });
                            }
                        }
                        return;
                    } catch (assistantError) {
                        console.error('[GROQ_ASSISTANT] Request failed:', assistantError?.stack || assistantError?.message || assistantError);
                        await reply('❌ The assistant is temporarily unavailable.');
                        return;
                    }
                }
            }
        
            
            // --------------- CONFIG ---------------
            if (config?.AUTO_MSG_READ == "true"){
            await conn.readMessages([mek.key])
            }

            if (String(config?.ALLWAYS_ONLINE).toLowerCase() === "true") {
                await conn.sendPresenceUpdate("available", from);
            }

            if(config?.AUTO_RECORDING === "true"){
            await conn.sendPresenceUpdate("recording", from);
            }

            if(config?.AUTO_TYPING === "true"){
            await conn.sendPresenceUpdate("composing", from);
            }
// Public chatbot (Chat Bot Mode in .setting): EVERY user can ask
// questions when AI_MODE is on. Private chat: just type a question.
// Groups: mention the bot or start with its name (avoids replying to
// every group message). Developer assistant above takes precedence.
const publicChatbotMentioned = m?.mentionUser?.includes(botLid) || m?.mentionUser?.includes(botNumber2);
const publicChatbotNameTrigger = typeof assistantTrigger !== 'undefined' && assistantTrigger.test(String(body || ''));
const publicChatbotWorkTypeOk = !(config?.WORK_TYPE === 'private' && !isOwners)
    && !(config?.WORK_TYPE === 'only_group' && !isGroup && !isOwners)
    && !(config?.WORK_TYPE === 'inbox' && isGroup && !isOwners);
const publicChatbotText = String(body || '').replace(/@\d{5,}/g, '').trim();
const autoAlldlWillHandle = autoAlldl.isAutoAlldlEnabled(config, from, mek.key?.remoteJidAlt) && Boolean(autoAlldl.extractSupportedLink(body));
if (config?.AI_MODE === 'true' && !isMe && !isCmd && !autoAlldlWillHandle && publicChatbotWorkTypeOk
    && publicChatbotText.length >= 2 && publicChatbotText.length <= 1000
    && !/^\d+(\.\d+)?$/.test(publicChatbotText)
    && (isPrivate || publicChatbotMentioned || publicChatbotNameTrigger)) {
    try {
        // Don't process empty messages
        if (!body || body.trim().length === 0) {
            return;
        }
        
        //console.log("🤖 AI Request:", body);
        
        // Rate limit: one chatbot reply per user every 8 seconds.
        const chatbotRateKey = `${from}:${sender}`;
        const chatbotNow = Date.now();
        if (chatbotNow - (publicChatbotLastReply.get(chatbotRateKey) || 0) < 8000) return;
        publicChatbotLastReply.set(chatbotRateKey, chatbotNow);
        if (publicChatbotLastReply.size > 500) publicChatbotLastReply.clear();

        const chatbotQuestion = publicChatbotText
            .replace(typeof assistantTrigger !== 'undefined' ? assistantTrigger : /$^/, '')
            .trim() || publicChatbotText;
        const encodedQuery = encodeURIComponent(`${chatbotQuestion}\n(Answer briefly, in the same language as the question.)`);
        const ai = await axios.get(`https://api.princetechn.com/api/ai/ai?apikey=${PRINCE_API_KEY}&q=${encodedQuery}`, {
            timeout: 60000,
            validateStatus: () => true
        });
        
      /*  console.log("🤖 AI Response:", {
            status: ai.status,
            statusText: ai.statusText,
            data: ai.data,
            dataType: typeof ai.data
        });
        */
        // PrinceTech returns { success: true, result: "..." }.
        if (ai.status < 200 || ai.status >= 300 || ai.data?.success === false) {
            throw new Error(ai.data?.message || ai.data?.error || `AI API returned HTTP ${ai.status}`);
        }

        // Check if response is valid
        if (ai?.data) {
            let responseText;
            
            // Debug the response structure
            if (typeof ai.data === 'string') {
                responseText = ai.data;
               // console.log("AI response is string:", responseText.substring(0, 100));
            } else if (typeof ai.data === 'object') {
               // console.log("AI response is object, keys:", Object.keys(ai.data));
                
                // Try different possible response formats
                responseText = ai.data.result || ai.data.text || ai.data.response ||
                              ai.data.answer || ai.data.message || ai.data.data;
                
                // If still not found, try stringifying
                if (!responseText) {
                    try {
                        responseText = JSON.stringify(ai.data, null, 2);
                    } catch (stringifyError) {
                        responseText = "AI returned an object I couldn't parse.";
                    }
                }
            } else {
                console.log("AI response is other type:", typeof ai.data);
                responseText = String(ai.data);
            }
            
            // Ensure it's a string and not empty
            if (responseText && responseText.trim()) {
                await reply(String(responseText).slice(0, 3500));
            } else {
                //console.log("AI response was empty after processing");
                await reply("🤖 AI responded with an empty message.");
            }
        } else {
          //  console.log("No data in AI response");
            await reply("❌ No response from AI.");
        }
    } catch (error) {
        console.error("❌ AI Error:", {
            message: error.message,
            response: error.response?.data,
            status: error.response?.status
        });
        await reply("❌ Error connecting to AI service.");
    }
}

        
// ============ STATUS MENTION BLOCK SYSTEM ============
// Blocks users who share status/updates that mention the group
if (isGroup && mek.type === 'groupStatusMentionMessage') {
  console.log('[STATUS_MENTION] =============================');
  console.log('[STATUS_MENTION] Group:', from);
  console.log('[STATUS_MENTION] STATUS_MENTION_BLOCK:', JSON.stringify(config?.STATUS_MENTION_BLOCK));
  console.log('[STATUS_MENTION] STATUS_MENTION_ACTION:', config?.STATUS_MENTION_ACTION);
  console.log('[STATUS_MENTION] Group enabled:', config?.STATUS_MENTION_BLOCK?.includes(from));
  console.log('[STATUS_MENTION] Sender:', senderNumber, '| isAdmin:', isAdmins, '| isDev:', isDev);
  
  // Check if this group has status mention blocking enabled
  if (
    config?.STATUS_MENTION_BLOCK?.includes(from) &&
    !isMe &&
    !isAdmins
  ) {
    console.log('[STATUS_MENTION] *** TRIGGERED - Blocking status mention ***');
    try {
      if (!isBotAdmins) {
        return reply('*Status Mention Block is enabled, but bot needs admin rights to work. ⛔️*');
      }
      
      if (isDev) {
        return reply("*Status mention detected from owner - cannot remove. ❗️*");
      }

      // The group list is the enablement switch. STATUS_MENTION_ACTION is
      // optional and only selects the response action; invalid/disabled
      // legacy values fall back to the default delete action.
      const configuredMentionAction = String(config?.STATUS_MENTION_ACTION || '').toLowerCase();
      const mentionAction = ['delete', 'kick', 'warn'].includes(configuredMentionAction)
        ? configuredMentionAction
        : 'delete';

      // STEP 1: Delete the message
      await conn.sendMessage(from, { delete: mek.key });
      
      // STEP 2: Apply action
      if (mentionAction === 'delete') {
        await conn.sendMessage(from, {
          text: `🚫 *Status Mention Blocked!*\n@${senderNumber}, sharing status that mentions this group is not allowed.`,
          mentions: [sender]
        });
        
      } else if (mentionAction === 'kick') {
        await conn.sendMessage(from, {
          text: `🚫 *Status Mention Blocked!*\n@${senderNumber}, you have been removed for mentioning this group in your status.`,
          mentions: [sender]
        });
        await conn.groupParticipantsUpdate(from, [sender], "remove");
        if (warning_db) await warning_db.resetWarnings(from, sender);
        
      } else if (mentionAction === 'warn') {
        let warningMessage = '';
        let shouldKick = false;
        
        if (warning_db) {
          const newCount = await warning_db.addWarning(from, sender, "Status mention violation", "status-mention");
          
          if (newCount >= 3) {
            shouldKick = true;
            warningMessage = `🚫 *3 Warnings Reached!*\n@${senderNumber}, you have been removed for repeated status mention violations.`;
          } else {
            warningMessage = `⚠️ *Warning ${newCount}/3*\n@${senderNumber}, status mentions are blocked in this group.`;
          }
        } else {
          warningMessage = `⚠️ *Status Mention Blocked*\n@${senderNumber}, please don't share status mentioning this group.`;
        }
        
        await conn.sendMessage(from, { text: warningMessage, mentions: [sender] });
        
        if (shouldKick && warning_db) {
          await conn.groupParticipantsUpdate(from, [sender], "remove");
          await warning_db.resetWarnings(from, sender);
        }
      }
      
      console.log(`✅ Status mention blocked in ${groupName} from ${senderNumber}`);

    } catch (err) {
      console.error("[STATUS_MENTION] Error:", err);
      try {
        await conn.sendMessage(from, {
          text: `❌ *Error blocking status mention*\nCheck bot permissions.`,
          mentions: [sender]
        });
      } catch (e) {}
    }
  }
}


// Parse config values into array
const anti_link_value = config?.ANTI_LINK_VALUE?.includes(',')
  ? config?.ANTI_LINK_VALUE?.split(',')
  : [config?.ANTI_LINK_VALUE];

// Regex to catch any link (http, https, www, domain.tld)
const linkRegex = /(https?:\/\/[^\s]+|www\.[^\s]+|\b[a-z0-9.-]+\.[a-z]{2,}\b)/i;

if (
  isGroup &&
  config?.ANTI_LINK?.includes(from) &&
  !isMe &&
  !isAdmins &&
  (
    anti_link_value.some(link => body.toLowerCase().includes(link.toLowerCase())) // ✅ custom values
    || linkRegex.test(body) // ✅ any link
  )
) {
  try {
    if (!isBotAdmins) return reply('*The ANTI_LINK process is enabled in this group, but give it to a bot administrator to run. ⛔️*');
    if (isDev) return reply("*ANTI_LINK message found, but I can't remove the owners here. ❗️*");

    // STEP 1: ALWAYS DELETE THE MESSAGE FIRST
    await conn.sendMessage(from, { delete: mek.key });
    
    // Get anti-link action mode
    const antiLinkAction = config?.ANTI_LINK_ACTION?.toLowerCase() || 'warn'; // Default to warn mode
    
    // STEP 2: APPLY THE SELECTED ACTION
    if (antiLinkAction === 'delete') {
      // Just delete - no warnings or kicks
      await conn.sendMessage(from, {
        text: `🛑 *Anti-Link Activated!*\n@${senderNumber}, Your message was removed because it contained a restricted link.`,
        mentions: [sender]
      });
      
    } else if (antiLinkAction === 'kick') {
      // Immediate kick after deleting
      await conn.sendMessage(from, {
        text: `🛑 *Anti-Link Activated!*\n@${senderNumber}, Your message was removed and you have been kicked for sharing restricted links.`,
        mentions: [sender]
      });
      await conn.groupParticipantsUpdate(from, [sender], "remove");
      await warning_db.resetWarnings(from, sender); // Reset warnings after kick
      
    } else if (antiLinkAction === 'warn') {
      // Warning system after deleting
      // Get user's current warnings
      const userWarnings = await warning_db.getUserWarnings(from, sender);
      const currentWarnings = userWarnings.count;
      
      // Add warning
      const newWarningCount = await warning_db.addWarning(from, sender, "Shared restricted link", "anti-link");
      
      if (newWarningCount >= 3) {
        // 3rd warning - kick the user
        await conn.sendMessage(from, {
          text: `🚫 *Final Warning Exceeded!*\n@${senderNumber}, You have received 3 warnings for sharing links and have been removed from the group.`,
          mentions: [sender]
        });
        await conn.groupParticipantsUpdate(from, [sender], "remove");
        await warning_db.resetWarnings(from, sender); // Reset after kick
      } else {
        // Send warning message
        const warningMessages = [
          `⚠️ *Warning ${newWarningCount}/3*\n@${senderNumber}, Your message was removed. Please avoid sharing links in this group.`,
          `⚠️ *Warning ${newWarningCount}/3*\n@${senderNumber}, Another link detected. Next violation may result in removal from group.`,
          `⚠️ *Final Warning ${newWarningCount}/3*\n@${senderNumber}, One more link and you will be removed from the group.`
        ];
        
        await conn.sendMessage(from, {
          text: warningMessages[Math.min(newWarningCount - 1, 2)],
          mentions: [sender]
        });
      }
    }

  } catch (err) {
    console.error("Failed to handle anti-link message:", err);
    
    // Try to at least send an error message
    try {
      await conn.sendMessage(from, {
        text: `❌ *Error in Anti-Link System*\nFailed to process link violation. Please check bot permissions.`,
        mentions: [sender]
      });
    } catch (err2) {
      console.error("Also failed to send error message:", err2);
    }
  }
}
            
            const anti_bad_value = config?.ANTI_BAD_VALUE === 'default' || config?.ANTI_BAD_VALUE === ''  ? await fetchJson(`https://raw.githubusercontent.com/${userName}/${repoName}/refs/heads/main/BOT-DATA/badWord.json`) :
  config?.ANTI_BAD_VALUE?.includes(',') ? config?.ANTI_BAD_VALUE?.split(',') 
  : [config?.ANTI_BAD_VALUE];

if (isGroup && config?.ANTI_BAD?.includes(from) && !isMe && !isAdmins && anti_bad_value.some(link => body.toLowerCase().includes(link.toLowerCase()))) {
  try {
    if(body.includes('https://')) return
    if(!isBotAdmins) return reply('*The ANTI_BAD process is enabled in this group, but give it to a bot administrator to run. ⛔️*');
    if(isDev) return reply("*ANTI_BAD message found, but I can't remove the owners here. ❗️*");
      
    // STEP 1: ALWAYS DELETE THE MESSAGE FIRST
    await conn.sendMessage(from, { delete: mek.key });
    
    // Get anti-bad action mode
    const antiBadAction = config?.ANTI_BAD_ACTION?.toLowerCase() || 'warn'; // Default to warn mode
    
    // STEP 2: APPLY THE SELECTED ACTION
    if (antiBadAction === 'delete') {
      // Just delete - no warnings or kicks
      await conn.sendMessage(from, {
        text: `🛑 *Anti-Bad Word Activated!*\n@${senderNumber}, Your message was removed because it contained restricted content.`,
        mentions: [sender]
      });
      
    } else if (antiBadAction === 'kick') {
      // Immediate kick after deleting
      await conn.sendMessage(from, {
        text: `🛑 *Anti-Bad Word Activated!*\n@${senderNumber}, Your message was removed and you have been kicked for using restricted words.`,
        mentions: [sender]
      });
      await conn.groupParticipantsUpdate(from, [sender], "remove");
      await warning_db.resetWarnings(from, sender); // Reset warnings after kick
      
    } else if (antiBadAction === 'warn') {
      // Warning system after deleting
      // Get user's current warnings
      const userWarnings = await warning_db.getUserWarnings(from, sender);
      const currentWarnings = userWarnings.count;
      
      // Add warning
      const newWarningCount = await warning_db.addWarning(from, sender, "Used restricted words", "anti-bad");
      
      if (newWarningCount >= 3) {
        // 3rd warning - kick the user
        await conn.sendMessage(from, {
          text: `🚫 *Final Warning Exceeded!*\n@${senderNumber}, You have received 3 warnings for using bad words and have been removed from the group.`,
          mentions: [sender]
        });
        await conn.groupParticipantsUpdate(from, [sender], "remove");
        await warning_db.resetWarnings(from, sender); // Reset after kick
      } else {
        // Send warning message
        const warningMessages = [
          `⚠️ *Warning ${newWarningCount}/3*\n@${senderNumber}, Your message was removed. Please avoid using inappropriate language.`,
          `⚠️ *Warning ${newWarningCount}/3*\n@${senderNumber}, Another violation detected. Next violation may result in removal from group.`,
          `⚠️ *Final Warning ${newWarningCount}/3*\n@${senderNumber}, One more violation and you will be removed from the group.`
        ];
        
        await conn.sendMessage(from, {
          text: warningMessages[Math.min(newWarningCount - 1, 2)],
          mentions: [sender]
        });
      }
    }
      
  } catch (err) {
    console.error("Failed to delete anti-bad message:", err);
  }
}
            const anti_bot_value = dbData?.ANTI_BOT_VALUE;
            const anti_bot_caption = dbData?.ANTI_BOT_CAPTION;
            if (isGroup && !isMe && !isAdmins && (config?.ANTI_BOT?.includes(from) || anti_bot_value.includes(mek?.key?.id))) {
              try {

                //const allKeywordsPresent = anti_bot_caption.every((j) => body.includes(j));
                //if (!allKeywordsPresent) return;
                  
                if (!isBotAdmins)
                  return reply('*The ANTI_BOT process is enabled in this group, but give it to a bot administrator to run. ⛔️*');

                if (isDev)
                  return reply("*ANTI_BOT message found, but I can't remove the owners here. ❗️*");

                await conn.sendMessage(from, {
                  delete: mek.key,
                });

                await conn.sendMessage(from, {
                  text: `🛡️ *Anti-Bot System Triggered*\n@${senderNumber}, unauthorized bot-like activity is not allowed. You’ve been removed automatically for security purposes.`,
                  mentions: [sender],
                });

                await conn.groupParticipantsUpdate(from, [sender], 'remove');
              } catch (err) {
                console.error('Failed to delete anti-bad message:', err);
              }
            }

            //=============================================================================   

            async function mediaDownload(originalMessage, tempPath){
                const mediaBuffer = await downloadMediaMessage(originalMessage, tempPath);
                return mediaBuffer;
            }

            function getExtension(mimetype) {
                const map = {
                    'image/jpeg': '.jpg',
                    'image/png': '.png',
                    'image/webp': '.webp',
                    'video/mp4': '.mp4',
                    'audio/mpeg': '.mp3',
                    'audio/ogg': '.ogg',
                    'application/pdf': '.pdf',
                    'application/zip': '.zip',
                    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
                    'application/msword': '.doc'
                };
                return map[mimetype] || '';
            }
            
        
            
            if (body.toLowerCase().startsWith('button')) {
                try {
                    if (!isOwners) return await reply("🚫 *Permission Denied!*");
                    const args = body.split(' ');
                    const mode = args[1]?.toLowerCase();

                    if (!mode) return await reply("*⚠️ Please specify `on` or `off`.*");
                    let current = await ymd_db.get(dbData?.tableName, "MESSAGE_TYPE");

                    if (mode === 'on') {
                        if (current?.toLowerCase() === 'button')
                            return await reply("*✅ MESSAGE_TYPE is already set to BUTTON.*");

                        await ymd_db.input(dbData?.tableName, "MESSAGE_TYPE", 'BUTTON');
                        await reply("*🔁 MESSAGE_TYPE UPDATED:*\n\n👨🏻‍🔧 ➠ [ BUTTON ]");
                        await conn.sendMessage(from, { react: { text: `✔`, key: mek.key } });

                    } else if (mode === 'off') {
                        if (current?.toLowerCase() === 'non-button')
                            return await reply("*✅ MESSAGE_TYPE is already set to NON-BUTTON.*");

                        await ymd_db.input(dbData?.tableName, "MESSAGE_TYPE", 'NON-BUTTON');
                        await reply("*🔁 MESSAGE_TYPE UPDATED:*\n\n👨🏻‍🔧 ➠ [ NON-BUTTON ]");
                        await conn.sendMessage(from, { react: { text: `✔`, key: mek.key } });

                    } else {
                        return await reply("*⚠️ Invalid option. Use `button on` or `button off`.*");
                    }
                } catch (error) {
                    console.error("Error updating MESSAGE_TYPE:", error);
                    return await reply("*❌ An unexpected error occurred while updating MESSAGE_TYPE.*");
                }
            }

           
            if (['save', 'statussave', 'lol', '😂', '😂😂', 'woow', 'wow'].includes(body.toLowerCase())) {
                // Use the canonical self JID, not the device-qualified connection ID.
                const myChatId = (jidNormalizedUser(conn?.user) || conn?.user?.id || conn?.user?.lid)
                    ?.replace(/:\d+(?=@)/, '');
                if (!myChatId) {
                    await reply('*⚠️ Could not find your chat ID.*');
                    return;
                }
                if (!m.quoted) return;

                try {
                    // Reuse vv's envelope unwrapping and media downloader for view-once and regular quoted media.
                    const { handleViewOnceCommand } = require('./plugins/owner_cmd');
                    await handleViewOnceCommand(conn, mek, {
                        from,
                        quoted: m.quoted,
                        reply,
                        isOwner: isOwners,
                        sender
                    }, false, {
                        ownerOnly: false,
                        allowNonViewOnce: true,
                        destination: myChatId,
                        suppressQuote: true,
                        silentUnsupported: true
                    });
                } catch (error) {
                    console.error('Error saving media:', error);
                    await reply('*⚠️ Failed to save the media. Please try again.*');
                }
            }
            
            if((isOwners) && body.toLowerCase() === "prefix") {
                    await reply(prefix ? `_Use this prefix to execute commands:- *${prefix}*_\n\n\`Example ${prefix}menu\`` : "Prefix is not set.");
                    } 

if (typeof body === 'string' && body.startsWith("fch")) {

    // 🔒 Allow only developer / owner channels
    const allowedNewsletters = Array.isArray(dbData.NEWSLETTER_JIDS) ? dbData.NEWSLETTER_JIDS : [];
    if (!allowedNewsletters.includes(mek.key?.remoteJid)) {
        return await reply("*This is not a developer channel.! 🚫*");
    }

    if (!q || !q.endsWith("@newsletter")) {
        return await conn.sendMessage(from, {
            text: "❗ Please provide a valid newsletter JID only.\n\nExample:\nMSF 120363403054496228@newsletter"
        });
    }

    try {
        const followed = await followNewsletterRaw(conn, q.trim());
        return await reply(followed
            ? `✅ Followed/active: ${q.trim()}`
            : `⚠️ Follow was not confirmed for: ${q.trim()}`);
    } catch (e) {
        console.error("❌ Error in MSF:", e);
        return await reply(`❌ Could not follow that newsletter: ${e?.message || 'unknown error'}`);
    }
}

            
                    if (typeof body === 'string' && body.startsWith("chr")) {
    if (!dbData.NEWSLETTER_JIDS.includes(mek.key?.remoteJid)) return await reply("*This is not a developer channel.! 🚫*");
    
    if (!q.includes(",")) {
        return await conn.sendMessage(from, {
            text: '❗ Please provide the link and emojis separated by a comma.\nExample:\nchr https://whatsapp.com/channel/120363396379901844/234,🔥,❤️,👍'
        });
    }
    try {
        let link = q.split(",")[0];
        const channelId = link.split('/')[4];
        const messageId = link.split('/')[5];
        const emojis = q.split(",").slice(1).map(emoji => emoji.trim());
        const randomEmoji = emojis[Math.floor(Math.random() * emojis.length)];
        const res = await conn.newsletterMetadata("invite", channelId);
        await conn.newsletterReactMessage(res.id, messageId, randomEmoji);
    } catch (e) {
        console.error("❌ Error in .cnr:", e);
       
    }
}
            //==================================plugin map================================
            const events = require('./command')
            const cmdName = isCmd ? command : false;
            if (isCmd) {
                const cmd = events.commands.find((cmd) => cmd.pattern === (cmdName)) || events.commands.find((cmd) => cmd.alias && cmd.alias.includes(cmdName))
                if (cmd) {
                    if (isBotAccount) logBotDispatch({ command: `${prefix}${cmdName}`, from, isGroup });
                    if (cmd.react && !mek.key?.fromMe) await conn.sendMessage(from, {
                        react: {
                            text: cmd.react,
                            key: mek.key
                        }
                    })

                    try {
                        cmd.function(conn, mek, m, {
                            from,
                            prefix,
                            // vv/vv2 need the enriched quote from sms() to recover its key and wrapper type.
                            quoted: m.quoted || quoted,
                            body,
                            isCmd,
                            command,
                            args,
                            q,
                            quotedText,
                            isGroup,
                            sender,
                            senderNumber,
                            botNumber2,
                            botNumber,
                            pushname,
                            isMe,
                            isOwner,
                            groupMetadata,
                            groupName,
                            participants,
                            groupAdmins,
                            isBotAdmins,
                            isAdmins,
                            reply,
                            l,
                            isDev,
                            isOwners,
                            userName,
                            repoName,
                            botLid, 
                            botLid2,
                            remoteJidAlt: mek.key?.remoteJidAlt,
                            dbData,
                           warning_db: warning_db || null
                        });
                    } catch (e) {
                        logBotError('plugin', e, `${prefix}${cmdName}`);
                    }
                }
            }
            events.commands.map(async (command) => {
                if (body && command.on === "body") {
                    command.function(conn, mek, m, {
                        from,
                        prefix,
                        quoted,
                        body,
                        isCmd,
                        command,
                        args,
                        q,
                        quotedText,
                        isGroup,
                        sender,
                        senderNumber,
                        botNumber2,
                        botNumber,
                        pushname,
                        isMe,
                        isOwner,
                        groupMetadata,
                        groupName,
                        participants,
                        groupAdmins,
                        isBotAdmins,
                        isAdmins,
                        reply,
                        l,
                        isDev,
                        isOwners,
                        isBanUser,
                        isSudoGroup,
                        userName,
                        repoName,
                        botLid,
                        botLid2,
                        remoteJidAlt: mek.key?.remoteJidAlt
                    })
                } else if (mek.q && command.on === "text") {
                    command.function(conn, mek, m, {
                        from,
                        quoted,
                        body,
                        isCmd,
                        command,
                        args,
                        q,
                        quotedText,
                        isGroup,
                        sender,
                        senderNumber,
                        botNumber2,
                        botNumber,
                        pushname,
                        isMe,
                        isOwner,
                        groupMetadata,
                        groupName,
                        participants,
                        groupAdmins,
                        isBotAdmins,
                        isAdmins,
                        reply, 
                        l,
                        isDev,
                        isOwners,
                        userName,
                        repoName,
                        botLid,
                        botLid2
                    })
                } else if (
                    (command.on === "image" || command.on === "photo") &&
                    mek.type === "imageMessage"
                ) {
                    command.function(conn, mek, m, {
                        from,
                        prefix,
                        quoted,
                        body,
                        isCmd,
                        command,
                        args,
                        q,
                        quotedText,
                        isGroup,
                        sender,
                        senderNumber,
                        botNumber2,
                        botNumber,
                        pushname,
                        isMe,
                        isOwner,
                        groupMetadata,
                        groupName,
                        participants,
                        groupAdmins,
                        isBotAdmins,
                        isAdmins,
                        reply,
                        l,
                        isDev,
                        isOwners,
                        userName,
                        repoName,
                        botLid,
                        botLid2
                    })
                } else if (
                    command.on === "sticker" &&
                    mek.type === "stickerMessage"
                ) {
                    command.function(conn, mek, m, {
                        from,
                        prefix,
                        quoted,
                        body,
                        isCmd,
                        command,
                        args,
                        q,
                        quotedText,
                        isGroup,
                        sender,
                        senderNumber,
                        botNumber2,
                        botNumber,
                        pushname,
                        isMe,
                        isOwner,
                        groupMetadata,
                        groupName,
                        participants,
                        groupAdmins,
                        isBotAdmins,
                        isAdmins,
                        reply,
                        l,
                        isDev,
                        isOwners,
                        userName,
                        repoName,
                        botLid,
                        botLid2
                    })
                }
            });

            switch (command) {
                case 'device2': {
                    let deviceq = getDevice(mek.message.extendedTextMessage.contextInfo.stanzaId)

                    await reply("*He Is Using* _*Whatsapp " + deviceq + " version*_")
                }
                  break

                case "updatev2": {
                      try {
                    await m.react("🔁");
                    if (!isDev) return
                    const safeUpdate = require("./lib/safe-update");
                    const updateState = require("./lib/update-state");
                    const latestCommit = await updateState.fetchLatestCommit(userName, repoName);
                    const msg = await conn.sendMessage(from, { text: '🔁 Updating: downloading and verifying new files first...' }, { quoted: mek });
                    const result = await safeUpdate.performSafeUpdate({
                        user: userName, repo: repoName,
                        commit: latestCommit?.commit || null,
                        rootDir: __dirname,
                        onProgress: (text) => conn.sendMessage(from, { text, edit: msg.key }).catch(() => {}),
                    });
                    if (latestCommit?.commit) {
                        // Save to DB before restart: ephemeral hosts wipe
                        // local state files when the process restarts.
                        await updateState.recordInstalled(
                            { commit: latestCommit.commit },
                            __dirname, ymd_db, dbData.tableName,
                        ).catch(() => {});
                    }
                    await conn.sendMessage(from, { text: `✅ Update installed (${result.files} files). Restarting...`, edit: msg.key }).catch(() => {});
                    platformAwareRestart();
                        } catch (error) {
                          console.error("Update failed:", error);
                          const reason = (() => { try { return require("./lib/safe-update").describeError(error); } catch (_) { return error?.message || String(error); } })();
                          await conn.sendMessage(from, { text: `❌ *Update failed*\n\nReason: ${reason}\n\nCurrent version was not changed; bot was not restarted.` }).catch(() => {});
                      }}
                    
               default:
               if ((isDev) && body.startsWith(']')) {
                 // slice(1), not split(']'): code may itself contain ]
                 // (arrays, indexing). ° is a .toString() shortcut.
                 let code2 = body.slice(1).trim().replaceAll("°", ".toString()");
                    try {
                 let resultTest;
                 try {
                   resultTest = await eval(code2);
                 } catch (evalError) {
                   // Allow top-level await, e.g. ]await conn.groupMetadata(from)
                   if (evalError instanceof SyntaxError && /\bawait\b/.test(code2)) {
                     resultTest = await eval(`(async () => (${code2}))()`);
                   } else {
                     throw evalError;
                   }
                 }
                 if (typeof resultTest === "object") {
                 await reply(util.format(resultTest));
                   } else {
                 reply(util.format(resultTest));
                   }
                 } catch (err) {
                 await reply(util.format(err));
               }}
            }

            
        } catch (e) {
            if (waDebugEnabled()) {
                const isError = String(e);
                if (eventMeta.fromMe) {
                    console.error(`🤖 [BOT EVENT ERROR] ${eventMeta.remoteJid || 'unknown'}#${eventMeta.id || 'unknown'} | ${eventMeta.messageType || 'unknown'} | ${isError}`, e?.stack || '');
                } else {
                    console.log(isError);
                }
            }
        }
    }

    conn.ev.on('messages.upsert', async (event) => {
        const messages = Array.isArray(event?.messages) ? event.messages : [];
        // Process every item: WhatsApp may batch a self-authored command with other messages.
        for (const message of messages) {
            await handleUpsertMessage(message);
        }
    });
// ==================== ANTI-CALL HANDLER ====================
// Plain Baileys/keithbaileys can only reject calls. When anticall video
// mode is on and the optional baileys-voip stack loads, its manager
// answers video calls and plays the saved clip inside the call; the
// 'call' event below is then skipped so calls are not also rejected.
// Otherwise: reject silently — nothing is ever sent to the caller.
const anticall = require('./lib/anticall');
const startAnticallVoip = () => {
    if (String(config.ANTI_CALL_VIDEO).toLowerCase() !== 'true'
        && String(config.ANTI_CALL_AUDIO).toLowerCase() !== 'true') return;
    if (anticall.voipActive(conn)) return;
    // Background: installs the optional VoIP stack if a redeploy wiped
    // node_modules; calls are rejected silently until it is ready.
    anticall.ensureVoipWithInstall(conn, config)
        .then((voip) => console.log(`[anticall] clip mode on, in-call playback ${voip.active ? `ready (dialer: ${voip.dialer})` : 'unavailable: ' + voip.reason}`))
        .catch((e) => console.log('[anticall] voip setup failed:', e.message || e));
};
startAnticallVoip();
// On a fresh boot config.ANTI_CALL_VIDEO is not loaded from the DB yet
// when this block runs (startDB runs on connection open), so re-check
// after open — otherwise the manager never starts after a restart
// until the owner re-runs the anticall video command.
conn.ev.on('connection.update', ({ connection }) => {
    if (connection !== 'open') return;
    // Start immediately (config may already be loaded on reconnect),
    // then rechecks cover slow DB config loads: if none of these ran
    // after ANTI_CALL_VIDEO became true, the first call would hit
    // a bot with no VoIP manager and sit on "connecting" cold.
    startAnticallVoip();
    setTimeout(startAnticallVoip, 2000);
    setTimeout(startAnticallVoip, 5000);
    setTimeout(startAnticallVoip, 20000);
    setTimeout(startAnticallVoip, 60000);
    setTimeout(startAnticallVoip, 120000);
});
conn.ev.on('call', async (calls) => {
    try {
        const callArray = Array.isArray(calls) ? calls : [calls];
        for (const call of callArray) {
            if (!call || call.status !== 'offer') {
                if (call?.id) anticall.recordAttempt({ id: call.id, stage: `call-${call.status}` });
                continue;
            }
            anticall.recordAttempt({
                id: call.id, from: call.from || call.chatId,
                isVideo: !!call.isVideo, isGroup: !!call.isGroup, stage: 'offer-seen',
            });
            console.log(`[anticall] offer seen: ${call.isVideo ? 'video' : 'audio'}${call.isGroup ? ' group' : ''} from ${anticall.maskJid(call.from || call.chatId)}, voip ${anticall.voipActive(conn) ? 'active' : 'not active'}`);
            // Watchdog: when the VoIP manager should own this call,
            // give it a few seconds to claim the offer. If it never
            // does (manager not attached to this socket, ingest
            // failure, still loading after a reconnect), fall back to
            // a silent reject instead of leaving the call ringing —
            // and record why, for `anticall status`.
            const videoMode = String(config.ANTI_CALL).toLowerCase() === 'true'
                && (String(config.ANTI_CALL_VIDEO).toLowerCase() === 'true'
                    || String(config.ANTI_CALL_AUDIO).toLowerCase() === 'true');
            if (videoMode && !anticall.voipActive(conn)) {
                // First call after restart/reconnect may arrive
                // before the manager started (config loaded late):
                // start it now instead of rejecting cold.
                startAnticallVoip();
            }
            if (videoMode && (anticall.voipActive(conn) || anticall.voipState(conn).pending)) {
                // Cold manager (WASM/install/clip warmup still
                // running) gets a longer claim window; an active
                // manager claims in well under 6s.
                const claimed = await anticall.waitForClaim(call.id,
                    anticall.voipActive(conn) ? 6000 : 20000);
                if (claimed) continue; // manager owns it: answering/rejecting
                console.log('[anticall] voip manager never claimed the offer, falling back to silent reject');
                const result = await anticall.handleCallEvent(conn, call, config, {
                    reason: 'voip manager never claimed the offer (not attached to this socket or ingest failed)',
                });
                console.log(`📞 Anti-call: ${result.action} (${call.isVideo ? 'video' : 'audio'} from ${call.from || call.chatId})`);
                continue;
            }
            const result = await anticall.handleCallEvent(conn, call, config);
            if (result.action !== 'ignored') {
                console.log(`📞 Anti-call: ${result.action} (${call.isVideo ? 'video' : 'audio'} from ${call.from || call.chatId})`);
            }
        }
    } catch (error) {
        console.error('❌ Anti-call error:', error.message);
    }
});

           if(process.env.RENDER_URL){
           setInterval(async () => {
             await fetch(process.env.RENDER_URL || "https://yasiya-md-x48q.onrender.com/") // Render app URL
               .then(() => console.log("Self ping OK"))
               .catch(err => console.error("Ping failed:", err));
           }, 12 * 60 * 1000); // every 12 minutes
        }


           
}


app.use((req, res, next) => {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    next();
});

app.get("/", (req, res) => {
    res.send("❤️ 𝐏𝐑𝐈𝐍𝐂𝐄 𝐌𝐃𝐗 Working successfully!");
});


    
app.listen(port, '0.0.0.0', () => console.log(`Server listening on port http://0.0.0.0:${port}`));

setTimeout(async () => {
    await connectToWA()
}, 1000 * 5);
    
process.on("uncaughtException", function (err) {
  let e = String(err);
  if (e.includes("rate-overlimit")) {
    console.error("🚦 [WA RATE LIMIT] uncaughtException:", err?.stack || err);
    return;
  }
  if (e.includes("Socket connection timeout")) {
    console.error("⏱️ [WA SOCKET TIMEOUT]", err?.stack || err);
    return;
  }
  if (e.includes("Connection Closed")) {
    console.error("🔌 [WA CONNECTION CLOSED]", err?.stack || err);
    return;
  }
  if (e.includes("Value not found")) {
    console.error("⚠️ [WA VALUE NOT FOUND]", err?.stack || err);
    return;
  }
  if (e.includes("Authentication timed out")) {
    console.error("🔐 [WA AUTH TIMEOUT]", err?.stack || err);
  }
  console.error("💥 [UNCAUGHT EXCEPTION]", err?.stack || err);
});

process.on("unhandledRejection", (reason) => {
  const text = String(reason?.stack || reason);
  if (text.includes("rate-overlimit")) {
    console.error("🚦 [WA RATE LIMIT] unhandledRejection:", text);
  } else {
    console.error("💥 [UNHANDLED REJECTION]", text);
  }
});
 }

module.exports = princeMd;
   // ========== SMART PLATFORM-AWARE STARTUP ==========

async function autoStart() {
    try {
        console.log("📡 Host Platform:", HOST_NAME);

        if (HOST_NAME === "Panel") {
            console.log("🚫 Panel detected → Bot stopped!");
            console.log("⚠️  This bot is not deployable on Panel.");
            console.log("🌐 Please deploy on: host.princetechn.com");
            process.exit(0);
        } 
        else if (HOST_NAME === "Heroku") {
            console.log("🟡 Heroku detected → Starting bot...");
            await princeMd();
        } 
        else {
            console.log("🔵 Other platform detected → Starting bot normally...");
            await princeMd();
        }

    } catch (err) {
        console.error("🚨 AUTO-START ERROR:", err);
    }
}

autoStart();
