const axios = require("axios");

const API_URL_SOURCE =
    "https://raw.githubusercontent.com/kkeizzahB/RAW/refs/heads/main/Apiurl/keithapi.json";
const REFRESH_INTERVAL_MS = 5 * 60 * 1000;

let apiBaseUrl = "";
let lastRefreshAt = 0;
let refreshPromise = null;

async function getKeithApiBase() {
    const now = Date.now();
    if (apiBaseUrl && now - lastRefreshAt < REFRESH_INTERVAL_MS) {
        return apiBaseUrl;
    }
    if (refreshPromise) return refreshPromise;

    refreshPromise = axios
        .get(API_URL_SOURCE, { timeout: 8000 })
        .then(({ data }) => {
            const config = typeof data === "string" ? JSON.parse(data) : data;
            const candidate =
                typeof config?.url === "string"
                    ? config.url.trim().replace(/\/+$/, "")
                    : "";

            if (!candidate.startsWith("https://")) {
                throw new Error("The configured Keith API URL is missing or is not HTTPS.");
            }

            apiBaseUrl = candidate;
            lastRefreshAt = Date.now();
            return apiBaseUrl;
        })
        .catch((error) => {
            // Retain the last valid URL if the raw configuration is temporarily unavailable.
            if (apiBaseUrl) {
                lastRefreshAt = Date.now();
                return apiBaseUrl;
            }
            throw new Error(`Unable to load the Keith API base URL: ${error.message}`);
        })
        .finally(() => {
            refreshPromise = null;
        });

    return refreshPromise;
}

module.exports = { getKeithApiBase };
