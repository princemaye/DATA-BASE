"use strict";
/**
 * IDE Lyrics menu presets: one numbered reply picks orientation,
 * programming language and animation style together.
 * Plain `idelyrics <song>` shows this menu; direct option tokens
 * (idelyrics landscape python typing <song>) skip it.
 */
const PRESETS = [
  { orientation: "portrait", language: "js", style: "typing", label: "Portrait · JavaScript · Typing" },
  { orientation: "portrait", language: "ts", style: "typing", label: "Portrait · TypeScript · Typing" },
  { orientation: "portrait", language: "python", style: "typing", label: "Portrait · Python · Typing" },
  { orientation: "portrait", language: "rust", style: "typing", label: "Portrait · Rust · Typing" },
  { orientation: "portrait", language: "java", style: "typing", label: "Portrait · Java · Typing" },
  { orientation: "portrait", language: "cpp", style: "typing", label: "Portrait · C++ · Typing" },
  { orientation: "landscape", language: "js", style: "typing", label: "Landscape · JavaScript · Typing" },
  { orientation: "landscape", language: "ts", style: "typing", label: "Landscape · TypeScript · Typing" },
  { orientation: "landscape", language: "python", style: "typing", label: "Landscape · Python · Typing" },
  { orientation: "landscape", language: "rust", style: "typing", label: "Landscape · Rust · Typing" },
  { orientation: "landscape", language: "java", style: "typing", label: "Landscape · Java · Typing" },
  { orientation: "landscape", language: "cpp", style: "typing", label: "Landscape · C++ · Typing" },
  { orientation: "portrait", language: "js", style: "autocomplete", label: "Portrait · JavaScript · Autocomplete" },
  { orientation: "portrait", language: "js", style: "error", label: "Portrait · JavaScript · Error+Terminal" },
  { orientation: "landscape", language: "js", style: "autocomplete", label: "Landscape · JavaScript · Autocomplete" },
  { orientation: "landscape", language: "js", style: "error", label: "Landscape · JavaScript · Error+Terminal" },
  { orientation: "portrait", language: "python", style: "python", label: "Portrait · Python · Black" },
  { orientation: "landscape", language: "python", style: "python", label: "Landscape · Python · Black" },
  { orientation: "portrait", language: "js", style: "pro", label: "Portrait · JavaScript · Pro" },
  { orientation: "landscape", language: "js", style: "pro", label: "Landscape · JavaScript · Pro" },
  { orientation: "portrait", language: "js", style: "cinematic", label: "Portrait · JavaScript · Cinematic" },
  { orientation: "landscape", language: "js", style: "cinematic", label: "Landscape · JavaScript · Cinematic" },
  { orientation: "portrait", language: "python", style: "cinematic", label: "Portrait · Python · Cinematic" },
  { orientation: "landscape", language: "python", style: "cinematic", label: "Landscape · Python · Cinematic" },
];

const LANGUAGE_TOKENS = {
  js: "js", javascript: "js",
  ts: "ts", typescript: "ts",
  python: "python", py: "python",
  rust: "rust", rs: "rust",
  java: "java",
  cpp: "cpp", "c++": "cpp", cplusplus: "cpp",
};
const STYLE_TOKENS = {
  typing: "typing", classic: "typing", first: "typing",
  autocomplete: "autocomplete",
  error: "error",
  black: "python",
  pro: "pro",
  cinematic: "cinematic", cine: "cinematic",
};
const ORIENTATION_TOKENS = {
  portrait: "portrait", vertical: "portrait",
  landscape: "landscape", horizontal: "landscape", wide: "landscape",
};

/**
 * Parse leading option tokens. Returns { direct, duration, orientation,
 * language, style, query }. `direct` is true when the user gave at
 * least one option, so no menu is shown. Plain song = menu.
 */
function parseIdeLyricsArgs(q) {
  let duration = 60;
  let orientation = "portrait";
  let language = "js";
  let style = "typing";
  let direct = false;
  let query = String(q || "").trim();
  for (let n = 0; n < 5; n++) {
    const m = query.match(/^([A-Za-z+]+|\d{1,3}s?)\s+(.+)$/is);
    if (!m) break;
    const token = m[1].toLowerCase();
    if (ORIENTATION_TOKENS[token]) { orientation = ORIENTATION_TOKENS[token]; direct = true; }
    else if (LANGUAGE_TOKENS[token]) { language = LANGUAGE_TOKENS[token]; direct = true; }
    else if (STYLE_TOKENS[token]) { style = STYLE_TOKENS[token]; direct = true; }
    else if (/^\d{1,3}s?$/.test(token)) {
      const secs = parseInt(token, 10);
      if (secs < 15 || secs > 120) break;
      duration = secs; direct = true;
    } else break;
    query = m[2].trim();
  }
  return { direct, duration, orientation, language, style, query };
}

function menuText(title, artist, footer) {
  const lines = [
    "💻 *IDE LYRICS*",
    `🎵 ${title}${artist ? ` — ${artist}` : ""}`,
    "Reply to this message with a number:",
    "",
  ];
  PRESETS.forEach((p, i) => lines.push(`${i + 1}. ${p.label}`));
  lines.push("", "1 = first design (recommended)");
  if (footer) lines.push(`> ${footer}`);
  return lines.join("\n");
}

function encodePayload(payload) {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}
function decodePayload(text) {
  return JSON.parse(Buffer.from(String(text || "").trim(), "base64url").toString("utf8"));
}

module.exports = { PRESETS, parseIdeLyricsArgs, menuText, encodePayload, decodePayload };
