"use strict";
// Safe core update: download -> verify -> backup -> swap -> restart.
//
// Old flow deleted lib/, plugins/ and index.js, restarted, and trusted the
// loader to re-download ~60 files one by one through the unauthenticated
// GitHub Contents API (60 requests/hour/IP). A rate limit, timeout or host
// hiccup mid-download left a half-installed bot that would not start, and
// the owner only saw "Update Failed! Check Logs."
//
// New flow never deletes the running core first:
//   1. Fetch the file manifest for the exact target commit (1 API call).
//   2. Download every file pinned to that commit from raw.githubusercontent
//      (not rate-limited like the API), retrying with backoff.
//   3. Verify each file's size and git blob SHA-1 against the manifest,
//      require the essential files, and syntax-check every .js file.
//   4. Only then swap: current core -> .prince-backup, staged core -> root.
//      Any swap error rolls the backup back into place.
//   5. Caller restarts only after this returns success.
// Session, .env, config and database files at the root are never touched:
// only the core entries listed in CORE_ENTRIES are swapped.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const vm = require("vm");

const CORE_ENTRIES = ["index.js", "logger.js", "command.js", "lib", "plugins", "scripts"];
const REQUIRED_FILES = [
    "index.js",
    "lib/update-state.js",
    "lib/safe-update.js",
    "lib/ensure-deps.js",
    "plugins/owner_cmd.js",
];
const STAGING_DIR = ".prince-update-staging";
const BACKUP_DIR = ".prince-backup";
const MIN_FILES = 20;

class UpdateError extends Error {
    constructor(stage, message, cause) {
        super(message);
        this.name = "UpdateError";
        this.stage = stage;
        if (cause) this.cause = cause;
    }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function classifyHttp(status, headers) {
    if (status === 403 || status === 429) {
        const reset = headers?.get?.("x-ratelimit-reset");
        const when = reset ? `, resets ${new Date(Number(reset) * 1000).toISOString().slice(11, 16)} UTC` : "";
        return { retryable: true, reason: `GitHub rate limit (HTTP ${status}${when})` };
    }
    if (status >= 500) return { retryable: true, reason: `GitHub server error (HTTP ${status})` };
    return { retryable: false, reason: `HTTP ${status}` };
}

async function fetchRetry(url, opts = {}) {
    const {
        timeoutMs = 30000,
        retries = 3,
        fetchImpl = globalThis.fetch,
        sleepImpl = sleep,
        accept = "application/vnd.github+json",
    } = opts;
    if (typeof fetchImpl !== "function") throw new UpdateError("download", "fetch is unavailable on this Node version");
    let lastReason = "network error";
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            let res;
            try {
                res = await fetchImpl(url, {
                    signal: controller.signal,
                    headers: { "User-Agent": "PRINCE-MDX", Accept: accept },
                });
            } finally {
                clearTimeout(timer);
            }
            if (res.ok) return res;
            const { retryable, reason } = classifyHttp(res.status, res.headers);
            lastReason = reason;
            if (!retryable) throw new UpdateError("download", `${reason} for ${url}`);
        } catch (e) {
            if (e instanceof UpdateError) throw e;
            lastReason = e?.name === "AbortError"
                ? `timed out after ${Math.round(timeoutMs / 1000)}s`
                : `network error (${e?.code || e?.message || e})`;
        }
        if (attempt < retries) await sleepImpl(1000 * 2 ** attempt);
    }
    throw new UpdateError("download", `${lastReason} for ${url} (after ${retries + 1} tries)`);
}

// Manifest of ZIP/MAIN at an exact commit: [{ path (relative to core root),
// sha (git blob sha), size }]. One API call; raw downloads do the rest.
async function fetchManifest(user, repo, commit, opts = {}) {
    const ref = commit || "main";
    const res = await fetchRetry(
        `https://api.github.com/repos/${user}/${repo}/git/trees/${ref}?recursive=1`,
        opts,
    );
    const data = await res.json().catch(() => null);
    if (!data || !Array.isArray(data.tree)) {
        throw new UpdateError("manifest", "update server returned an unreadable file list");
    }
    if (data.truncated) {
        throw new UpdateError("manifest", "file list was truncated by GitHub; refusing a partial update");
    }
    const prefix = "ZIP/MAIN/";
    const files = data.tree
        .filter((t) => t.type === "blob" && t.path.startsWith(prefix))
        .map((t) => ({ path: t.path.slice(prefix.length), sha: t.sha, size: t.size }))
        .filter((f) => f.path && !f.path.includes(".."));
    if (files.length < MIN_FILES) {
        throw new UpdateError("manifest", `only ${files.length} core files listed (expected ${MIN_FILES}+); refusing a partial update`);
    }
    const have = new Set(files.map((f) => f.path));
    const missing = REQUIRED_FILES.filter((f) => !have.has(f));
    if (missing.length) {
        throw new UpdateError("manifest", `update is missing essential files: ${missing.join(", ")}`);
    }
    return files;
}

function gitBlobSha(buf) {
    return crypto.createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
}

async function downloadFile(user, repo, commit, file, destDir, opts = {}) {
    const url = `https://raw.githubusercontent.com/${user}/${repo}/${commit || "main"}/ZIP/MAIN/${file.path.split("/").map(encodeURIComponent).join("/")}`;
    const res = await fetchRetry(url, { ...opts, accept: "*/*" });
    const buf = Buffer.from(await res.arrayBuffer());
    if (typeof file.size === "number" && buf.length !== file.size) {
        throw new UpdateError("verify", `${file.path}: downloaded ${buf.length} bytes, expected ${file.size}`);
    }
    if (file.sha && gitBlobSha(buf) !== file.sha) {
        throw new UpdateError("verify", `${file.path}: checksum mismatch (corrupt or changed download)`);
    }
    const dest = path.join(destDir, file.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
    return buf.length;
}

function syntaxCheck(dir, files) {
    for (const f of files) {
        if (!f.path.endsWith(".js")) continue;
        const code = fs.readFileSync(path.join(dir, f.path), "utf8");
        try {
            // Wrap like Node's CommonJS loader so legal top-level
            // `return` in a module is not reported as a syntax error.
            new vm.Script(
                `(function (exports, require, module, __filename, __dirname) { ${code}\n})`,
                { filename: f.path },
            );
        } catch (e) {
            throw new UpdateError("verify", `${f.path} has a syntax error (${e.message}); not installing it`);
        }
    }
}

// Swap staged core into root, keeping the previous core in .prince-backup.
// On any failure the previous core is put back before rethrowing.
function swapCore(rootDir, stagingDir) {
    for (const entry of ["index.js", "lib", "plugins"]) {
        if (!fs.existsSync(path.join(stagingDir, entry))) {
            throw new UpdateError("swap", `staged update is missing ${entry}; refusing to install an incomplete core`);
        }
    }
    const backupDir = path.join(rootDir, BACKUP_DIR);
    const oldDir = path.join(rootDir, `.prince-old-${process.pid}`);
    fs.rmSync(oldDir, { recursive: true, force: true });
    fs.mkdirSync(oldDir, { recursive: true });
    const movedOld = [];
    const movedNew = [];
    try {
        for (const entry of CORE_ENTRIES) {
            // Entries the update does not ship (e.g. scripts/) stay untouched.
            if (!fs.existsSync(path.join(stagingDir, entry))) continue;
            const current = path.join(rootDir, entry);
            if (fs.existsSync(current)) {
                fs.renameSync(current, path.join(oldDir, entry));
                movedOld.push(entry);
            }
        }
        for (const entry of CORE_ENTRIES) {
            const staged = path.join(stagingDir, entry);
            if (fs.existsSync(staged)) {
                fs.renameSync(staged, path.join(rootDir, entry));
                movedNew.push(entry);
            }
        }
        if (!fs.existsSync(path.join(rootDir, "index.js")) ||
            !fs.existsSync(path.join(rootDir, "lib")) ||
            !fs.existsSync(path.join(rootDir, "plugins"))) {
            throw new UpdateError("swap", "installed core is incomplete after swap");
        }
    } catch (e) {
        // Roll back: remove whatever new entries landed, restore the old.
        for (const entry of movedNew) {
            try { fs.rmSync(path.join(rootDir, entry), { recursive: true, force: true }); } catch (_) {}
        }
        for (const entry of movedOld) {
            try { fs.renameSync(path.join(oldDir, entry), path.join(rootDir, entry)); } catch (_) {}
        }
        fs.rmSync(oldDir, { recursive: true, force: true });
        throw e instanceof UpdateError ? e : new UpdateError("swap", `could not install new files (${e.message}); previous version restored`, e);
    }
    // Success: previous core becomes the one kept backup.
    try {
        fs.rmSync(backupDir, { recursive: true, force: true });
        fs.renameSync(oldDir, backupDir);
    } catch (_) {
        fs.rmSync(oldDir, { recursive: true, force: true });
    }
}

// Full safe update. Resolves { files, bytes } only when the new core is
// fully downloaded, verified and installed. Throws UpdateError with a
// specific stage/reason; the running core is untouched on any failure.
async function performSafeUpdate({ user, repo, commit, rootDir, onProgress, fetchImpl, sleepImpl } = {}) {
    const root = rootDir || path.join(__dirname, "..");
    const stagingDir = path.join(root, STAGING_DIR);
    const opts = { fetchImpl, sleepImpl };
    const progress = (text) => { try { onProgress && onProgress(text); } catch (_) {} };
    try {
        progress("📋 Checking update files...");
        const files = await fetchManifest(user, repo, commit, opts);

        fs.rmSync(stagingDir, { recursive: true, force: true });
        fs.mkdirSync(stagingDir, { recursive: true });

        let done = 0;
        let bytes = 0;
        const queue = [...files];
        const worker = async () => {
            while (queue.length) {
                const file = queue.shift();
                bytes += await downloadFile(user, repo, commit, file, stagingDir, opts);
                done++;
                if (done % 15 === 0 || done === files.length) {
                    progress(`⬇️ Downloaded ${done}/${files.length} files...`);
                }
            }
        };
        await Promise.all(Array.from({ length: 6 }, worker));

        progress("🔍 Verifying files...");
        syntaxCheck(stagingDir, files);
        // Keep the logger this install already runs with (deployer and
        // source loggers intentionally differ); never swap it silently.
        const currentLogger = path.join(root, "logger.js");
        if (fs.existsSync(currentLogger)) {
            fs.copyFileSync(currentLogger, path.join(stagingDir, "logger.js"));
        }

        progress("💾 Installing (previous version kept as backup)...");
        swapCore(root, stagingDir);
        return { files: files.length, bytes };
    } finally {
        try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch (_) {}
    }
}

// Do the installed core files already match the manifest at `commit`?
// Used when saved state is missing/stale but the files on disk are already
// the latest (fresh deploy / redeploy downloaded the newest core): the
// caller records the commit instead of reinstalling everything.
// logger.js is skipped: deployer and source loggers intentionally differ.
async function verifyInstalledFiles({ user, repo, commit, rootDir, fetchImpl, sleepImpl } = {}) {
    const root = rootDir || path.join(__dirname, "..");
    const files = await fetchManifest(user, repo, commit, { fetchImpl, sleepImpl });
    const mismatched = [];
    let checked = 0;
    for (const file of files) {
        if (file.path === "logger.js") continue;
        checked++;
        let buf;
        try {
            buf = fs.readFileSync(path.join(root, file.path));
        } catch (_) {
            mismatched.push(file.path);
            continue;
        }
        if (typeof file.size === "number" && buf.length !== file.size) {
            mismatched.push(file.path);
        } else if (file.sha && gitBlobSha(buf) !== file.sha) {
            mismatched.push(file.path);
        }
    }
    // Extra core .js files the update does not ship mean this is not
    // exactly the latest core (a swap would remove them).
    const shipped = new Set(files.map((f) => f.path));
    for (const dir of ["lib", "plugins"]) {
        let names = [];
        try { names = fs.readdirSync(path.join(root, dir)); } catch (_) {}
        for (const name of names) {
            if (name.endsWith(".js") && !shipped.has(`${dir}/${name}`)) {
                mismatched.push(`${dir}/${name} (extra)`);
            }
        }
    }
    return { match: mismatched.length === 0, checked, mismatched };
}

function describeError(error) {
    if (error instanceof UpdateError) return `[${error.stage}] ${error.message}`;
    return error?.message || String(error);
}

module.exports = {
    CORE_ENTRIES,
    REQUIRED_FILES,
    BACKUP_DIR,
    UpdateError,
    fetchRetry,
    fetchManifest,
    gitBlobSha,
    syntaxCheck,
    swapCore,
    performSafeUpdate,
    verifyInstalledFiles,
    describeError,
};
