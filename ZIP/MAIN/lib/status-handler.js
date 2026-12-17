const STATUS_JID = 'status@broadcast';
const crypto = require('crypto');
const REACTABLE_TYPES = new Set([
  'imageMessage', 'videoMessage', 'extendedTextMessage', 'conversation',
  'audioMessage', 'documentMessage', 'stickerMessage', 'contactMessage',
  'locationMessage'
]);
const EMOJIS = ['🧩', '🍉', '💜', '🌸', '🪴', '💊', '💫', '🍂', '🌟', '🎋', '😶‍🌫️', '🫀', '🧿', '👀', '🤖', '🚩', '🥰', '🗿', '💙', '🌝', '🖤', '💚'];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const debugEnabled = () => String(process.env.WA_LOG_LEVEL || '').toLowerCase() === 'debug';
const debug = (...args) => { if (debugEnabled()) console.log('[AutoStatus]', ...args); };

function unwrapMessage(message) {
  let current = message;
  for (let i = 0; current && i < 6; i += 1) {
    if (current.ephemeralMessage?.message) current = current.ephemeralMessage.message;
    else if (current.viewOnceMessage?.message) current = current.viewOnceMessage.message;
    else if (current.viewOnceMessageV2?.message) current = current.viewOnceMessageV2.message;
    else if (current.deviceSentMessage?.message) current = current.deviceSentMessage.message;
    else break;
  }
  return current || null;
}

function jid(value) {
  if (!value) return null;
  const text = Buffer.isBuffer(value) ? value.toString() : String(value);
  if (text.includes('@')) return text;
  return `${text}@s.whatsapp.net`;
}

function statusEntry(message) {
  if (!message?.key || message.key.remoteJid !== STATUS_JID) return null;
  const author = message.key.participant || message.key.participantLid || message.key.senderPn || message.key.remoteJidAlt;
  if (!author || !message.key.id) return null;
  const inner = unwrapMessage(message.message);
  const type = inner ? Object.keys(inner).find((key) => !['messageContextInfo', 'senderKeyDistributionMessage'].includes(key)) : null;
  return { message, key: message.key, author, inner, type, id: `${author}:${message.key.id}` };
}

function rawStatusMessage(node) {
  const attrs = node?.attrs || {};
  const id = attrs.id || attrs.msgid || attrs.message_id;
  const author = attrs.participant || attrs.author || attrs.from || attrs.sender;
  if (!id || !author) return null;
  return {
    key: {
      remoteJid: STATUS_JID,
      id: String(id),
      participant: String(author),
      participantPn: attrs.participantPn || attrs.senderPn || attrs.recipient
    },
    message: null,
    _rawStatus: true
  };
}

function resolveRecipient(client, entry) {
  const key = entry.key;
  const lid = [entry.author, key.participantLid, key.participantAlt, key.remoteJidAlt]
    .map((value) => value && String(value))
    .find((value) => value.endsWith('@lid'));
  const phone = [key.participantPn, key.senderPn, key.remoteJidAlt, key.participantAlt, entry.author]
    .map(jid)
    .find((value) => value && value.endsWith('@s.whatsapp.net'));
  return { lid: lid || null, phone: phone || null };
}

function sendReactionAndWaitForAck(client, key, statusJidList, messageId) {
  if (typeof client.ws?.on !== 'function') {
    return client.sendMessage(STATUS_JID, { react: { key, text: EMOJIS[Math.floor(Math.random() * EMOJIS.length)] } }, { statusJidList, messageId })
      .then(() => false);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.ws.off?.('CB:ack,class:message', onAck);
      client.ws.removeListener?.('CB:ack,class:message', onAck);
      resolve(value);
    };
    const onAck = (node) => {
      const ackId = node?.attrs?.id || node?.attrs?.message_id;
      if (ackId && String(ackId) === String(messageId)) finish(true);
    };
    client.ws.on('CB:ack,class:message', onAck);
    timer = setTimeout(() => finish(false), 15000);
    client.sendMessage(STATUS_JID, { react: { key, text: EMOJIS[Math.floor(Math.random() * EMOJIS.length)] } }, { statusJidList, messageId })
      .then((sent) => {
        if (!sent) finish(false);
      })
      .catch((error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          client.ws.off?.('CB:ack,class:message', onAck);
          client.ws.removeListener?.('CB:ack,class:message', onAck);
          reject(error);
        }
      });
  });
}

function attachStatusHandlers(client, { getSettings } = {}) {
  if (!client?.ev || typeof getSettings !== 'function') throw new Error('attachStatusHandlers requires a client and getSettings');
  const seen = new Map();
  const pending = new Set();
  let stopped = false;

  const settings = () => {
    const value = getSettings() || {};
    return {
      read: String(value.read ?? value.AUTO_READ_STATUS ?? 'false') === 'true',
      react: String(value.react ?? value.AUTO_REACT_STATUS ?? 'false') === 'true'
    };
  };

  const process = async (candidate) => {
    if (stopped) return;
    const entry = statusEntry(candidate);
    if (!entry || seen.has(entry.id) || pending.has(entry.id)) return;
    const opts = settings();
    if (!opts.read && !opts.react) return;
    pending.add(entry.id);
    try {
      const { lid, phone: initialPhone } = resolveRecipient(client, entry);
      let phone = initialPhone;
      if (!phone && lid && typeof client.getJidFromLid === 'function') {
        phone = jid(await client.getJidFromLid(lid).catch(() => null));
      }
      const receiptTarget = phone || lid || entry.author;
      debug(`status=${entry.key.id} poster=${entry.author} phone=${phone || 'none'} lid=${lid || 'none'} read=${opts.read} react=${opts.react}`);

      if (opts.read && typeof client.sendReceipt === 'function') {
        await client.sendReceipt(STATUS_JID, receiptTarget, [entry.key.id], 'read');
        debug(`read receipt sent status=${entry.key.id}`);
      }

      // Raw CB:status notifications have no decrypted body, but their
      // original key is sufficient for WhatsApp to validate a reaction.
      if (opts.react && (!entry.inner || REACTABLE_TYPES.has(entry.type))) {
        const target = lid || phone || entry.author;
        const self = client.user?.lid || client.user?.id;
        const statusJidList = [target, self].filter(Boolean).filter((value, index, all) => all.indexOf(value) === index);
        let acknowledged = false;
        for (let attempt = 1; attempt <= 3 && !acknowledged; attempt += 1) {
          const messageId = crypto.randomBytes(16).toString('hex').toUpperCase();
          acknowledged = await sendReactionAndWaitForAck(client, entry.key, statusJidList, messageId);
          debug(`reaction status=${entry.key.id} attempt=${attempt} ack=${acknowledged}`);
          if (!acknowledged && attempt < 3) await sleep(2000);
        }
        if (!acknowledged) throw new Error(`WhatsApp did not acknowledge reaction for ${entry.key.id}`);
      }
      seen.set(entry.id, Date.now());
    } catch (error) {
      console.error(`[AutoStatus] ${entry.key.id} failed: ${error.message}`);
    } finally {
      pending.delete(entry.id);
    }
  };

  const onUpsert = ({ messages = [] } = {}) => Promise.allSettled(messages.map(process));
  client.ev.on('messages.upsert', onUpsert);

  const onStatus = (node) => {
    const message = rawStatusMessage(node);
    if (message) process(message).catch(() => {});
  };
  if (typeof client.ws?.on === 'function') client.ws.on('CB:status', onStatus);

  const cleanup = () => {
    stopped = true;
    client.ev.off?.('messages.upsert', onUpsert);
    if (typeof client.ws?.off === 'function') client.ws.off('CB:status', onStatus);
    else client.ws?.removeListener?.('CB:status', onStatus);
  };
  return { stop: cleanup };
}

module.exports = { attachStatusHandlers, unwrapMessage };
