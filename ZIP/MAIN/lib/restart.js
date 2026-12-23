// Restart handling that works on every host type deployers use.
//
// Old behaviour: `pm2 restart <package.json name>` (wrong app name on most
// hosts), falling back to process.exit(0). On plain-node hosts with no
// supervisor that exit left the bot dead until someone restarted it by hand.
//
// New behaviour, decided by what actually supervises this process:
//   Mizta Cloud / nightwabot -> blocked, restart from their panel
//   PM2 (pm_id env)          -> `pm2 restart <pm_id>`, exit fallback
//   Heroku/Koyeb/Railway/Render/Replit/Panel -> exit, platform restarts us
//   plain node (loader/start.js) -> respawn a detached copy, then exit
const fs = require("fs");
const path = require("path");

const NOTICE_FILE = ".prince-restart.json";
const NOTICE_MAX_AGE_MS = 10 * 60 * 1000;

let restarting = false;

function isBlockedHost(hostName) {
    return hostName === "Mizta Cloud" || hostName === "nightwabot";
}

function detectSupervisor(env = process.env) {
    if (env.pm_id !== undefined && env.pm_id !== "") return "pm2";
    if (env.DYNO) return "heroku";
    if (env.KOYEB_APP_NAME) return "koyeb";
    if (env.RAILWAY_PROJECT_ID) return "railway";
    if (env.RENDER) return "render";
    if (env.REPL_ID || env.REPL_SLUG) return "replit";
    if (env.P_SERVER_ID || env.P_SERVER_UUID) return "panel";
    if (env.GLITCH_PROJECT_NAME || env.PROJECT_DOMAIN) return "glitch";
    return "plain";
}

function planRestart({ hostName, env = process.env } = {}) {
    if (isBlockedHost(hostName)) return { action: "blocked", supervisor: "mizta" };
    const supervisor = detectSupervisor(env);
    if (supervisor === "pm2") return { action: "pm2", supervisor, pmId: String(env.pm_id) };
    if (supervisor === "plain") return { action: "respawn", supervisor };
    return { action: "exit", supervisor };
}

// --- back-online notice -------------------------------------------------
// .restart saves {chatJid, msgKey, at}; on boot the bot edits that message
// to "Back online" so the owner sees the restart actually completed.
function noticePath(rootDir) {
    return path.join(rootDir || path.join(__dirname, ".."), NOTICE_FILE);
}

function writeRestartNotice(notice, rootDir) {
    try {
        fs.writeFileSync(noticePath(rootDir), JSON.stringify({ ...notice, at: notice.at || Date.now() }));
        return true;
    } catch (_) {
        return false;
    }
}

function readRestartNotice(rootDir, now = Date.now()) {
    try {
        const file = noticePath(rootDir);
        if (!fs.existsSync(file)) return null;
        const notice = JSON.parse(fs.readFileSync(file, "utf8"));
        fs.unlinkSync(file); // clear first: never announce twice
        if (!notice?.chatJid || !notice.at || now - notice.at > NOTICE_MAX_AGE_MS) return null;
        return notice;
    } catch (_) {
        return null;
    }
}

// --- graceful shutdown ----------------------------------------------------
async function gracefulClose(conn, timeoutMs = 3000) {
    if (!conn) return;
    const close = async () => {
        try { conn.ev?.removeAllListeners?.("connection.update"); } catch (_) {}
        try { await conn.ws?.close?.(); } catch (_) {}
        try { conn.end?.(new Error("restart")); } catch (_) {}
    };
    await Promise.race([
        close(),
        new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
}

// --- perform --------------------------------------------------------------
async function performRestart({
    hostName,
    env = process.env,
    delayMs = 800,
    exec: execFn,
    spawn: spawnFn,
    exit: exitFn,
    sleep: sleepFn,
    log = console.log,
} = {}) {
    if (restarting) return { action: "already-restarting" };
    const plan = planRestart({ hostName, env });
    if (plan.action === "blocked") return plan;
    restarting = true;

    const sleep = sleepFn || ((ms) => new Promise((r) => setTimeout(r, ms)));
    const exit = exitFn || ((code) => process.exit(code));
    if (delayMs > 0) await sleep(delayMs); // let the WhatsApp message deliver

    if (plan.action === "pm2") {
        const exec = execFn || require("child_process").exec;
        log(`🔄 Restarting via PM2 (id ${plan.pmId})...`);
        const ok = await new Promise((resolve) => {
            try {
                exec(`pm2 restart ${plan.pmId}`, (error) => resolve(!error));
            } catch (_) {
                resolve(false);
            }
        });
        if (!ok) {
            log("🔄 PM2 restart failed, exiting for PM2 to revive...");
            exit(0);
        }
        return plan;
    }

    if (plan.action === "respawn") {
        const spawn = spawnFn || require("child_process").spawn;
        log("🔄 Restarting by respawning (no supervisor detected)...");
        const child = spawn(process.execPath, process.argv.slice(1), {
            detached: true,
            stdio: "inherit",
            env: { ...env, PRINCE_RESTARTED_AT: String(Date.now()) },
            cwd: process.cwd(),
        });
        child.unref?.();
        exit(0);
        return plan;
    }

    log(`🔄 Restarting via process exit (${plan.supervisor} will revive)...`);
    exit(0);
    return plan;
}

function _resetForTests() {
    restarting = false;
}

module.exports = {
    isBlockedHost,
    detectSupervisor,
    planRestart,
    writeRestartNotice,
    readRestartNotice,
    gracefulClose,
    performRestart,
    NOTICE_FILE,
    _resetForTests,
};
