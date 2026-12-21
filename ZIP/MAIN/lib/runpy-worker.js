'use strict';

/**
 * Pyodide (Python compiled to WebAssembly) worker for .runpy.
 *
 * Runs in a worker_thread so that:
 *  - time.sleep() / busy loops never block the bot's event loop, and
 *  - the parent can terminate() the worker on timeout (a hung
 *    in-process Pyodide could not be interrupted).
 *
 * The worker is spawned lazily on first fallback use and reused
 * (Pyodide takes a few seconds to load); each run gets fresh globals.
 * Protocol: parent sends { id, code, answers } and receives
 * { id, type: 'stdout'|'stderr', text } chunks, then
 * { id, type: 'done', exitCode } or { id, type: 'load-error', message }.
 */

const { parentPort } = require('worker_threads');

let pyodidePromise = null;
let currentAnswers = [];

function post(msg) {
    try { parentPort.postMessage(msg); } catch (_) {}
}

async function getPyodide() {
    if (!pyodidePromise) {
        pyodidePromise = (async () => {
            let loadPyodide;
            try {
                ({ loadPyodide } = require('pyodide'));
            } catch (err) {
                throw new Error(
                    'Bundled Python (pyodide) is not installed. ' +
                    'Run `npm install` on the bot server, or install python3.'
                );
            }
            const py = await loadPyodide();
            // input(): hand back supplied answers one by one, then
            // empty strings forever so input() returns "" instead
            // of raising EOFError / hanging.
            py.setStdin({
                stdin: () => (currentAnswers.length ? currentAnswers.shift() : ''),
            });
            return py;
        })();
        // Do not cache a failed load forever; a later npm install
        // + retry should be able to succeed without a bot restart.
        pyodidePromise.catch(() => { pyodidePromise = null; });
    }
    return pyodidePromise;
}

// Wrapper executed inside Pyodide. Catching SystemExit here is
// essential: an uncaught sys.exit() would terminate the whole
// Node process via Emscripten's quit handler.
const WRAPPER = `
import sys as _sys
import traceback as _tb

_exit_code = 0
_globals = {"__name__": "__main__", "__file__": "main.py"}
try:
    exec(compile(_user_code, "main.py", "exec"), _globals)
except SystemExit as _e:
    if _e.code is None:
        _exit_code = 0
    elif isinstance(_e.code, int):
        _exit_code = _e.code
    else:
        print(_e.code, file=_sys.stderr)
        _exit_code = 1
except BaseException:
    _tb.print_exc()
    _exit_code = 1
`;

parentPort.on('message', async (msg) => {
    const { id, code, answers } = msg || {};
    let py;
    try {
        py = await getPyodide();
    } catch (err) {
        post({ id, type: 'load-error', message: err.message || String(err) });
        return;
    }

    currentAnswers = Array.isArray(answers) ? answers.slice() : [];
    py.setStdout({ batched: (s) => post({ id, type: 'stdout', text: s + '\n' }) });
    py.setStderr({ batched: (s) => post({ id, type: 'stderr', text: s + '\n' }) });

    const globals = py.toPy({ _user_code: String(code || '') });
    let exitCode = 0;
    try {
        await py.runPythonAsync(WRAPPER, { globals });
        const result = globals.get('_exit_code');
        exitCode = typeof result === 'number' ? result : 0;
    } catch (err) {
        // Wrapper should catch everything Python-side; this is for
        // JS-level failures (e.g. wasm abort). Report, don't crash.
        post({ id, type: 'stderr', text: String((err && err.message) || err) + '\n' });
        exitCode = 1;
    } finally {
        try { globals.destroy(); } catch (_) {}
        currentAnswers = [];
    }
    post({ id, type: 'done', exitCode });
});
