const fs = require('node:fs');
const path = require('node:path');

const packageRoot = path.resolve(__dirname, '..', 'node_modules', 'prince-baileys');
const packageJsonPath = path.join(packageRoot, 'package.json');
const receivePath = path.join(packageRoot, 'lib', 'Socket', 'messages-recv.js');
const libsignalCandidates = [
    path.join(packageRoot, 'node_modules', 'libsignal'),
    path.resolve(__dirname, '..', 'node_modules', 'libsignal')
];
const libsignalRoot = libsignalCandidates.find((root) =>
    fs.existsSync(path.join(root, 'package.json')) &&
    fs.existsSync(path.join(root, 'src', 'session_cipher.js'))
);

if (!fs.existsSync(packageJsonPath) || !fs.existsSync(receivePath)) {
    throw new Error('prince-baileys 1.1.7 is not installed where expected; cannot apply self-group retry fix.');
}
if (!libsignalRoot) {
    throw new Error('Could not find libsignal/src/session_cipher.js; refusing to leave decrypt-error logging ungated.');
}

const installedPackage = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
if (installedPackage.version !== '1.1.7') {
    throw new Error(`Expected prince-baileys 1.1.7, found ${installedPackage.version}; refusing to patch an unverified version.`);
}
const libsignalPackage = JSON.parse(fs.readFileSync(path.join(libsignalRoot, 'package.json'), 'utf8'));
if (!/^6\./.test(libsignalPackage.version || '')) {
    throw new Error(`Expected libsignal 6.x, found ${libsignalPackage.version}; refusing to patch an unverified version.`);
}

let source = fs.readFileSync(receivePath, 'utf8');
const original = `if (msg.key.fromMe) {
              logger.debug({ key: msg.key }, "undecryptable fromMe message: acking without a retry receipt");`;
const previousPatch = `if (msg.key.fromMe && !(0, import_WABinary.isJidGroup)(msg.key.remoteJid)) {
              logger.debug({ key: msg.key }, "undecryptable fromMe message: acking without a retry receipt");`;
// The upstream fast path skips retries for all fromMe messages. Let groups and
// self-chat echoes proceed through recovery: paired devices can lack session
// state, especially when WhatsApp supplies LID and phone-number aliases for
// the same account. Keep the fast path for other direct messages.
const patched = `if (msg.key.fromMe &&
              !(0, import_WABinary.isJidGroup)(msg.key.remoteJid) &&
              ![msg.key.senderPn, msg.key.senderLid, msg.key.senderLid?.replace(/:[0-9]+(?=@)/, '')].includes(msg.key.remoteJid) &&
              ![msg.key.senderPn, msg.key.senderLid, msg.key.senderLid?.replace(/:[0-9]+(?=@)/, '')].includes(msg.key.remoteJidAlt)) {
              logger.debug({ key: msg.key }, "undecryptable fromMe message: acking without a retry receipt");`;

if (source.includes(patched)) {
    console.log('Applied Baileys self-group retry fix is already present.');
} else if (source.includes(previousPatch)) {
    source = source.replace(previousPatch, patched);
    fs.writeFileSync(receivePath, source);
    console.log('Updated Baileys retry fix for self-chat LID/PN aliases.');
} else if (source.includes(original)) {
    source = source.replace(original, patched);
    fs.writeFileSync(receivePath, source);
    console.log('Applied Baileys self-group retry fix.');
} else {
    throw new Error('Could not find the expected Baileys decryption branch; refusing to apply a partial patch.');
}

const sessionCipherPath = path.join(libsignalRoot, 'src', 'session_cipher.js');
let sessionCipher = fs.readFileSync(sessionCipherPath, 'utf8');
const decryptLogs = `        console.error("Failed to decrypt message with any known session...");
        for (const e of errs) {
            console.error("Session error:" + e, e.stack);
        }`;
const debugOnlyDecryptLogs = `        if (String(process.env.WA_LOG_LEVEL || '').toLowerCase() === "debug") {
            console.error("Failed to decrypt message with any known session...");
            for (const e of errs) {
                console.error("Session error:" + e, e.stack);
            }
        }`;

if (sessionCipher.includes(debugOnlyDecryptLogs)) {
    console.log('libsignal decrypt-error logs are already debug-gated.');
} else if (sessionCipher.includes(decryptLogs)) {
    sessionCipher = sessionCipher.replace(decryptLogs, debugOnlyDecryptLogs);
    fs.writeFileSync(sessionCipherPath, sessionCipher);
    console.log('Gated libsignal decrypt-error logs behind WA_LOG_LEVEL=debug.');
} else {
    throw new Error('Could not find the expected libsignal decrypt-error logging block; refusing to patch an unknown version.');
}
