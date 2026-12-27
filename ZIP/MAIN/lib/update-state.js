"use strict";
// Commit-aware update state for .update.
//
// The installed commit is remembered in a small JSON file at the bot root
// (.prince-update.json). Root is used on purpose: .update deletes lib/,
// plugins/ and index.js before restarting, and the loader re-downloads them,
// so anything stored inside those folders would be lost. The root file
// survives, which is how the bot knows it is already up to date.
//
// Flow:
//   .update  -> fetch latest commit from the update repo
//            -> same as saved  : "already up to date", nothing changed
//            -> files already match latest (state missing/stale, e.g. a
//               redeploy downloaded the newest core): record the commit
//               locally + in DB, no reinstall, no restart
//            -> different/none : safe-update swap, then record the commit
//               locally + in DB *before* restarting
//   startup  -> pending file found: promote it + mirror to DB
//            -> local state only: mirror it to DB (self-heal)
//            -> DB state only: restore the local file from DB
//            -> no state at all: record latest only if installed files
//               verifiably match it
//
// Why DB-before-restart matters: hosts like Heroku/Koyeb have an ephemeral
// filesystem — a restart/redeploy wipes .prince-update.json and the pending
// file, so promotion-after-restart never happens there and every .update
// reinstalled. The DB copy is the one that survives, so it is written (and
// verified) while the old process is still alive.
const fs = require("fs");
const path = require("path");

const STATE_FILE = ".prince-update.json";
const PENDING_FILE = ".prince-update-pending.json";
const DEFAULT_ROOT = path.join(__dirname, "..");

function statePath(rootDir = DEFAULT_ROOT) {
    return path.join(rootDir, STATE_FILE);
}
function pendingPath(rootDir = DEFAULT_ROOT) {
    return path.join(rootDir, PENDING_FILE);
}

function readJson(file) {
    try {
        const data = JSON.parse(fs.readFileSync(file, "utf8"));
        return data && typeof data === "object" ? data : null;
    } catch (_) {
        return null;
    }
}

function writeJson(file, data) {
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, file);
    return data;
}

function readState(rootDir = DEFAULT_ROOT) {
    return readJson(statePath(rootDir));
}
function readPending(rootDir = DEFAULT_ROOT) {
    return readJson(pendingPath(rootDir));
}

function writeState(state, rootDir = DEFAULT_ROOT) {
    return writeJson(statePath(rootDir), {
        commit: state.commit || null,
        version: state.version || null,
        updatedAt: state.updatedAt || new Date().toISOString(),
    });
}

function writePending(state, rootDir = DEFAULT_ROOT) {
    return writeJson(pendingPath(rootDir), {
        commit: state.commit || null,
        version: state.version || null,
        requestedAt: new Date().toISOString(),
    });
}

// Called on startup after the loader has re-downloaded core files: the
// pending commit is now the installed one.
function promotePending(rootDir = DEFAULT_ROOT) {
    const pending = readPending(rootDir);
    if (!pending || (!pending.commit && !pending.version)) return null;
    const state = writeState(
        { commit: pending.commit, version: pending.version },
        rootDir,
    );
    try { fs.unlinkSync(pendingPath(rootDir)); } catch (_) {}
    return state;
}

function shortSha(sha) {
    return sha ? String(sha).slice(0, 7) : "unknown";
}

// Pure decision: should .update delete files and restart?
// saved/latest: { commit, version } (either field may be missing).
function decideUpdate(saved, latest, force = false) {
    if (force) return { action: "update", reason: "force" };
    if (!latest || (!latest.commit && !latest.version)) {
        return { action: "unknown", reason: "no-latest" };
    }
    if (saved && saved.commit && latest.commit) {
        return saved.commit === latest.commit
            ? { action: "up-to-date", reason: "same-commit" }
            : { action: "update", reason: "new-commit" };
    }
    // Commit unknown on one side (e.g. GitHub API rate-limited): fall back
    // to comparing release versions.
    if (saved && saved.version && latest.version) {
        return String(saved.version) === String(latest.version)
            ? { action: "up-to-date", reason: "same-version" }
            : { action: "update", reason: "new-version" };
    }
    return { action: "update", reason: saved ? "unknown-saved" : "no-saved-state" };
}

function parseLatestCommit(json) {
    if (!json || typeof json.sha !== "string" || !json.sha) return null;
    return {
        commit: json.sha,
        date: json.commit?.committer?.date || json.commit?.author?.date || null,
        message: json.commit?.message || null,
    };
}

async function fetchWithTimeout(url, timeoutMs, fetchImpl) {
    const doFetch = fetchImpl || globalThis.fetch;
    if (typeof doFetch !== "function") throw new Error("fetch unavailable");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await doFetch(url, {
            signal: controller.signal,
            headers: {
                "User-Agent": "PRINCE-MDX",
                Accept: "application/vnd.github+json",
            },
        });
    } finally {
        clearTimeout(timer);
    }
}

// Latest commit of the update repo. Returns null (never throws) when GitHub
// is unreachable or rate-limited, so callers can fall back to version check.
async function fetchLatestCommit(user, repo, opts = {}) {
    try {
        const res = await fetchWithTimeout(
            `https://api.github.com/repos/${user}/${repo}/commits/main`,
            opts.timeoutMs || 10000,
            opts.fetchImpl,
        );
        if (!res || !res.ok) return null;
        return parseLatestCommit(await res.json());
    } catch (_) {
        return null;
    }
}

async function fetchReleaseVersion(user, repo, opts = {}) {
    try {
        const res = await fetchWithTimeout(
            `https://raw.githubusercontent.com/${user}/${repo}/refs/heads/main/BOT-DATA/data.json`,
            opts.timeoutMs || 10000,
            opts.fetchImpl,
        );
        if (!res || !res.ok) return null;
        const data = await res.json();
        return data?.releaseVersion || null;
    } catch (_) {
        return null;
    }
}

// Mirror the installed commit into the per-bot USER-DB config, through the
// same ymd_db.input path setenv uses. Returns true only when the DB write
// actually landed: ymd_db.input swallows its own errors and returns
// undefined on failure, so an unchecked call used to report success while
// UPDATE_COMMIT was never saved.
async function mirrorToDb(ymdDb, tableName, state) {
    if (!ymdDb || !tableName || !state || !state.commit) return false;
    try {
        const savedCommit = await ymdDb.input(tableName, "UPDATE_COMMIT", state.commit, "Update commit");
        if (!savedCommit) return false;
        const savedDate = await ymdDb.input(
            tableName,
            "UPDATE_DATE",
            state.updatedAt || new Date().toISOString(),
            "Update date",
        );
        return !!savedDate;
    } catch (_) {
        return false;
    }
}

// The saved installed commit, from the local file and/or the DB-mirrored
// config. Either may be missing (ephemeral filesystem wiped the file, or
// the DB was never written); when both exist and differ, the one with the
// later timestamp wins, ties go to the DB copy (it survives restarts).
function resolveSaved(localState, configLike) {
    const local = localState?.commit
        ? { commit: localState.commit, version: localState.version || null, updatedAt: localState.updatedAt || null, source: "local" }
        : null;
    const db = configLike?.UPDATE_COMMIT
        ? { commit: configLike.UPDATE_COMMIT, version: localState?.version || null, updatedAt: configLike.UPDATE_DATE || null, source: "db" }
        : null;
    if (!local) return db;
    if (!db || db.commit === local.commit) return local;
    const localTime = Date.parse(local.updatedAt || "") || 0;
    const dbTime = Date.parse(db.updatedAt || "") || 0;
    return dbTime >= localTime ? db : local;
}

// Record a commit as installed: local state file + pending file (startup
// promotion stays as a belt-and-braces path on persistent hosts) and the
// DB mirror, retried. Call this BEFORE restarting after an update, and
// when installed files already match latest. Returns { state, dbSaved }.
async function recordInstalled(state, rootDir = DEFAULT_ROOT, ymdDb = null, tableName = null, opts = {}) {
    const saved = writeState(state, rootDir);
    try { writePending(state, rootDir); } catch (_) {}
    let dbSaved = false;
    const attempts = opts.attempts || 3;
    const sleepImpl = opts.sleepImpl || ((ms) => new Promise((r) => setTimeout(r, ms)));
    for (let i = 0; i < attempts && !dbSaved; i++) {
        if (i) await sleepImpl(1000 * i);
        dbSaved = await mirrorToDb(ymdDb, tableName, saved);
    }
    return { state: saved, dbSaved };
}

module.exports = {
    STATE_FILE,
    PENDING_FILE,
    statePath,
    pendingPath,
    readState,
    readPending,
    writeState,
    writePending,
    promotePending,
    shortSha,
    decideUpdate,
    parseLatestCommit,
    fetchLatestCommit,
    fetchReleaseVersion,
    mirrorToDb,
    resolveSaved,
    recordInstalled,
};
