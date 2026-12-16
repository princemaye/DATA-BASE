const fs = require('fs');
const path = require('path');

const logsDir = path.join(__dirname, 'logs');

function safeText(value, fallback = '') {
    return String(value ?? fallback).replace(/\r?\n/g, ' ').trim();
}

function logBotMessage({ from, isGroup, groupName, body, type, prefix, command, foundCommand }) {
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
        fs.mkdirSync(logsDir, { recursive: true });
        fs.appendFileSync(path.join(logsDir, `bot_messages_${date}.log`), entry);
    } catch (error) {
        console.error('[BOT LOGGER] File write failed:', error.message);
    }

    console.log(`🤖 [BOT MESSAGE] ${chat} | ${status} | ${text}`);
}

function logBotDispatch({ command, from, isGroup }) {
    console.log(`🤖 [BOT DISPATCH] ${safeText(command, '(unknown)')} | ${isGroup ? 'group' : 'private'} | ${safeText(from)}`);
}

function logBotError(stage, error, context = '') {
    console.error(`🤖 [BOT ERROR] ${safeText(stage)}${context ? ` | ${safeText(context)}` : ''}:`, error?.stack || error?.message || error);
}

module.exports = { logBotMessage, logBotDispatch, logBotError };
