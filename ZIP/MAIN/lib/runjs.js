'use strict';

const util = require('util');
const path = require('path');
const { createRequire } = require('module');
const { extractAfterCommand } = require('./runpy');

const DEFAULT_TIMEOUT_MS = 30000;
const MAX_OUTPUT_CHARS = 3000;

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

/** Strip a surrounding ``` / ```js code fence if present. */
function stripJsFence(text) {
    const t = String(text || '').trim();
    const m = t.match(/^```(?:js|javascript|node)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/i);
    return m ? m[1] : t;
}

/**
 * Get JS code from inline text after the command, or from a quoted
 * (replied-to) message when nothing inline. Returns '' if no code.
 */
function extractJsCode(body, command, quotedText) {
    const inline = stripJsFence(extractAfterCommand(body, command));
    if (inline.trim()) return inline;
    return stripJsFence(quotedText || '');
}

/** require() rooted at the bot folder, like the ] eval in index.js. */
function botRequire() {
    try {
        return createRequire(path.join(process.cwd(), 'index.js'));
    } catch (_) {
        return require;
    }
}

function formatValue(value) {
    if (typeof value === 'string') return value;
    return util.inspect(value, {
        depth: 4,
        maxArrayLength: 50,
        maxStringLength: 1000,
        breakLength: 80,
        compact: false,
    });
}

function cleanError(err) {
    if (!err) return 'Unknown error';
    const head = `${err.name || 'Error'}: ${err.message || String(err)}`;
    const frames = String(err.stack || '')
        .split('\n')
        .slice(1)
        .map((l) => l.trim())
        .filter((l) => l && !/runjs\.js|node:internal/.test(l))
        .slice(0, 4);
    return frames.length ? `${head}\n${frames.join('\n')}` : head;
}

/**
 * Run JS in-process with Baileys context. DEVELOPER-ONLY feature:
 * context.conn is the live socket, so this is full bot control.
 *
 * context keys become variables in the code (conn, m, mek, from,
 * sender, isGroup, config, reply, ...). Top-level await works.
 * A single expression's value, or an explicit `return`, is reported.
 * console.log/info/warn/error are captured.
 *
 * Resolves { logs, value, hasValue, error, timedOut, durationMs }.
 * Timeout is a race: async code that ignores it keeps running in the
 * background, we just stop waiting and report partial logs.
 */
async function runJs(code, context = {}, opts = {}) {
    const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
    const logs = [];
    const capture = (...args) => {
        try { logs.push(util.format(...args)); } catch (_) { logs.push(String(args[0])); }
    };
    const fakeConsole = {
        log: capture, info: capture, warn: capture,
        error: capture, debug: capture, dir: (v) => capture(formatValue(v)),
    };

    const scope = {
        console: fakeConsole,
        require: botRequire(),
        util,
        Buffer,
        process,
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        ...context,
    };
    const names = Object.keys(scope).filter((n) => /^[A-Za-z_$][\w$]*$/.test(n));
    const values = names.map((n) => scope[n]);
    const src = String(code || '').trim();

    let fn;
    try {
        // Single expression: report its value, e.g. `conn.user`
        fn = new AsyncFunction(...names, `return (${src}\n);`);
    } catch (_) {
        try {
            // Statements / explicit return / declarations
            fn = new AsyncFunction(...names, src);
        } catch (err) {
            return {
                logs, value: undefined, hasValue: false,
                error: cleanError(err), timedOut: false, durationMs: 0,
            };
        }
    }

    const started = Date.now();
    let timer;
    const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
    });
    const run = (async () => {
        try {
            const value = await fn(...values);
            return { value, hasValue: value !== undefined };
        } catch (err) {
            return { error: cleanError(err) };
        }
    })();

    const result = await Promise.race([run, timeout]);
    clearTimeout(timer);
    return {
        logs,
        value: result.value,
        hasValue: !!result.hasValue,
        error: result.error || null,
        timedOut: !!result.timedOut,
        durationMs: Date.now() - started,
    };
}

/** Format a runJs result as one WhatsApp message. */
function formatJsResult(result, opts = {}) {
    const parts = [];
    const logs = (result.logs || []).join('\n').replace(/\s+$/, '');

    if (result.timedOut) {
        parts.push(`⏱️ *Timed out after ${Math.round((opts.timeoutMs || DEFAULT_TIMEOUT_MS) / 1000)}s* — code may still be running in background. Partial output below.`);
    }
    if (logs) parts.push(`📤 *Console:*\n\`\`\`\n${logs}\n\`\`\``);
    if (result.error) {
        parts.push(`⚠️ *Error:*\n\`\`\`\n${result.error}\n\`\`\``);
    } else if (result.hasValue) {
        parts.push(`✅ *Result:*\n\`\`\`\n${formatValue(result.value)}\n\`\`\``);
    } else if (!logs && !result.timedOut) {
        parts.push('✅ *Done* — no output. Use `return` or `console.log()` to see values.');
    }

    let text = parts.join('\n\n');
    if (text.length > MAX_OUTPUT_CHARS) {
        text = text.slice(0, MAX_OUTPUT_CHARS) + '\n…(truncated)';
    }
    return text;
}

module.exports = {
    extractJsCode,
    stripJsFence,
    runJs,
    formatJsResult,
    formatValue,
    DEFAULT_TIMEOUT_MS,
};
