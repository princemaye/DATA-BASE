const fs = require('fs');
const path = require('path');

// Keep bot diagnostics in a dedicated folder beside this module.
const logsDir = path.join(__dirname, 'logs');

// Flatten newlines and normalize optional values so each log entry stays on one line.
function safeText(value, fallback = '') {
    return String(value ?? fallback).replace(/\r?\n/g, ' ').trim();
}

function debugLogsEnabled() {
    return String(process.env.WA_LOG_LEVEL || '').toLowerCase() === 'debug';
}

// Record text messages authored by the bot, including whether a parsed command matched
// the command registry. A dated file makes it easier to inspect one day's activity.
function logBotMessage({ from, isGroup, groupName, body, type, prefix, command, foundCommand }) {
    if (!debugLogsEnabled()) return;

    const now = new Date();
    const date = now.toISOString().split('T')[0];
    const time = now.toISOString();
    const chat = isGroup
        ? `GROUP: ${safeText(groupName, 'Unknown Group')} (${safeText(from)})`
        : `PRIVATE: ${safeText(from)}`;
    const text = safeText(body, '[No text]');
    const parsed = command ? `${safeText(prefix)}${safeText(command)}` : '(none)';
    const status = command ? (foundCommand ? 'matched' : 'not-found') : 'not-command';

    const entry = `[${time}] BOT MESSAGE | ${chat} | Type: ${safeText(type, 'unknown')} | Prefix: ${safeText(prefix, '.')} | Parsed: ${parsed} | Status: ${status} | Content: ${text}\n`;

    try {
        // Append instead of replacing the daily log; create the folder on first use.
        fs.mkdirSync(logsDir, { recursive: true });
        fs.appendFileSync(path.join(logsDir, `bot_messages_${date}.log`), entry);
    } catch (error) {
        console.error('[BOT LOGGER] File write failed:', error.message);
    }

    // Keep a concise live-console trace while the file retains the timestamp and details.
   // console.log(`🤖 [BOT MESSAGE] ${chat} | ${status} | ${text}`);
}

// Trace when a registered command is dispatched, including its chat type and destination.
function logBotDispatch({ command, from, isGroup }) {
    if (!debugLogsEnabled()) return;

 //   console.log(`🤖 [BOT DISPATCH] ${safeText(command, '(unknown)')} | ${isGroup ? 'group' : 'private'} | ${safeText(from)}`);
}

// Include stack details when available to help locate the failing processing stage.
function logBotError(stage, error, context = '') {
    if (!debugLogsEnabled()) return;

  //  console.error(`🤖 [BOT ERROR] ${safeText(stage)}${context ? ` | ${safeText(context)}` : ''}:`, error?.stack || error?.message || error);
}

module.exports = { logBotMessage, logBotDispatch, logBotError };
