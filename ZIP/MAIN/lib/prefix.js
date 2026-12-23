// Command prefix handling, including no-prefix mode.
//
// Stored value: a 1-3 character prefix (letters, numbers 0-9 or
// special characters, except "]" which is reserved for developers),
// or the sentinel "none" for
// no-prefix mode. In memory config.PREFIX holds "" for no-prefix mode so
// menus/usage strings render bare command names.

const NO_PREFIX = "none";

function isNoPrefix(value) {
    if (value === null || value === undefined) return false;
    const v = String(value).trim().toLowerCase();
    return v === "" || v === NO_PREFIX || v === "off" || v === "empty";
}

// Stored/db value -> in-memory config value ("" means no prefix).
function normalizePrefix(value) {
    if (value === null || value === undefined) return ".";
    if (isNoPrefix(value)) return "";
    return String(value);
}

// In-memory config value -> stored/db value.
function storedPrefix(value) {
    return isNoPrefix(value) ? NO_PREFIX : String(value);
}

function displayPrefix(value) {
    return isNoPrefix(value) ? "none" : String(value);
}

// Validate a user-supplied prefix. Returns { ok, value } where value is the
// stored form ("none" or the prefix), or { ok:false, error }.
function validatePrefix(input) {
    const raw = String(input ?? "").trim();
    if (!raw) return { ok: false, error: "empty" };
    if (isNoPrefix(raw)) return { ok: true, value: NO_PREFIX };
    if (raw.length > 3) return { ok: false, error: "too-long" };
    if (/\s/.test(raw)) return { ok: false, error: "space" };
    // "]" starts the developer eval system in index.js, so it can never
    // be a command prefix.
    if (raw.includes("]")) return { ok: false, error: "reserved" };
    // Letters, numbers 0-9 and special characters are all allowed
    // (e.g. "x", "9", "!", "#!", "a1").
    return { ok: true, value: raw };
}

function commandNameSet(commands) {
    const names = new Set();
    for (const c of commands || []) {
        if (!c) continue;
        if (c.pattern) names.add(String(c.pattern).toLowerCase());
        for (const a of c.alias || []) names.add(String(a).toLowerCase());
    }
    return names;
}

// Parse a message body into a command invocation.
//
// - Normal mode: body must start with the configured prefix (any command
//   name, known or not, matching previous behaviour).
// - No-prefix mode: the first word must exactly match a registered command
//   name/alias, so ordinary sentences never trigger commands.
// - Recovery: with a non-dot prefix, a dotted registered command always
//   works so the owner can never lock themselves out. In no-prefix mode
//   dotted commands do NOT trigger (none means bare only) except
//   ".prefix" itself, so the owner can still change back.
function parseCommand(body, configuredPrefix, commands) {
    const text = String(body || "");
    const prefix = normalizePrefix(configuredPrefix);
    const names = commandNameSet(commands);

    const finish = (command, rest, usedPrefix) => {
        const args = rest.trim() ? rest.trim().split(/ +/) : [];
        return {
            isCmd: true,
            command,
            args,
            q: args.join(" "),
            usedPrefix,
            prefix,
        };
    };
    const notCmd = { isCmd: false, command: "", args: [], q: "", usedPrefix: null, prefix };

    if (!text.trim()) return notCmd;

    if (prefix) {
        if (text.startsWith(prefix)) {
            const rest = text.slice(prefix.length).trimStart();
            const command = (rest.split(/\s+/)[0] || "").toLowerCase();
            if (command) return finish(command, rest.slice(command.length), prefix);
            return notCmd;
        }
        // Dot recovery for registered commands only.
        if (prefix !== "." && text.startsWith(".")) {
            const rest = text.slice(1).trimStart();
            const command = (rest.split(/\s+/)[0] || "").toLowerCase();
            if (command && names.has(command)) {
                return finish(command, rest.slice(command.length), ".");
            }
        }
        return notCmd;
    }

    // No-prefix mode.
    const trimmed = text.trimStart();
    if (trimmed.startsWith(".")) {
        const rest = trimmed.slice(1).trimStart();
        const command = (rest.split(/\s+/)[0] || "").toLowerCase();
        // Only ".prefix" recovery; other dotted commands do not trigger.
        if (command === "prefix" && names.has(command)) {
            return finish(command, rest.slice(command.length), ".");
        }
        return notCmd;
    }
    const firstWord = (trimmed.split(/\s+/)[0] || "").toLowerCase();
    if (firstWord && names.has(firstWord)) {
        return finish(firstWord, trimmed.slice(firstWord.length), "");
    }
    return notCmd;
}

module.exports = {
    NO_PREFIX,
    isNoPrefix,
    normalizePrefix,
    storedPrefix,
    displayPrefix,
    validatePrefix,
    commandNameSet,
    parseCommand,
};
