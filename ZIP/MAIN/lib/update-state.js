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
//            -> same as saved  : "already up to date", nothing deleted
//            -> different/none : write .prince-update-pending.json, delete
//                                core files, restart (loader re-downloads)
//   startup  -> pending file found: promote it to saved state + mirror to DB
//            -> no state at all (fresh deploy): record latest as installed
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
// same ymd_db.input path setenv uses. Best-effort: DB failure must never
// block an update or boot. Local file stays the source of truth.
async function mirrorToDb(ymdDb, tableName, state) {
    if (!ymdDb || !tableName || !state) return false;
    try {
        if (state.commit) {
            await ymdDb.input(tableName, "UPDATE_COMMIT", state.commit, "Update commit");
        }
        await ymdDb.input(
            tableName,
            "UPDATE_DATE",
            state.updatedAt || new Date().toISOString(),
            "Update date",
        );
        return true;
    } catch (_) {
        return false;
    }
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
};
