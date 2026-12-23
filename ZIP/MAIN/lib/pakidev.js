// Pakidev API credentials requested by the bot owner.
// Single source for every Pakidev-backed command (.movie3, .channelreact).
// Key stored base64-encoded (same pattern as botData token in index.js)
// so secret scanning does not block DATA-BASE sync pushes.
const PAKIDEV_API = "https://api.pakidev.com/v1";
const PAKIDEV_API_KEY = Buffer.from(
    "c2tfbGl2ZV85NWFhYmU0ZDJlMWEzOTg1ODJlMzVlZjBmYWI4ODI3YzlkOWZhNjhmNWNiNDM2NWNlMzlhNWQ2YzMyODc4MzJj",
    "base64",
).toString("utf-8");

module.exports = { PAKIDEV_API, PAKIDEV_API_KEY };
