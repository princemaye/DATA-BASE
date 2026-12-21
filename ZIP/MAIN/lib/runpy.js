'use strict';

const { spawn } = require('child_process');
const { Worker } = require('worker_threads');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_OUTPUT_CHARS = 20000;

/**
 * Extract the raw text after the command word from the message body,
 * preserving newlines and indentation (args/q collapse whitespace,
 * which would destroy Python code).
 */
function extractAfterCommand(body, command) {
    const text = String(body || '');
    const names = [command, 'runpy', 'pyexec', 'pythonrun'].filter(Boolean);
    for (const name of names) {
        const re = new RegExp('^\\s*[^\\w\\s]{0,3}\\s*' + name + '\\b[ \\t]*\\r?\\n?', 'i');
        if (re.test(text)) return text.replace(re, '');
    }
    return '';
}

/** Strip a surrounding ``` / ```python code fence if present. */
function stripCodeFence(text) {
    const t = String(text || '').trim();
    const m = t.match(/^```(?:python|py)?\s*\r?\n([\s\S]*?)\r?\n?```$/i);
    return m ? m[1] : t;
}

/**
 * Split "code --- answer lines" into { code, stdin, hasStdin }.
 * The separator is a line containing only --- (or ---input).
 */
function parseRunpyInput(text) {
    const raw = String(text || '');
    const lines = raw.split(/\r?\n/);
    const idx = lines.findIndex((l) => /^\s*---\s*(input)?\s*$/i.test(l));
    if (idx === -1) {
        return { code: stripCodeFence(raw), stdin: '', hasStdin: false };
    }
    return {
        code: stripCodeFence(lines.slice(0, idx).join('\n')),
        stdin: lines.slice(idx + 1).join('\n'),
        hasStdin: true,
    };
}

/**
 * Run Python source with fed stdin, hard timeout and capped output.
 * Uses a native python3/python/py binary when available; otherwise
 * falls back to bundled Pyodide (Python compiled to WebAssembly, npm
 * package `pyodide`) so .runpy works on hosts without Python.
 * Resolves { stdout, stderr, exitCode, timedOut, truncated,
 * durationMs, engine }. Rejects only if neither native Python nor
 * the bundled Pyodide is available.
 */
async function runPython(code, opts = {}) {
    const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
    const suppliedStdin = opts.stdin || '';
    const forcePyodide = opts.forcePyodide || process.env.RUNPY_FORCE_PYODIDE === '1';

    if (!forcePyodide) {
        const native = await runNativePython(code, { ...opts, timeoutMs, stdin: suppliedStdin });
        if (native) return native;
        // No native Python on this host: fall through to Pyodide.
    }
    return runPyodidePython(code, { timeoutMs, stdin: suppliedStdin });
}

function runNativePython(code, opts) {
    const timeoutMs = opts.timeoutMs;
    const suppliedStdin = opts.stdin || '';
    // Always terminate supplied answers with a newline and append spare
    // empty lines so input() returns "" instead of EOF/hanging when the
    // user supplied fewer answers than the script asks for.
    const stdinText = (suppliedStdin ? suppliedStdin.replace(/\n?$/, '\n') : '') + '\n'.repeat(20);

    return new Promise((resolve) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prince-runpy-'));
        const file = path.join(dir, 'main.py');
        fs.writeFileSync(file, String(code || ''), 'utf8');
        const started = Date.now();
        const candidates = opts.pythonBin
            ? [{ bin: opts.pythonBin, args: ['-u', '-I', file] }]
            : [
                { bin: 'python3', args: ['-u', '-I', file] },
                { bin: 'python', args: ['-u', '-I', file] },
                { bin: 'py', args: ['-u', file] },
            ];
        let attempt = 0;

        const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} };

        const launch = () => {
            const { bin, args } = candidates[attempt];
            let stdout = '';
            let stderr = '';
            let truncated = false;
            let timedOut = false;
            let settled = false;

            const child = spawn(bin, args, {
                cwd: dir,
                env: {
                    PATH: process.env.PATH || '/usr/bin:/bin',
                    HOME: dir,
                    TMPDIR: dir,
                    PYTHONUNBUFFERED: '1',
                    PYTHONDONTWRITEBYTECODE: '1',
                    LANG: 'C.UTF-8',
                },
                stdio: ['pipe', 'pipe', 'pipe'],
            });

            const timer = setTimeout(() => {
                timedOut = true;
                try { child.kill('SIGKILL'); } catch (_) {}
            }, timeoutMs);

            const collect = (chunk, isErr) => {
                const s = chunk.toString('utf8');
                if (isErr) stderr += s; else stdout += s;
                if (stdout.length + stderr.length > MAX_OUTPUT_CHARS * 4) {
                    truncated = true;
                    try { child.kill('SIGKILL'); } catch (_) {}
                }
            };
            child.stdout.on('data', (c) => collect(c, false));
            child.stderr.on('data', (c) => collect(c, true));
            child.stdin.on('error', () => {});
            try { child.stdin.end(stdinText); } catch (_) {}

            child.on('error', (err) => {
                clearTimeout(timer);
                if (settled) return;
                if (err.code === 'ENOENT' && attempt < candidates.length - 1) {
                    attempt += 1;
                    launch();
                    return;
                }
                settled = true;
                cleanup();
                // Signal "no native Python" so caller can use Pyodide.
                // An explicitly requested pythonBin that is missing is
                // treated the same way.
                resolve(null);
            });

            child.on('close', (exitCode) => {
                clearTimeout(timer);
                if (settled) return;
                settled = true;
                cleanup();
                if (stdout.length > MAX_OUTPUT_CHARS) { stdout = stdout.slice(0, MAX_OUTPUT_CHARS); truncated = true; }
                if (stderr.length > MAX_OUTPUT_CHARS) { stderr = stderr.slice(0, MAX_OUTPUT_CHARS); truncated = true; }
                resolve({
                    stdout,
                    stderr,
                    exitCode,
                    timedOut,
                    truncated,
                    durationMs: Date.now() - started,
                    engine: bin,
                });
            });
        };

        launch();
    });
}

// ---- Pyodide fallback (worker thread, lazily spawned, reused) ----

let pyodideWorker = null;
let pyodideQueue = Promise.resolve();
let pyodideSeq = 0;
let pyodideIdleTimer = null;
const PYODIDE_IDLE_MS = 5 * 60 * 1000;

function stopPyodideWorker() {
    if (pyodideIdleTimer) { clearTimeout(pyodideIdleTimer); pyodideIdleTimer = null; }
    if (pyodideWorker) {
        const w = pyodideWorker;
        pyodideWorker = null;
        w.terminate().catch(() => {});
    }
}

function getPyodideWorker() {
    if (!pyodideWorker) {
        pyodideWorker = new Worker(path.join(__dirname, 'runpy-worker.js'));
        // Never keep the bot process alive just for the Python worker.
        pyodideWorker.unref();
        pyodideWorker.on('exit', () => { pyodideWorker = null; });
    }
    return pyodideWorker;
}

function runPyodideOnce(code, answers, timeoutMs) {
    return new Promise((resolve, reject) => {
        const worker = getPyodideWorker();
        const id = ++pyodideSeq;
        const started = Date.now();
        let stdout = '';
        let stderr = '';
        let truncated = false;
        let settled = false;

        const finish = (fn, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            worker.off('message', onMessage);
            worker.off('error', onError);
            // Free the ~100MB+ Pyodide heap if runpy goes quiet.
            if (pyodideIdleTimer) clearTimeout(pyodideIdleTimer);
            pyodideIdleTimer = setTimeout(stopPyodideWorker, PYODIDE_IDLE_MS);
            if (pyodideIdleTimer.unref) pyodideIdleTimer.unref();
            fn(value);
        };

        const timer = setTimeout(() => {
            // Busy loop / long sleep inside wasm: only terminate()
            // can stop it. Next run respawns a fresh worker.
            stopPyodideWorker();
            finish(resolve, {
                stdout: stdout.slice(0, MAX_OUTPUT_CHARS),
                stderr: stderr.slice(0, MAX_OUTPUT_CHARS),
                exitCode: null,
                timedOut: true,
                truncated: truncated || stdout.length > MAX_OUTPUT_CHARS,
                durationMs: Date.now() - started,
                engine: 'pyodide',
            });
        }, timeoutMs);

        const onMessage = (msg) => {
            if (!msg || msg.id !== id) return;
            if (msg.type === 'stdout' || msg.type === 'stderr') {
                if (msg.type === 'stdout') stdout += msg.text; else stderr += msg.text;
                if (stdout.length + stderr.length > MAX_OUTPUT_CHARS * 4) {
                    truncated = true;
                    stopPyodideWorker();
                    finish(resolve, {
                        stdout: stdout.slice(0, MAX_OUTPUT_CHARS),
                        stderr: stderr.slice(0, MAX_OUTPUT_CHARS),
                        exitCode: null,
                        timedOut: false,
                        truncated,
                        durationMs: Date.now() - started,
                        engine: 'pyodide',
                    });
                }
            } else if (msg.type === 'done') {
                finish(resolve, {
                    stdout: stdout.slice(0, MAX_OUTPUT_CHARS),
                    stderr: stderr.slice(0, MAX_OUTPUT_CHARS),
                    exitCode: msg.exitCode,
                    timedOut: false,
                    truncated: truncated || stdout.length > MAX_OUTPUT_CHARS || stderr.length > MAX_OUTPUT_CHARS,
                    durationMs: Date.now() - started,
                    engine: 'pyodide',
                });
            } else if (msg.type === 'load-error') {
                finish(reject, new Error(msg.message));
            }
        };
        const onError = (err) => {
            stopPyodideWorker();
            finish(reject, new Error(
                'Bundled Python failed to start: ' + (err.message || err) +
                ' Run `npm install` on the bot server, or install python3.'
            ));
        };

        worker.on('message', onMessage);
        worker.on('error', onError);
        worker.postMessage({ id, code: String(code || ''), answers });
    });
}

function runPyodidePython(code, opts) {
    const answers = opts.stdin
        ? opts.stdin.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
        : [];
    // Serialize runs: one shared Pyodide instance, fresh globals each.
    const run = pyodideQueue.then(() => runPyodideOnce(code, answers, opts.timeoutMs));
    pyodideQueue = run.catch(() => {});
    return run;
}

/** Format a run result as one WhatsApp message. */
function formatRunResult(result, opts = {}) {
    const cap = 3000;
    const parts = [];
    const out = (result.stdout || '').replace(/\s+$/, '');
    const err = (result.stderr || '').replace(/\s+$/, '');

    if (result.timedOut) {
        parts.push(`⏱️ *Timed out after ${Math.round((opts.timeoutMs || DEFAULT_TIMEOUT_MS) / 1000)}s* — partial output below.`);
    }
    if (out) parts.push(`✅ *Output:*\n\`\`\`\n${out}\n\`\`\``);
    if (err) parts.push(`⚠️ *Error:*\n\`\`\`\n${err}\n\`\`\``);
    if (!out && !err && !result.timedOut) parts.push('✅ *Done* — no output.');
    if (opts.noInputProvided) {
        parts.push('_Tip: your code asked for input but none was given, so empty answers were used. Add a `---` line after the code, then your answers, one per line._');
    }
    if (result.exitCode !== 0 && result.exitCode !== null && !result.timedOut) {
        parts.push(`_Exit code: ${result.exitCode}_`);
    }

    let text = parts.join('\n\n');
    if (text.length > cap) {
        text = text.slice(0, cap) + '\n…(truncated)';
    } else if (result.truncated) {
        text += '\n…(output truncated)';
    }
    return text;
}

module.exports = {
    extractAfterCommand,
    stripCodeFence,
    parseRunpyInput,
    runPython,
    formatRunResult,
    DEFAULT_TIMEOUT_MS,
};
