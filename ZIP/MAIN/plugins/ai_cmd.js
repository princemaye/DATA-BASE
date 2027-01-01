// ============================= R E Q U E S T =============================
const axios = require("axios");
const { cmd } = require("../command");
const config = require("../config");
const { PRINCE_API_KEY } = require("../lib/prince-api");
const { fetchJson, uploadToCatbox } = require("../lib/functions");
const { blackbox } = require("../lib/scraper");
const { downloadMediaMessage } = require("prince-baileys");

const PRINCE_API_BASE = "https://api.princetechn.com/api/ai";

// ============================= L A N G U A G E =============================
var allLangs = require("../lib/language.json");
var LANG = config.LANG === 'EN' ? 'EN' 
         : config.LANG === 'FR' ? 'FR' 
         : 'EN';

var lang = allLangs[LANG];
var { queryMsg, noInputMsg, unsupportedLangMsg, errorMg } = lang;

// ============================= HELPER FUNCTION =============================
async function callPrinceAI(query) {
    try {
        const url = `${PRINCE_API_BASE}/ai?apikey=${PRINCE_API_KEY}&q=${encodeURIComponent(query)}`;
        const res = await fetchJson(url);
        if (res?.success && res?.result) {
            return { success: true, data: res.result };
        }
        return { success: false, data: null };
    } catch (e) {
        console.error("Prince AI Error:", e.message);
        return { success: false, data: null };
    }
}

//============================ MAIN AI COMMAND ============================
cmd({
    pattern: "ai",
    react: "🤖",
    alias: ["prince", "princeai", "ask"],
    desc: "Chat with Prince AI",
    category: "ai",
    use: "ai <query>",
    filename: __filename
},
async (conn, mek, m, { from, args, reply, prefix, q }) => {
    if (!q) return await reply(noInputMsg, `\`${prefix}ai your question\``);

    try {
        const result = await callPrinceAI(q);
        
        if (result.success) {
            await reply(result.data, '🤖');
        } else {
            const scraperData = await blackbox(q).catch(() => null);
            if (scraperData) {
                await reply(scraperData, '🤖');
            } else {
                await reply(errorMg);
            }
        }
    } catch (error) {
        console.error("AI Error:", error.message);
        await reply(errorMg);
    }
});

//============================ BLACKBOX AI ============================
cmd({
    pattern: "blackbox",
    react: "👾",
    alias: ["bbox", "bb"],
    desc: "Use BlackBox AI to get a response",
    category: "ai",
    use: "blackbox <query>",
    filename: __filename
},
async (conn, mek, m, { from, reply, q }) => {
    try {
        if (!q) return await reply(queryMsg, '🧠');

        const scraperData = await blackbox(q).catch(() => null);
        
        if (scraperData) {
            await reply(scraperData, '🧠');
        } else {
            const result = await callPrinceAI(q);
            if (result.success) {
                await reply(result.data, '🧠');
            } else {
                await reply(errorMg);
            }
        }

    } catch (e) {
        await conn.sendMessage(from, { react: { text: '❌', key: mek.key } });
        console.error(e);
        await reply(errorMg);
    }
});

//============================ GEMINI AI ============================
cmd({
    pattern: "gemini",
    react: "💎",
    alias: ["geminiai", "geminichat", "ai2"],
    desc: "Use Gemini AI to get a response",
    category: "ai",
    use: "gemini <query>",
    filename: __filename
},
async (conn, mek, m, { from, args, reply, prefix, q }) => {
    if (!q) return await reply(noInputMsg, `\`${prefix}gemini your question\``);

    try {
        const res = await fetchJson(`https://ymd-ai.onrender.com/api/gemini?q=${encodeURIComponent(q)}`).catch(() => null);
        
        if (res?.data) {
            await reply(res.data, '💎');
        } else {
            const result = await callPrinceAI(q);
            if (result.success) {
                await reply(result.data, '💎');
            } else {
                await reply(errorMg);
            }
        }
    } catch (error) {
        console.error("Gemini API Error:", error.message);
        await reply(errorMg);
    }
});

//============================ META AI ============================
cmd({
    pattern: "meta",
    react: "🌐",
    alias: ["metaai", "metachat", "ai4"],
    desc: "Use Meta AI to get a response",
    category: "ai",
    use: "meta <query>",
    filename: __filename
},
async (conn, mek, m, { from, reply, q }) => {
    try {
        if (!q) return await reply(queryMsg, '🌐');
        
        const data = await fetchJson("https://api.siputzx.my.id/api/ai/metaai?query=" + encodeURIComponent(q)).catch(() => null);
        
        if (data?.data) {
            await reply(data.data, '🌐');
        } else {
            const result = await callPrinceAI(q);
            if (result.success) {
                await reply(result.data, '🌐');
            } else {
                await reply(errorMg);
            }
        }

    } catch (e) {
        await conn.sendMessage(from, { react: { text: '❌', key: mek.key } });
        console.error(e);
        await reply(errorMg);
    }
});

//============================ CHATGPT AI ============================
cmd({
    pattern: "chatgpt",
    react: "🧠",
    alias: ["gptai", "chatgptchat", "gpt", "ai5"],
    desc: "Use ChatGPT AI to get a response",
    category: "ai",
    use: "chatgpt <query>",
    filename: __filename
},
async (conn, mek, m, { from, reply, q }) => {
    try {
        if (!q) return await reply(queryMsg, '🧠');

        const res1 = await fetchJson("https://api.dreaded.site/api/chatgpt?text=" + encodeURIComponent(q)).catch(() => null);

        if (res1?.success && res1?.result?.prompt) {
            await reply(res1.result.prompt, '🧠');
        } else {
            const result = await callPrinceAI(q);
            if (result.success) {
                await reply(result.data, '🧠');
            } else {
                await reply(errorMg);
            }
        }

    } catch (e) {
        await conn.sendMessage(from, { react: { text: '❌', key: mek.key } });
        console.error(e);
        await reply(errorMg);
    }
});

//============================ AI CODE ============================
cmd({
    pattern: "aicode",
    react: "💻",
    alias: ["codeai", "codechat", "ai6"],
    desc: "Use AI to generate code",
    category: "ai",
    use: "aicode <language | prompt>",
    filename: __filename
},
async (conn, mek, m, { from, reply, q }) => {
    try {
        if (!q) return await reply("❗️Please provide a query like: `javascript | how to reverse a string`", '💻');

        const supportedLangs = ["javascript", "typescript", "python", "swift", "ruby", "csharp", "go", "rust", "php", "matlab", "r", "java", "c", "cpp"];

        let lang = 'javascript';
        let text = q;

        if (q.includes("|")) {
            const parts = q.split("|");
            lang = parts[0].trim().toLowerCase();
            text = parts.slice(1).join("|").trim();
        }

        if (!supportedLangs.includes(lang)) {
            return await reply(`❌ Unsupported language. Use: ${supportedLangs.join(", ")}`, '💻');
        }

        const res = await fetchJson(`https://api.dreaded.site/api/aicode?prompt=${encodeURIComponent(text)}&language=${encodeURIComponent(lang)}`).catch(() => null);

        if (res?.success && res?.result?.prompt?.code) {
            await reply("```" + lang + "\n" + res.result.prompt.code + "\n```", '💻');
        } else {
            const codePrompt = `Write ${lang} code for: ${text}. Only provide the code, no explanation.`;
            const result = await callPrinceAI(codePrompt);
            if (result.success) {
                await reply(result.data, '💻');
            } else {
                await reply("❌ AI response failed. Please try again.");
            }
        }

    } catch (e) {
        console.error(e);
        await conn.sendMessage(from, { react: { text: '❌', key: mek.key } });
        await reply(errorMg);
    }
});

//============================ IMAGE GENERATION ============================
// Prince API imagine (one call, 5-60s): .imagine <prompt> | <style> | <ratio>
cmd({
    pattern: "imagine",
    react: "🎨",
    alias: ["imagegen", "imagegenai", "ai7", "genimg"],
    desc: "Generate an image from text (optional | style | ratio)",
    category: "ai",
    use: "imagine <prompt> | anime | 16:9",
    filename: __filename
},
async (conn, mek, m, { from, reply, q }) => {
    try {
        if (!q) return reply("🎨 Describe the image.\nExample: .imagine a cat in space\nOptional: .imagine a cat | anime | 16:9");
        const parts = q.split("|").map((x) => x.trim()).filter(Boolean);
        const prompt = parts[0];
        let style, ratio;
        for (const part of parts.slice(1)) {
            if (/^\d{1,2}:\d{1,2}$/.test(part)) ratio = part;
            else style = part;
        }
        await m.react("⏳");
        const { data } = await axios.get(`${PRINCE_API_BASE}/imagine`, {
            params: { apikey: PRINCE_API_KEY, prompt, style, ratio },
            timeout: 300000,
        });
        const imageUrl = data?.result?.image_url;
        if (!data?.success || !imageUrl) throw new Error(data?.error || "API returned no image");
        await m.react("✅");
        return conn.sendMessage(from, {
            image: { url: imageUrl },
            caption: `🎨 *${prompt.length > 60 ? `${prompt.slice(0, 57)}…` : prompt}*${style ? `\n🖌️ ${style}` : ""}${ratio ? ` · ${ratio}` : ""}\n> ${config.FOOTER}`,
        }, { quoted: mek });
    } catch (e) {
        console.error("imagine error:", e.message);
        try { await m.react("❌"); } catch (_) {}
        return reply(`❌ Image failed: ${e.response?.data?.error || (e.code === "ECONNABORTED" ? "timed out, try again" : e.message)}`);
    }
});

//============================ TRANSLATE ============================
cmd({
    pattern: "translate",
    react: "🌍",
    alias: ["tr", "trans"],
    desc: "Translate text to another language",
    category: "ai",
    use: "translate <lang> | <text>",
    filename: __filename
},
async (conn, mek, m, { from, reply, q }) => {
    try {
        if (!q) return await reply("❗️Usage: .translate en | Bonjour", '🌍');

        let targetLang = 'en';
        let text = q;

        if (q.includes("|")) {
            const parts = q.split("|");
            targetLang = parts[0].trim().toLowerCase();
            text = parts.slice(1).join("|").trim();
        }

        const translatePrompt = `Translate the following text to ${targetLang}: "${text}". Only provide the translation, no explanation.`;
        const result = await callPrinceAI(translatePrompt);
        
        if (result.success) {
            await reply(`🌍 *Translation (${targetLang.toUpperCase()})*\n\n${result.data}`, '🌍');
        } else {
            await reply(errorMg);
        }

    } catch (e) {
        await conn.sendMessage(from, { react: { text: '❌', key: mek.key } });
        console.error(e);
        await reply(errorMg);
    }
});

//============================ SUMMARIZE ============================
cmd({
    pattern: "summarize",
    react: "📝",
    alias: ["sum", "summary", "tldr"],
    desc: "Summarize text or article",
    category: "ai",
    use: "summarize <text>",
    filename: __filename
},
async (conn, mek, m, { from, reply, q }) => {
    try {
        if (!q) return await reply("❗️Please provide text to summarize", '📝');

        const summarizePrompt = `Summarize the following text in a concise manner: "${q}"`;
        const result = await callPrinceAI(summarizePrompt);
        
        if (result.success) {
            await reply(`📝 *Summary*\n\n${result.data}`, '📝');
        } else {
            await reply(errorMg);
        }

    } catch (e) {
        await conn.sendMessage(from, { react: { text: '❌', key: mek.key } });
        console.error(e);
        await reply(errorMg);
    }
});

//============================ EXPLAIN ============================
cmd({
    pattern: "explain",
    react: "📚",
    alias: ["eli5", "define"],
    desc: "Explain a concept simply",
    category: "ai",
    use: "explain <topic>",
    filename: __filename
},
async (conn, mek, m, { from, reply, q }) => {
    try {
        if (!q) return await reply("❗️Please provide a topic to explain", '📚');

        const explainPrompt = `Explain "${q}" in simple terms that anyone can understand. Be concise but thorough.`;
        const result = await callPrinceAI(explainPrompt);
        
        if (result.success) {
            await reply(`📚 *Explanation: ${q}*\n\n${result.data}`, '📚');
        } else {
            await reply(errorMg);
        }

    } catch (e) {
        await conn.sendMessage(from, { react: { text: '❌', key: mek.key } });
        console.error(e);
        await reply(errorMg);
    }
});

//============================ BIBLE AI COMMAND ============================
const bibleSourcesCache = new Map();

cmd({
    pattern: "bibleai",
    react: "📖",
    alias: ["aibible", "scripture"],
    desc: "Ask Bible-based questions and get answers with references",
    category: "ai",
    use: "bibleai <question>",
    filename: __filename
},
async (conn, mek, m, { from, args, reply, prefix, q }) => {
    if (!q) return await reply(`📖 Ask a Bible question.\n\nExample: ${prefix}bibleai what is faith`);

    try {
        const res = await axios.get(`https://apisKeith.top/ai/bible?q=${encodeURIComponent(q)}`);
        const data = res.data;

        if (!data.status || !data.result?.results?.data?.answer) {
            return reply("❌ No Bible answer found.");
        }

        const answer = data.result.results.data.answer;
        const sources = data.result.results.data.sources;

        const caption = `📖 *${q}*\n\n${answer}\n\n📌 *Sources:* Reply with a number to view\n` +
            sources.map((src, i) => {
                if (src.type === "verse") return `${i + 1}. 📜 ${src.text}`;
                if (src.type === "article") return `${i + 1}. 📘 ${src.title}`;
                return `${i + 1}. ${src.text || src.title || "Source"}`;
            }).join("\n");

        const sent = await conn.sendMessage(from, { text: caption }, { quoted: mek });
        const messageId = sent.key.id;
        
        bibleSourcesCache.set(messageId, { sources, from, timestamp: Date.now() });
        
        setTimeout(() => bibleSourcesCache.delete(messageId), 5 * 60 * 1000);

    } catch (e) {
        console.error("bibleai error:", e);
        await reply("❌ Error fetching Bible answer: " + e.message);
    }
});

cmd({
    on: "body"
}, async (conn, mek, m, { from, body }) => {
    try {
        const quoted = mek.message?.extendedTextMessage?.contextInfo;
        if (!quoted?.stanzaId) return;
        
        const cached = bibleSourcesCache.get(quoted.stanzaId);
        if (!cached || cached.from !== from) return;
        
        const index = parseInt(body?.trim()) - 1;
        if (isNaN(index)) return;
        
        const selected = cached.sources[index];
        if (!selected) {
            return conn.sendMessage(from, { text: "❌ Invalid number. Reply with a valid source number." }, { quoted: mek });
        }

        await conn.sendMessage(from, { react: { text: "📖", key: mek.key } });

        if (selected.type === "verse") {
            const ref = selected.bcv?.referenceLong?.replace(/\s+/g, "").replace(":", ":") || selected.text;
            try {
                const verseRes = await axios.get(`https://apisKeith.top/search/bible?q=${encodeURIComponent(ref)}`);
                const verseData = verseRes.data;

                if (!verseData.status || !verseData.result?.verses) {
                    return conn.sendMessage(from, { text: `❌ Couldn't fetch verse: ${selected.text}` }, { quoted: mek });
                }

                const verses = verseData.result.verses.map(v =>
                    `📖 *${v.book} ${v.chapter}:${v.verse}*\n${v.text}`
                ).join("\n\n");

                await conn.sendMessage(from, { text: verses }, { quoted: mek });
            } catch (err) {
                console.error("Verse fetch error:", err);
                await conn.sendMessage(from, { text: "❌ Error fetching verse text." }, { quoted: mek });
            }
        } else if (selected.type === "article") {
            await conn.sendMessage(from, {
                image: { url: selected.image },
                caption: `📘 *${selected.title}*\n\n${selected.text}\n\n🔗 ${selected.url}`
            }, { quoted: mek });
        }
    } catch (e) {
        console.log("Bible source handler error:", e.message);
    }
});


// ═══════════════════════════════════════════════════════════════════════════
//  PHOTO EDITOR COMMANDS  (Prince API image-edit, one call)
//  .photoedit <prompt>                 reply to an image (or image caption)
//  .photoedit <image url> | <prompt>   edit an image from a link
//  photoedit2 / photoedit3 are the same editor; old model/resolution
//  arguments are accepted and ignored.
// ═══════════════════════════════════════════════════════════════════════════

const PHOTOEDIT_TIMEOUT = 300000; // generation can take minutes; wait for it
// Model/resolution names from the old photoedit2/photoedit3 usage. They are
// dropped from the prompt so old habits keep working on the new editor.
const PHOTOEDIT_LEGACY_ARGS = new Set([
    'ezremove_4.0', 'ezremove_4.0_pro', 'ezremove_3.0', 'ezremove_3.0_pro',
    'nano_banana', 'nano_banana_pro', 'seedream_4', 'seedream_45',
    'gpt-image-1', 'gpt_image_1', '1k', '2k', '4k',
]);

// Split the command text into { prompt, url }. A quoted/current image always
// wins: when one is present the whole text is the instruction, so a link
// mentioned in the prompt can never hide the image being replied to. Without
// an image, the first http(s) link is the image and the rest is the prompt.
function parsePhotoEditArgs(q, hasImage) {
    let text = String(q || '').trim();
    let url = null;
    if (!hasImage) {
        const match = text.match(/https?:\/\/[^\s|]+/i);
        if (match) {
            url = match[0].replace(/[)\].,]+$/, '');
            text = (text.slice(0, match.index) + ' ' + text.slice(match.index + match[0].length)).trim();
        }
    }
    // Drop legacy "| <model> | <resolution>" tails, keep any other pipe text.
    const prompt = text.split('|')
        .map((part) => part.trim())
        .filter((part) => part && !PHOTOEDIT_LEGACY_ARGS.has(part.toLowerCase()))
        .join(' | ')
        .replace(/\s+/g, ' ')
        .trim();
    return { prompt, url };
}

// The image to edit: the current message if it is an image (caption command),
// else the quoted image. Returns { download, mimetype } or null.
function editableImageSource(mek, m, quoted) {
    if (mek?.message?.imageMessage) {
        return {
            mimetype: mek.message.imageMessage.mimetype || 'image/jpeg',
            download: () => downloadMediaMessage(mek, 'buffer', {}),
        };
    }
    const target = quoted?.download ? quoted : (m?.quoted?.download ? m.quoted : null);
    if (!target) return null;
    const type = target.type || target.mtype || '';
    const mimetype = target.mimetype || target.msg?.mimetype || '';
    if (type !== 'imageMessage' && !mimetype.startsWith('image/')) return null;
    return { mimetype: mimetype || 'image/jpeg', download: () => target.download() };
}

function photoEditError(e) {
    if (e?.code === 'ECONNABORTED') return 'the edit took too long and timed out. Try again.';
    const apiMsg = e?.response?.data?.error || e?.response?.data?.message;
    if (apiMsg) return String(apiMsg).replace(/https?:\/\/\S+/gi, '').trim().slice(0, 200);
    if (e?.response?.status) return 'the editor is busy right now. Try again in a moment.';
    return e?.message || 'something went wrong. Try again.';
}

// Shared handler for photoedit / photoedit2 / photoedit3 (+ aliases).
async function photoEditHandler(conn, mek, m, { from, q, quoted, reply }) {
    const source = editableImageSource(mek, m, quoted);
    const { prompt, url } = parsePhotoEditArgs(q, !!source);
    if (!prompt || (!source && !url)) {
        return reply(
            '🎨 *Photo edit*\n' +
            'Reply to an image: `.photoedit make the background a beach`\n' +
            'Or with a link: `.photoedit <image url> | make the background a beach`'
        );
    }
    try { await m.react('⏳'); } catch (_) {}
    try {
        let data;
        if (source) {
            // Send the image bytes straight to our own API (no public upload).
            const buf = await source.download();
            if (!buf?.length) throw new Error('could not download that image. Try sending it again.');
            const mime = source.mimetype.split(';')[0].trim().toLowerCase() || 'image/jpeg';
            const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }[mime] || 'jpg';
            let body;
            const headers = {};
            if (typeof FormData !== 'undefined' && typeof Blob !== 'undefined') {
                body = new FormData();
                body.append('image', new Blob([buf], { type: mime }), `photo.${ext}`);
                body.append('prompt', prompt);
            } else {
                const FormDataPkg = require('form-data');
                body = new FormDataPkg();
                body.append('image', buf, { filename: `photo.${ext}`, contentType: mime });
                body.append('prompt', prompt);
                Object.assign(headers, body.getHeaders());
            }
            ({ data } = await axios.post(`${PRINCE_API_BASE}/image-edit`, body, {
                params: { apikey: PRINCE_API_KEY },
                headers,
                timeout: PHOTOEDIT_TIMEOUT,
                maxBodyLength: Infinity,
                maxContentLength: Infinity,
            }));
        } else {
            ({ data } = await axios.get(`${PRINCE_API_BASE}/image-edit`, {
                params: { apikey: PRINCE_API_KEY, url, prompt },
                timeout: PHOTOEDIT_TIMEOUT,
            }));
        }
        const imageUrl = data?.result?.image_url || data?.result?.url;
        if (!data?.success || !imageUrl) {
            throw new Error(data?.error || data?.message || 'the editor could not process this image. Try a different photo or prompt.');
        }
        try { await m.react('✅'); } catch (_) {}
        return conn.sendMessage(from, {
            image: { url: imageUrl },
            caption: `> ${config.FOOTER}`,
        }, { quoted: mek });
    } catch (e) {
        console.error('photoedit error:', e.message);
        try { await m.react('❌'); } catch (_) {}
        return reply(`❌ Photo edit failed: ${photoEditError(e)}`);
    }
}

const photoEditCommands = [
    ['photoedit', ['pedit', 'editphoto'], '🎨'],
    ['photoedit2', ['pedit2', 'editphoto2', 'gptphoto'], '🖼️'],
    ['photoedit3', ['pedit3', 'editphoto3', 'aiphoto'], '✨'],
];
for (const [pattern, alias, react] of photoEditCommands) {
    cmd({
        pattern,
        alias,
        react,
        desc: 'AI photo editor — reply to an image with a prompt',
        category: 'ai',
        use: `.${pattern} <prompt>  (reply to image)`,
        filename: __filename,
    }, photoEditHandler);
}


const GIFTED_PE_KEY = 'gifted';
const GIFTED_PE_BASE = 'https://api.giftedtech.co.ke/api/tools';

// ═══════════════════════════════════════════════════════════════════════════
//  GIFTED TOOLS — AUDIO & IMAGE PROCESSING
// ═══════════════════════════════════════════════════════════════════════════

// Helper: download quoted/current AUDIO → upload to Catbox → return public URL
// Also accepts a bare URL passed as q (user pastes an audio link)
async function getUploadedAudioUrl(conn, mek, m, q) {
    // If user supplied a direct URL, use it straight away
    if (q && (q.startsWith('http://') || q.startsWith('https://'))) return q.trim();

    try {
        const msgType = mek.message
            ? Object.keys(mek.message).find(k => k !== 'messageContextInfo' && k !== 'senderKeyDistributionMessage')
            : null;

        const isAudio = t => t === 'audioMessage' || t === 'documentMessage';
        let buf = null;

        if (isAudio(msgType)) {
            buf = await downloadMediaMessage(mek, 'buffer', {});
        } else if (m.quoted && isAudio(m.quoted.type)) {
            buf = await m.quoted.download();
        }
        if (!buf) return null;

        return await uploadToCatbox(buf, 'audio.mp3') || null;
    } catch {
        return null;
    }
}

// ── vocalremover (V1) ────────────────────────────────────────────────────────
cmd({
    pattern: 'vocalremover',
    alias: ['removevocals', 'splitvocals', 'vrm'],
    react: '🎙️',
    desc: 'Remove/separate vocals from a song — reply to audio or paste a URL',
    category: 'ai',
    use: '.vocalremover  (reply to audio OR .vocalremover <audio URL>)',
    filename: __filename,
},
async (conn, mek, m, { from, q, reply }) => {
    try {
        const audioUrl = await getUploadedAudioUrl(conn, mek, m, q);
        if (!audioUrl) return reply('*Please reply to an audio message or provide an audio URL.*');

        const statusMsg = await conn.sendMessage(from, { text: '🎙️ _Separating vocals..._' }, { quoted: mek });

        const res = await fetchJson(
            `${GIFTED_PE_BASE}/vocalremover?apikey=${GIFTED_PE_KEY}&url=${encodeURIComponent(audioUrl)}`
        );

        const { title, vocals, instrumental } = res?.result || {};
        if (!vocals && !instrumental) {
            await conn.sendMessage(from, { text: '❌ *Failed. The API could not process this audio.*', edit: statusMsg.key });
            return;
        }

        await conn.sendMessage(from, { text: '✅ _Separation complete! Sending tracks..._', edit: statusMsg.key });

        if (vocals) {
            await conn.sendMessage(from, {
                audio: { url: vocals },
                mimetype: 'audio/mpeg',
                ptt: false,
            }, { quoted: mek });
            await conn.sendMessage(from, { text: `🎤 *Vocals* — ${title || 'track'}\n> ${config.FOOTER}` }, { quoted: mek });
        }
        if (instrumental) {
            await conn.sendMessage(from, {
                audio: { url: instrumental },
                mimetype: 'audio/mpeg',
                ptt: false,
            }, { quoted: mek });
            await conn.sendMessage(from, { text: `🎵 *Instrumental* — ${title || 'track'}\n> ${config.FOOTER}` }, { quoted: mek });
        }

    } catch (e) {
        console.error('vocalremover error:', e.message);
        reply('❌ *An error occurred. Please try again.*');
    }
});

// ── vocalremover2 (V2) ───────────────────────────────────────────────────────
cmd({
    pattern: 'vocalremover2',
    alias: ['removevocals2', 'splitvocals2', 'vrm2'],
    react: '🎚️',
    desc: 'Vocal remover v2 (3 tracks: original + vocals + instrumental)',
    category: 'ai',
    use: '.vocalremover2  (reply to audio OR .vocalremover2 <audio URL>)',
    filename: __filename,
},
async (conn, mek, m, { from, q, reply }) => {
    try {
        const audioUrl = await getUploadedAudioUrl(conn, mek, m, q);
        if (!audioUrl) return reply('*Please reply to an audio message or provide an audio URL.*');

        const statusMsg = await conn.sendMessage(from, { text: '🎚️ _Separating tracks (v2)..._' }, { quoted: mek });

        const res = await fetchJson(
            `${GIFTED_PE_BASE}/vocalremoverv2?apikey=${GIFTED_PE_KEY}&url=${encodeURIComponent(audioUrl)}`
        );

        const { title, original, vocals, instrumental } = res?.result || {};
        if (!vocals && !instrumental) {
            await conn.sendMessage(from, { text: '❌ *Failed. The API could not process this audio.*', edit: statusMsg.key });
            return;
        }

        await conn.sendMessage(from, { text: '✅ _Separation complete! Sending tracks..._', edit: statusMsg.key });

        const tracks = [
            { url: original,     label: '🔊 Original' },
            { url: vocals,       label: '🎤 Vocals' },
            { url: instrumental, label: '🎵 Instrumental' },
        ];

        for (const { url, label } of tracks) {
            if (!url) continue;
            await conn.sendMessage(from, {
                audio: { url },
                mimetype: 'audio/mpeg',
                ptt: false,
            }, { quoted: mek });
            await conn.sendMessage(from, { text: `${label} — ${title || 'track'}\n> ${config.FOOTER}` }, { quoted: mek });
        }

    } catch (e) {
        console.error('vocalremover2 error:', e.message);
        reply('❌ *An error occurred. Please try again.*');
    }
});


cmd({
    pattern: 'tts',
    alias: ['texttospeech', 'speak'],
    react: '🔊',
    desc: 'Convert text to a voice note (optional | voice, see .voices)',
    category: 'ai',
    use: 'tts <text> | fr_female',
    filename: __filename,
}, async (conn, mek, m, { from, reply, q }) => {
    try {
        let text = (q || '').trim();
        if (!text && m.quoted) {
            const qt = m.quoted;
            text = (typeof qt.msg === 'string') ? qt.msg : (qt.msg?.text || qt.msg?.caption || '');
        }
        if (!text) return reply("🔊 Usage: *.tts <text>*\nOptional voice: *.tts hello | fr_female* (list: *.voices*)\nOr reply to a message with *.tts*");
        let voice = 'en_uk_female';
        const parts = text.split('|').map((x) => x.trim());
        if (parts.length > 1 && /^[a-z]{2}_[a-z0-9_]+$/i.test(parts[parts.length - 1])) {
            voice = parts.pop().toLowerCase();
            text = parts.join('|').trim();
        }
        if (text.length > 1000) return reply("❌ Text too long (max 1000 characters).");
        await m.react("⏳");
        // WhatsApp voice notes (ptt) must be OGG/Opus — MP3 ptt won't play.
        const { data } = await axios.get(`${PRINCE_API_BASE}/tts`, {
            params: { apikey: PRINCE_API_KEY, text, voice, lang: voice.split('_')[0], format: 'ogg' },
            timeout: 60000,
        });
        const audioUrl = data?.result?.audio_url;
        if (!data?.success || !audioUrl) throw new Error(data?.error || "API returned no audio");
        try {
            const audioRes = await axios.get(audioUrl, { responseType: 'arraybuffer', timeout: 60000 });
            await m.react("✅");
            return conn.sendMessage(from, {
                audio: Buffer.from(audioRes.data),
                mimetype: 'audio/ogg; codecs=opus',
                ptt: true,
            }, { quoted: mek });
        } catch (_) {
            // Fallback: MP3 as normal audio (ptt:false) so it still plays.
            const { data: mp3Data } = await axios.get(`${PRINCE_API_BASE}/tts`, {
                params: { apikey: PRINCE_API_KEY, text, voice, lang: voice.split('_')[0] },
                timeout: 60000,
            });
            await m.react("✅");
            return conn.sendMessage(from, {
                audio: { url: mp3Data.result.audio_url },
                mimetype: 'audio/mpeg',
                ptt: false,
            }, { quoted: mek });
        }
    } catch (e) {
        console.error('TTS error:', e.message);
        try { await m.react("❌"); } catch (_) {}
        return reply(`❌ Speech failed: ${e.response?.data?.error || e.message}\nCheck the voice name with *.voices*`);
    }
});

module.exports = { parsePhotoEditArgs };
