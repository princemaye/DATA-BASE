'use strict';
// Dependency guard: runs before any other require in index.js.
//
// Why: deployers install dependencies once from the public shell repo
// (PRINCE-MDXI package.json). The .update command only replaces core files
// (lib/plugins/index.js) from DATA-BASE — it never runs npm install. So when
// a core update starts requiring a package that is not in the deployer's
// node_modules, the bot crashes on restart with "Cannot find module".
//
// This check compares lib/deps-manifest.json (every package core code
// requires, with its version spec) against node_modules and installs only
// the missing ones, once. A marker file with the manifest hash prevents
// install loops if npm fails (e.g. no network / read-only host): the bot
// still tries to start and the log says exactly what is missing.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

function defaultManifest() {
    try {
        return require('./deps-manifest.json');
    } catch (_) {
        return {};
    }
}

function findMissing(root, manifest, fsImpl) {
    return Object.keys(manifest).filter((name) => {
        try {
            return !fsImpl.existsSync(path.join(root, 'node_modules', name, 'package.json'));
        } catch (_) {
            return true;
        }
    });
}

function ensureDeps(options = {}) {
    const root = options.root || path.join(__dirname, '..');
    const manifest = options.manifest || defaultManifest();
    const fsImpl = options.fs || fs;
    const spawn = options.spawn || spawnSync;
    const log = options.log || console.log;
    const markerPath = path.join(root, '.prince-deps-installed.json');

    const missing = findMissing(root, manifest, fsImpl);
    if (!missing.length) return { missing: [], installed: false, skipped: false };

    const hash = crypto.createHash('sha256')
        .update(JSON.stringify(manifest) + '|' + missing.slice().sort().join(','))
        .digest('hex');

    // Already attempted this exact missing set: do not loop installs on
    // every restart. A new manifest (next update) changes the hash.
    try {
        const marker = JSON.parse(fsImpl.readFileSync(markerPath, 'utf8'));
        if (marker && marker.hash === hash) {
            log(`[deps] Still missing: ${missing.join(', ')} (install already attempted; run "npm install" manually)`);
            return { missing, installed: false, skipped: true };
        }
    } catch (_) { /* no marker yet */ }

    const specs = missing.map((name) => `${name}@${manifest[name]}`);
    log(`[deps] Missing packages: ${missing.join(', ')}`);
    log('[deps] Installing them now (first start after an update can take a few minutes)...');
    let ok = false;
    try {
        const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
        const res = spawn(npm, ['install', '--no-audit', '--no-fund', ...specs], {
            cwd: root,
            stdio: 'inherit',
            timeout: 10 * 60 * 1000,
        });
        ok = !res.error && res.status === 0;
        if (!ok) log(`[deps] npm install failed${res.error ? `: ${res.error.message}` : ` (exit ${res.status})`}`);
    } catch (e) {
        log(`[deps] npm install failed: ${e.message}`);
    }

    try {
        fsImpl.writeFileSync(markerPath, JSON.stringify({ hash, missing, ok, at: new Date().toISOString() }, null, 2));
    } catch (_) { /* read-only host: marker is best-effort */ }

    const stillMissing = findMissing(root, manifest, fsImpl);
    if (stillMissing.length) {
        log(`[deps] WARNING still missing after install: ${stillMissing.join(', ')} — bot may fail to start. Run "npm install" in the bot folder.`);
    } else {
        log('[deps] All dependencies installed ✅');
    }
    return { missing, installed: ok && !stillMissing.length, skipped: false };
}

module.exports = { ensureDeps, findMissing };
