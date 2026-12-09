"use strict";
(() => {
    // SoundCloud True Shuffle background service worker
    // Orchestrates auth token discovery, client_id capture, deep fetch, and queue playback.
    const DEFAULT_APP_VERSION = "172000";
    const LOG_PREFIX = "[SC True Shuffle][bg]";
    const STATE_STORAGE_KEY = "sc_shuffle_state_v2";
    const POSITION_STORAGE_KEY = "sc_shuffle_position_v1";
    const SETTINGS_STORAGE_KEY = "sc_shuffle_settings_v1";
    const CLIENT_ID_CAPTURED_AT_KEY = "client_id_captured_at";
    const APP_VERSION_STORAGE_KEY = "sc_app_version";
    const DEBUG_STORAGE_KEY = "sc_shuffle_debug";
    const UPDATE_STORAGE_KEY = "sc_shuffle_update_v1";
    const REPO_URL = "https://github.com/ledgerkeeper/soundcloud-true-shuffle";
    const RELEASES_API_URL = "https://api.github.com/repos/ledgerkeeper/soundcloud-true-shuffle/releases/latest";
    const UPDATE_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;
    const PLAYABLE_URL_RESOLVE_CONCURRENCY = 4;
    const TRACK_HYDRATE_BATCH_SIZE = 50;
    const MAX_POPUP_QUEUE_ITEMS = 50;
    const MAX_PLAYABLE_URL_CACHE_SIZE = 5000;
    const MAX_PAGINATION_PAGES = 500;
    const MAX_CONSECUTIVE_PLAYBACK_FAILURES = 3;
    const FETCH_TIMEOUT_MS = 20_000;
    const MAX_FETCH_RETRIES = 3;
    const CLIENT_ID_TTL_MS = 30 * 60 * 1000;
    const CLIENT_ID_PERSIST_INTERVAL_MS = 5 * 60 * 1000;
    const CLIENT_ID_WAIT_MS = 7000;
    const CLIENT_ID_SCRAPE_DELAY_MS = 800;
    const FALLBACK_CLIENT_ID = "";
    let debugLoggingEnabled = false;
    let playbackQueue = [];
    let currentIndex = 0;
    let currentSourceLabel = null;
    let autoReshuffleEnabled = false;
    let currentProgress = null;
    let lastProgressBroadcastAt = 0;
    let cachedClientId = null;
    let clientIdCheckedAt = 0;
    let clientIdPersistedAt = 0;
    let cachedAppVersion = DEFAULT_APP_VERSION;
    let activeTabId = null;
    let lastAdvanceAt = 0;
    let stateHydrated = false;
    let stateHydrating = null;
    let queueGeneration = 0;
    let queueAbortController = null;
    let playbackStepAbortController = null;
    let playbackWriteChain = Promise.resolve();
    let clientIdScrapeInFlight = null;
    const pendingClientIdResolvers = [];
    const playableUrlCache = new Map();
    const errorMessage = (error) => (error instanceof Error ? error.message : String(error));
    const toApiError = (error) => (error instanceof Error ? error : null);
    const isAbortError = (error) => !!error && typeof error === "object" && error.name === "AbortError";
    const createAuthHeaders = (token) => (token ? { Authorization: `OAuth ${token}` } : {});
    const isQueueEntry = (entry) => entry !== null;
    const log = (...args) => { if (debugLoggingEnabled)
        console.log(LOG_PREFIX, ...args); };
    function describeApiError(error) {
        const apiError = toApiError(error);
        if (!apiError)
            return errorMessage(error);
        return apiError.endpoint ? `${apiError.message} (${apiError.endpoint})` : apiError.message;
    }
    function cachePlayableUrl(key, value) {
        if (!key || !value || key === value)
            return;
        if (playableUrlCache.has(key))
            playableUrlCache.delete(key);
        else if (playableUrlCache.size >= MAX_PLAYABLE_URL_CACHE_SIZE) {
            const oldestKey = playableUrlCache.keys().next().value;
            if (oldestKey !== undefined)
                playableUrlCache.delete(oldestKey);
        }
        playableUrlCache.set(key, value);
    }
    // ---- CHROME API WRAPPERS ----
    function storageGet(keys) {
        return new Promise((resolve) => {
            try {
                chrome.storage.local.get(keys, (items) => {
                    const err = chrome.runtime.lastError;
                    if (err) {
                        console.warn(LOG_PREFIX, "storage.get failed:", err.message || err);
                        resolve({});
                        return;
                    }
                    resolve((items || {}));
                });
            }
            catch (e) {
                console.warn(LOG_PREFIX, "storage.get threw:", errorMessage(e));
                resolve({});
            }
        });
    }
    function storageSet(items) {
        return new Promise((resolve) => {
            try {
                chrome.storage.local.set(items, () => {
                    const err = chrome.runtime.lastError;
                    if (err) {
                        console.warn(LOG_PREFIX, "storage.set failed:", err.message || err);
                        resolve(false);
                        return;
                    }
                    resolve(true);
                });
            }
            catch (e) {
                console.warn(LOG_PREFIX, "storage.set threw:", errorMessage(e));
                resolve(false);
            }
        });
    }
    function cookiesGet(details) {
        return new Promise((resolve) => {
            try {
                chrome.cookies.get(details, (cookie) => {
                    const err = chrome.runtime.lastError;
                    if (err) {
                        console.warn(LOG_PREFIX, "cookies.get failed:", err.message || err);
                        resolve(null);
                        return;
                    }
                    resolve(cookie || null);
                });
            }
            catch (e) {
                console.warn(LOG_PREFIX, "cookies.get threw:", errorMessage(e));
                resolve(null);
            }
        });
    }
    function tabsSendMessage(tabId, message) {
        return new Promise((resolve) => {
            try {
                chrome.tabs.sendMessage(tabId, message, (resp) => {
                    const err = chrome.runtime.lastError;
                    if (err) {
                        resolve({ ok: false, error: err.message || String(err) });
                        return;
                    }
                    resolve((resp || { ok: true }));
                });
            }
            catch (e) {
                resolve({ ok: false, error: errorMessage(e) });
            }
        });
    }
    function isTabCommunicationError(errorText) {
        if (typeof errorText !== "string" || !errorText)
            return false;
        const lower = errorText.toLowerCase();
        return (lower.includes("receiving end does not exist") ||
            lower.includes("could not establish connection") ||
            lower.includes("content script unavailable") ||
            lower.includes("no tab with id") ||
            lower.includes("message port closed") ||
            lower.includes("extension context invalidated"));
    }
    // ---- GENERATION, ABORT & STATE PERSISTENCE ----
    function beginQueueGeneration() {
        queueGeneration += 1;
        queueAbortController?.abort();
        queueAbortController = new AbortController();
        cancelPlaybackStep();
        return queueGeneration;
    }
    const isCurrentQueueGeneration = (generation) => generation === queueGeneration;
    function getQueueGenerationSignal(generation) {
        if (!isCurrentQueueGeneration(generation) || !queueAbortController) {
            throw new DOMException("Shuffle request was superseded", "AbortError");
        }
        return queueAbortController.signal;
    }
    function beginPlaybackStep(parentSignal) {
        playbackStepAbortController?.abort();
        const controller = new AbortController();
        playbackStepAbortController = controller;
        if (parentSignal) {
            if (parentSignal.aborted)
                controller.abort(parentSignal.reason);
            else
                parentSignal.addEventListener("abort", () => controller.abort(parentSignal.reason), { once: true });
        }
        return controller.signal;
    }
    function cancelPlaybackStep() {
        playbackStepAbortController?.abort();
        playbackStepAbortController = null;
    }
    function throwIfAborted(signal) {
        if (!signal?.aborted)
            return;
        if (signal.reason instanceof Error)
            throw signal.reason;
        throw new DOMException("Shuffle request was superseded", "AbortError");
    }
    function fallbackUnlessAborted(_error, signal, fallback) {
        throwIfAborted(signal);
        return fallback;
    }
    function sleepWithSignal(ms, signal) {
        if (ms <= 0) {
            throwIfAborted(signal);
            return Promise.resolve();
        }
        return new Promise((resolve, reject) => {
            const abortErr = () => (signal?.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
            if (signal?.aborted) {
                reject(abortErr());
                return;
            }
            const onAbort = () => { clearTimeout(timer); reject(abortErr()); };
            const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
            signal?.addEventListener("abort", onAbort, { once: true });
        });
    }
    function updateProgress(generation, targetTabId, progress) {
        if (!isCurrentQueueGeneration(generation))
            return;
        if (!progress) {
            currentProgress = null;
            lastProgressBroadcastAt = 0;
            return;
        }
        const now = Date.now();
        const nextProgress = { ...progress, updatedAt: now };
        currentProgress = nextProgress;
        if (targetTabId !== null && now - lastProgressBroadcastAt >= 450) {
            lastProgressBroadcastAt = now;
            void tabsSendMessage(targetTabId, { action: "SC_SHUFFLE_PROGRESS", progress: nextProgress });
        }
    }
    function runSerializedPlaybackWrite(operation) {
        const result = playbackWriteChain.then(operation, operation);
        playbackWriteChain = result.then(() => undefined, () => undefined);
        return result;
    }
    async function writePlaybackSnapshot(entries, index, tabId, includeQueue, sourceLabel = currentSourceLabel) {
        const savedAt = Date.now();
        const position = { currentIndex: index, activeTabId: tabId, savedAt };
        const items = includeQueue
            ? { [STATE_STORAGE_KEY]: { queueEntries: entries, currentIndex: index, activeTabId: tabId, sourceLabel, savedAt }, [POSITION_STORAGE_KEY]: position }
            : { [POSITION_STORAGE_KEY]: position };
        const stored = await storageSet(items);
        if (!stored)
            throw new Error("Unable to persist playback state");
    }
    function resolveTargetTabId(...candidates) {
        for (const candidate of candidates) {
            if (typeof candidate === "number" && Number.isFinite(candidate))
                return candidate;
        }
        return null;
    }
    function isFromActiveTab(senderTabId) {
        if (typeof activeTabId !== "number" || !Number.isFinite(activeTabId))
            return true;
        if (typeof senderTabId !== "number" || !Number.isFinite(senderTabId))
            return true;
        return senderTabId === activeTabId;
    }
    function sanitizeQueueEntry(entry, fallbackIndex = null) {
        if (!entry || typeof entry !== "object")
            return null;
        const c = entry;
        const url = typeof c.url === "string" && c.url.startsWith("http") ? c.url : null;
        if (!url)
            return null;
        return {
            index: typeof c.index === "number" && Number.isFinite(c.index) ? c.index : fallbackIndex,
            url,
            title: typeof c.title === "string" && c.title.trim() ? c.title.trim() : "Untitled track",
            artist: typeof c.artist === "string" ? c.artist.trim() : "",
            artworkUrl: typeof c.artworkUrl === "string" && c.artworkUrl.startsWith("http") ? c.artworkUrl : null,
        };
    }
    function deriveQueueEntryFromUrl(url, index = null) {
        if (typeof url !== "string" || !url.startsWith("http"))
            return null;
        let title = url;
        try {
            const parts = new URL(url).pathname.split("/").filter(Boolean);
            title = decodeURIComponent(parts[parts.length - 1] || url).replace(/[-_]+/g, " ");
        }
        catch { }
        return { index, url, title, artist: "", artworkUrl: null };
    }
    function queueEntryFromTrack(track, index = null) {
        const url = normalizeTrackUrl(track);
        if (!url)
            return null;
        return sanitizeQueueEntry({
            index,
            url,
            title: track?.title || "Untitled track",
            artist: track?.user?.username || track?.publisher_metadata?.artist || "",
            artworkUrl: track?.artwork_url || track?.user?.avatar_url || null,
        }, index);
    }
    function normalizePlaybackQueueEntries(entries) {
        return entries.map((entry, index) => sanitizeQueueEntry({ ...entry, index }, index)).filter(isQueueEntry);
    }
    async function hydratePlaybackState(force = false) {
        if (!force && stateHydrated)
            return;
        if (stateHydrating)
            return stateHydrating;
        stateHydrating = (async () => {
            const stored = await storageGet([STATE_STORAGE_KEY, POSITION_STORAGE_KEY, SETTINGS_STORAGE_KEY, DEBUG_STORAGE_KEY]);
            if (typeof stored?.[DEBUG_STORAGE_KEY] === "boolean")
                debugLoggingEnabled = stored[DEBUG_STORAGE_KEY];
            if (typeof stored?.[SETTINGS_STORAGE_KEY]?.autoReshuffle === "boolean") {
                autoReshuffleEnabled = stored[SETTINGS_STORAGE_KEY].autoReshuffle;
            }
            const state = stored?.[STATE_STORAGE_KEY];
            const position = stored?.[POSITION_STORAGE_KEY];
            if (state && (Array.isArray(state.queueEntries) || Array.isArray(state.queueUrls))) {
                const storedEntries = Array.isArray(state.queueEntries) ? state.queueEntries : [];
                const storedUrls = Array.isArray(state.queueUrls) ? state.queueUrls : [];
                const hasPreferredEntries = storedEntries.length > 0 || storedUrls.length === 0;
                const hydratedEntries = hasPreferredEntries
                    ? storedEntries.map((entry, idx) => sanitizeQueueEntry(entry, idx)).filter(isQueueEntry)
                    : storedUrls.map((url, idx) => deriveQueueEntryFromUrl(url, idx)).filter(isQueueEntry);
                const storedIndex = typeof position?.currentIndex === "number" && Number.isFinite(position.currentIndex)
                    ? position.currentIndex
                    : typeof state.currentIndex === "number" && Number.isFinite(state.currentIndex)
                        ? state.currentIndex
                        : 0;
                playbackQueue = normalizePlaybackQueueEntries(hydratedEntries);
                currentIndex = Math.max(0, Math.min(storedIndex, playbackQueue.length));
                currentSourceLabel = typeof state.sourceLabel === "string" && state.sourceLabel.trim() ? state.sourceLabel.trim() : null;
                if (position && Object.prototype.hasOwnProperty.call(position, "activeTabId")) {
                    activeTabId = typeof position.activeTabId === "number" && Number.isFinite(position.activeTabId) ? position.activeTabId : null;
                }
                else if (typeof state.activeTabId === "number" && Number.isFinite(state.activeTabId)) {
                    activeTabId = state.activeTabId;
                }
                log("Hydrated state", { count: playbackQueue.length, index: currentIndex, tabId: activeTabId });
                if (!hasPreferredEntries && storedUrls.length > 0) {
                    try {
                        const snapshot = playbackQueue.map((e) => ({ ...e }));
                        await runSerializedPlaybackWrite(() => writePlaybackSnapshot(snapshot, currentIndex, activeTabId, true, currentSourceLabel));
                    }
                    catch (error) {
                        console.warn(LOG_PREFIX, "Legacy queue migration could not be persisted:", errorMessage(error));
                    }
                }
            }
            stateHydrated = true;
        })().finally(() => {
            stateHydrating = null;
        });
        return stateHydrating;
    }
    async function commitPlaybackQueue(entries, startingIndex, tabId, generation, sourceLabel = currentSourceLabel) {
        const nextQueue = normalizePlaybackQueueEntries(entries);
        const nextIndex = Math.max(0, Math.min(startingIndex, nextQueue.length));
        await runSerializedPlaybackWrite(async () => {
            if (!isCurrentQueueGeneration(generation))
                throw new DOMException("Shuffle request was superseded", "AbortError");
            await writePlaybackSnapshot(nextQueue, nextIndex, tabId, true, sourceLabel);
            if (!isCurrentQueueGeneration(generation)) {
                await writePlaybackSnapshot(playbackQueue, currentIndex, activeTabId, true, currentSourceLabel);
                throw new DOMException("Shuffle request was superseded", "AbortError");
            }
            playbackQueue = nextQueue;
            currentIndex = nextIndex;
            activeTabId = tabId;
            currentSourceLabel = sourceLabel;
        });
    }
    async function commitPlaybackPosition(nextIndex, signal, nextTabId) {
        const expectedQueue = playbackQueue;
        const previousIndex = currentIndex;
        const previousTabId = activeTabId;
        const resolvedTabId = nextTabId !== undefined ? nextTabId : previousTabId;
        const boundedIndex = Math.max(0, Math.min(nextIndex, expectedQueue.length));
        await runSerializedPlaybackWrite(async () => {
            throwIfAborted(signal);
            if (playbackQueue !== expectedQueue)
                throw new DOMException("Playback queue changed", "AbortError");
            await writePlaybackSnapshot(expectedQueue, boundedIndex, resolvedTabId, false);
            if (signal?.aborted || playbackQueue !== expectedQueue) {
                await writePlaybackSnapshot(expectedQueue, previousIndex, previousTabId, false);
                throwIfAborted(signal);
                throw new DOMException("Playback queue changed", "AbortError");
            }
            currentIndex = boundedIndex;
            activeTabId = resolvedTabId;
        });
    }
    async function commitPlayableQueueUrl(index, url, signal) {
        const expectedQueue = playbackQueue;
        const nextQueue = expectedQueue.map((entry, idx) => (idx === index ? { ...entry, url } : { ...entry }));
        await runSerializedPlaybackWrite(async () => {
            throwIfAborted(signal);
            if (playbackQueue !== expectedQueue)
                throw new DOMException("Playback queue changed", "AbortError");
            await writePlaybackSnapshot(nextQueue, currentIndex, activeTabId, true);
            if (signal?.aborted || playbackQueue !== expectedQueue) {
                await writePlaybackSnapshot(expectedQueue, currentIndex, activeTabId, true);
                throwIfAborted(signal);
                throw new DOMException("Playback queue changed", "AbortError");
            }
            playbackQueue = nextQueue;
        });
    }
    function getQueueEntriesForPopup(maxItems = MAX_POPUP_QUEUE_ITEMS, query = "") {
        const remaining = playbackQueue.slice(Math.max(currentIndex + 1, 0));
        const needle = query.trim().toLowerCase();
        const filtered = needle
            ? remaining.filter((e) => e.title.toLowerCase().includes(needle) ||
                e.artist.toLowerCase().includes(needle) ||
                e.url.toLowerCase().includes(needle))
            : remaining;
        return {
            matchedCount: filtered.length,
            entries: filtered.slice(0, maxItems).map((e) => ({
                index: e.index,
                url: e.url,
                title: e.title,
                artist: e.artist,
                artworkUrl: e.artworkUrl,
            })),
        };
    }
    // ---- AUTH & CLIENT_ID ----
    async function getAuthToken(signal) {
        throwIfAborted(signal);
        const cookie = await cookiesGet({ url: "https://soundcloud.com", name: "oauth_token" });
        throwIfAborted(signal);
        return cookie ? cookie.value : null;
    }
    async function discoverClientIdFromBundles(signal) {
        throwIfAborted(signal);
        if (clientIdScrapeInFlight)
            return clientIdScrapeInFlight;
        const task = (async () => {
            try {
                const htmlRes = await fetchWithTimeout("https://soundcloud.com/", { signal }, 8000);
                if (!htmlRes.ok)
                    return null;
                const html = await htmlRes.text();
                throwIfAborted(signal);
                const scriptUrls = Array.from(html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"'\s]+\.js/g), (m) => m[0]);
                for (const scriptUrl of scriptUrls.slice(-6).reverse()) {
                    throwIfAborted(signal);
                    try {
                        const jsRes = await fetchWithTimeout(scriptUrl, { signal }, 8000);
                        if (!jsRes.ok)
                            continue;
                        const match = (await jsRes.text()).match(/client_id\s*[:=]\s*["']([a-zA-Z0-9]{20,40})["']/);
                        if (match?.[1]) {
                            rememberClientId(match[1]);
                            log("Discovered client_id from SoundCloud asset bundle");
                            return match[1];
                        }
                    }
                    catch {
                        throwIfAborted(signal);
                    }
                }
                return null;
            }
            catch (err) {
                if (isAbortError(err))
                    throw err;
                return null;
            }
        })().finally(() => {
            if (clientIdScrapeInFlight === task)
                clientIdScrapeInFlight = null;
        });
        clientIdScrapeInFlight = task;
        return task;
    }
    function invalidateClientId(badClientId) {
        if (!badClientId || cachedClientId === badClientId) {
            cachedClientId = null;
            clientIdCheckedAt = 0;
        }
    }
    async function getClientId(forceRefresh = false, signal) {
        throwIfAborted(signal);
        const now = Date.now();
        if (!forceRefresh && cachedClientId && now - clientIdCheckedAt < CLIENT_ID_TTL_MS) {
            return cachedClientId;
        }
        if (!forceRefresh && !cachedClientId) {
            const stored = await storageGet([
                "client_id",
                CLIENT_ID_CAPTURED_AT_KEY,
            ]);
            throwIfAborted(signal);
            if (stored?.client_id) {
                const capturedAt = typeof stored[CLIENT_ID_CAPTURED_AT_KEY] === "number" && Number.isFinite(stored[CLIENT_ID_CAPTURED_AT_KEY])
                    ? stored[CLIENT_ID_CAPTURED_AT_KEY]
                    : now;
                cachedClientId = stored.client_id;
                clientIdCheckedAt = capturedAt;
                clientIdPersistedAt = capturedAt;
                if (now - capturedAt < CLIENT_ID_TTL_MS)
                    return cachedClientId;
            }
        }
        return new Promise((resolve, reject) => {
            let settled = false;
            let timerId = null;
            let scrapeTimerId = null;
            const cleanup = () => {
                if (timerId !== null)
                    clearTimeout(timerId);
                if (scrapeTimerId !== null)
                    clearTimeout(scrapeTimerId);
                signal?.removeEventListener("abort", onAbort);
                const index = pendingClientIdResolvers.indexOf(pending);
                if (index >= 0)
                    pendingClientIdResolvers.splice(index, 1);
            };
            const finishResolve = (id) => { if (!settled) {
                settled = true;
                cleanup();
                resolve(id);
            } };
            const finishReject = (error) => { if (!settled) {
                settled = true;
                cleanup();
                reject(error);
            } };
            const onAbort = () => finishReject(signal?.reason instanceof Error ? signal.reason : new DOMException("Shuffle request was superseded", "AbortError"));
            const pending = { resolve: finishResolve, reject: finishReject };
            pendingClientIdResolvers.push(pending);
            signal?.addEventListener("abort", onAbort, { once: true });
            scrapeTimerId = setTimeout(() => {
                if (!settled && !signal?.aborted)
                    void discoverClientIdFromBundles(signal).catch(() => null);
            }, forceRefresh ? 50 : CLIENT_ID_SCRAPE_DELAY_MS);
            timerId = setTimeout(() => {
                const cid = cachedClientId || FALLBACK_CLIENT_ID;
                if (cid) {
                    cachedClientId = cid;
                    clientIdCheckedAt = Date.now();
                    storageSet({ client_id: cid, [CLIENT_ID_CAPTURED_AT_KEY]: clientIdCheckedAt }).finally(() => finishResolve(cid));
                }
                else {
                    finishReject(new Error("Unable to resolve client_id (no network capture). Try playing a track first."));
                }
            }, CLIENT_ID_WAIT_MS);
            if (signal?.aborted)
                onAbort();
        });
    }
    function rememberClientId(id) {
        if (!id)
            return;
        const now = Date.now();
        const changed = id !== cachedClientId;
        cachedClientId = id;
        clientIdCheckedAt = now;
        if (changed || now - clientIdPersistedAt >= CLIENT_ID_PERSIST_INTERVAL_MS) {
            clientIdPersistedAt = now;
            void storageSet({ client_id: id, [CLIENT_ID_CAPTURED_AT_KEY]: now });
            log("Captured client_id");
        }
        for (const pending of [...pendingClientIdResolvers])
            pending.resolve(id);
    }
    function rememberAppVersion(version) {
        if (!version || version === cachedAppVersion)
            return;
        cachedAppVersion = version;
        void storageSet({ [APP_VERSION_STORAGE_KEY]: version });
        log("Captured app_version", version);
    }
    // ---- LIFECYCLE LISTENERS ----
    chrome.webRequest.onBeforeRequest.addListener((details) => {
        try {
            const url = new URL(details.url);
            const cid = url.searchParams.get("client_id");
            if (cid)
                rememberClientId(cid);
            const appVersion = url.searchParams.get("app_version");
            if (appVersion)
                rememberAppVersion(appVersion);
        }
        catch (e) {
            console.warn(LOG_PREFIX, "onBeforeRequest parse failed", errorMessage(e));
        }
    }, { urls: ["*://api-v2.soundcloud.com/*"] }, []);
    chrome.tabs?.onRemoved?.addListener?.((removedTabId) => {
        void (async () => {
            await hydratePlaybackState();
            if (activeTabId !== removedTabId)
                return;
            log("Controller tab closed; detaching activeTabId", { removedTabId });
            try {
                await commitPlaybackPosition(currentIndex, undefined, null);
            }
            catch (error) {
                console.warn(LOG_PREFIX, "Failed to persist detached tab state:", errorMessage(error));
            }
        })();
    });
    // Hydrate startup caches
    (async () => {
        const stored = await storageGet(["client_id", CLIENT_ID_CAPTURED_AT_KEY, APP_VERSION_STORAGE_KEY]);
        if (stored?.client_id) {
            cachedClientId = stored.client_id;
            clientIdCheckedAt =
                typeof stored[CLIENT_ID_CAPTURED_AT_KEY] === "number" && Number.isFinite(stored[CLIENT_ID_CAPTURED_AT_KEY])
                    ? stored[CLIENT_ID_CAPTURED_AT_KEY]
                    : Date.now();
            clientIdPersistedAt = clientIdCheckedAt;
        }
        if (typeof stored?.[APP_VERSION_STORAGE_KEY] === "string" && stored[APP_VERSION_STORAGE_KEY]) {
            cachedAppVersion = stored[APP_VERSION_STORAGE_KEY];
        }
    })();
    void hydratePlaybackState(true);
    // ---- GITHUB RELEASE UPDATE CHECK ----
    function parseVersionParts(version) {
        const cleaned = version.trim().replace(/^v/i, "");
        const [core, prerelease = ""] = cleaned.split("-", 2);
        const nums = core.split(".").map((part) => Number.parseInt(part, 10));
        return { nums: [nums[0] || 0, nums[1] || 0, nums[2] || 0], prerelease };
    }
    function compareVersions(a, b) {
        const pa = parseVersionParts(a);
        const pb = parseVersionParts(b);
        for (let i = 0; i < 3; i += 1) {
            if (pa.nums[i] !== pb.nums[i])
                return pa.nums[i] > pb.nums[i] ? 1 : -1;
        }
        if (!pa.prerelease && pb.prerelease)
            return 1;
        if (pa.prerelease && !pb.prerelease)
            return -1;
        return pa.prerelease.localeCompare(pb.prerelease);
    }
    function getCurrentExtensionVersion() {
        try {
            const version = chrome.runtime?.getManifest?.()?.version;
            if (typeof version === "string" && version.trim())
                return version.trim();
        }
        catch { }
        return "0.0.0";
    }
    function updateActionBadge(info) {
        try {
            const show = !!info?.hasUpdate && info.latestVersion !== info.dismissedVersion;
            chrome.action?.setBadgeText?.({ text: show ? "!" : "" });
            if (show)
                chrome.action?.setBadgeBackgroundColor?.({ color: "#ff5500" });
        }
        catch { }
    }
    async function checkForUpdates(force = false) {
        const currentVersion = getCurrentExtensionVersion();
        const stored = (await storageGet(UPDATE_STORAGE_KEY))?.[UPDATE_STORAGE_KEY] || null;
        const now = Date.now();
        if (!force && stored && stored.currentVersion === currentVersion && now - stored.checkedAt < UPDATE_CHECK_INTERVAL_MS) {
            updateActionBadge(stored);
            return stored;
        }
        const fallbackInfo = {
            currentVersion,
            latestVersion: stored?.latestVersion || null,
            releaseUrl: stored?.releaseUrl || `${REPO_URL}/releases/latest`,
            hasUpdate: stored?.latestVersion ? compareVersions(stored.latestVersion, currentVersion) > 0 : false,
            dismissedVersion: stored?.dismissedVersion || null,
            checkedAt: stored?.checkedAt || 0,
        };
        try {
            const res = await fetchWithTimeout(RELEASES_API_URL, { headers: { Accept: "application/vnd.github+json" } }, 8000);
            if (!res.ok)
                throw new Error(`GitHub API ${res.status}`);
            const data = (await res.json());
            const latestVersion = typeof data.tag_name === "string" ? data.tag_name.trim().replace(/^v/i, "") : null;
            const rawUrl = typeof data.html_url === "string" && data.html_url.startsWith(`${REPO_URL}/`)
                ? data.html_url
                : `${REPO_URL}/releases/latest`;
            const hasUpdate = !!latestVersion && compareVersions(latestVersion, currentVersion) > 0;
            const nextInfo = {
                currentVersion,
                latestVersion,
                releaseUrl: rawUrl,
                hasUpdate,
                dismissedVersion: stored?.dismissedVersion || null,
                checkedAt: now,
            };
            await storageSet({ [UPDATE_STORAGE_KEY]: nextInfo });
            updateActionBadge(nextInfo);
            return nextInfo;
        }
        catch (error) {
            log("Update check failed:", errorMessage(error));
            if (force)
                throw error;
            updateActionBadge(fallbackInfo);
            return fallbackInfo;
        }
    }
    async function dismissUpdateNotification(version) {
        const currentVersion = getCurrentExtensionVersion();
        const stored = (await storageGet(UPDATE_STORAGE_KEY))?.[UPDATE_STORAGE_KEY];
        const nextInfo = {
            currentVersion,
            latestVersion: stored?.latestVersion || version,
            releaseUrl: stored?.releaseUrl || `${REPO_URL}/releases/latest`,
            hasUpdate: stored?.hasUpdate ?? false,
            dismissedVersion: version,
            checkedAt: stored?.checkedAt || Date.now(),
        };
        await storageSet({ [UPDATE_STORAGE_KEY]: nextInfo });
        updateActionBadge(nextInfo);
        return nextInfo;
    }
    chrome.runtime?.onStartup?.addListener?.(() => { void checkForUpdates(false).catch(() => { }); });
    chrome.runtime?.onInstalled?.addListener?.(() => { void checkForUpdates(false).catch(() => { }); });
    // ---- RESILIENT NETWORK LAYER ----
    async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
        const parentSignal = options.signal;
        throwIfAborted(parentSignal);
        const controller = new AbortController();
        let timedOut = false;
        const onParentAbort = () => controller.abort(parentSignal?.reason);
        parentSignal?.addEventListener("abort", onParentAbort, { once: true });
        const timer = setTimeout(() => { timedOut = true; controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)); }, timeoutMs);
        try {
            return await fetch(url, { ...options, signal: controller.signal });
        }
        catch (error) {
            if (parentSignal?.aborted)
                throwIfAborted(parentSignal);
            if (timedOut) {
                const timeoutError = new Error(`Request timed out (${timeoutMs}ms)`);
                timeoutError.endpoint = url;
                throw timeoutError;
            }
            throw error;
        }
        finally {
            clearTimeout(timer);
            parentSignal?.removeEventListener("abort", onParentAbort);
        }
    }
    function parseRetryAfterMs(response) {
        try {
            const header = response.headers?.get?.("retry-after");
            if (!header)
                return null;
            const seconds = Number(header);
            if (Number.isFinite(seconds) && seconds >= 0)
                return Math.min(seconds * 1000, 5000);
            const dateMs = Date.parse(header);
            if (Number.isFinite(dateMs))
                return Math.max(0, Math.min(dateMs - Date.now(), 5000));
        }
        catch { }
        return null;
    }
    const isRetryableStatus = (status) => status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
    function isRetryableNetworkError(error) {
        if (isAbortError(error))
            return false;
        if (error instanceof TypeError)
            return true;
        const msg = errorMessage(error).toLowerCase();
        return msg.includes("timed out") || msg.includes("network") || msg.includes("failed to fetch");
    }
    async function fetchApiResponse(rawUrl, options = {}) {
        const { token, signal, allowClientIdRefresh = true } = options;
        let activeClientId = options.clientId || null;
        let refreshedClientId = false;
        const headers = { ...createAuthHeaders(token), ...(options.headers || {}) };
        for (let attempt = 0; attempt < MAX_FETCH_RETRIES; attempt += 1) {
            throwIfAborted(signal);
            const url = new URL(rawUrl);
            if (activeClientId)
                url.searchParams.set("client_id", activeClientId);
            if (cachedAppVersion && !url.searchParams.has("app_version")) {
                url.searchParams.set("app_version", cachedAppVersion);
            }
            let response;
            try {
                response = await fetchWithTimeout(url.toString(), { headers, signal });
            }
            catch (error) {
                throwIfAborted(signal);
                if (attempt < MAX_FETCH_RETRIES - 1 && isRetryableNetworkError(error)) {
                    await sleepWithSignal(Math.min(400 * 2 ** attempt, 3000), signal);
                    continue;
                }
                throw error;
            }
            if (response.ok)
                return { response, clientId: activeClientId };
            if (response.status === 401 && allowClientIdRefresh && activeClientId && !refreshedClientId) {
                refreshedClientId = true;
                const staleId = activeClientId;
                invalidateClientId(staleId);
                const freshClientId = await getClientId(true, signal).catch((err) => fallbackUnlessAborted(err, signal, null));
                if (freshClientId && freshClientId !== staleId) {
                    activeClientId = freshClientId;
                    attempt -= 1;
                    continue;
                }
            }
            if (isRetryableStatus(response.status) && attempt < MAX_FETCH_RETRIES - 1) {
                const retryAfter = parseRetryAfterMs(response);
                await sleepWithSignal(retryAfter !== null ? retryAfter : Math.min(500 * 2 ** attempt, 4000), signal);
                continue;
            }
            const err = new Error(`API error ${response.status}`);
            err.status = response.status;
            err.endpoint = url.toString();
            throw err;
        }
        const err = new Error("API request failed after retries");
        err.endpoint = rawUrl;
        throw err;
    }
    const fetchJson = async (url, token, signal, clientId) => (await (await fetchApiResponse(url, { token, clientId, signal })).response.json());
    function appendSecretToken(url, secretToken) {
        if (secretToken && !url.searchParams.has("secret_token"))
            url.searchParams.set("secret_token", secretToken);
    }
    function extractSecretTokenFromUrl(rawUrl) {
        if (!rawUrl)
            return null;
        try {
            const parsed = new URL(rawUrl);
            return parsed.searchParams.get("secret_token") || parsed.pathname.split("/").filter(Boolean).find((p) => p.startsWith("s-")) || null;
        }
        catch {
            return null;
        }
    }
    // ---- SOUNDCLOUD COLLECTION FETCHING ----
    async function fetchAllTracks(endpoint, token, clientId, signal, options = {}) {
        const accumulated = [];
        const seenNextHrefs = new Set();
        let nextEndpoint = endpoint;
        let activeClientId = clientId;
        for (let page = 0; nextEndpoint && page < MAX_PAGINATION_PAGES; page += 1) {
            throwIfAborted(signal);
            if (seenNextHrefs.has(nextEndpoint))
                break;
            seenNextHrefs.add(nextEndpoint);
            const url = new URL(nextEndpoint);
            if (!url.searchParams.has("client_id"))
                url.searchParams.set("client_id", activeClientId);
            if (!url.searchParams.has("limit"))
                url.searchParams.set("limit", "200");
            if (!url.searchParams.has("linked_partitioning"))
                url.searchParams.set("linked_partitioning", "1");
            appendSecretToken(url, options.secretToken);
            const { response, clientId: updatedClientId } = await fetchApiResponse(url.toString(), { token, clientId: activeClientId, signal });
            if (updatedClientId)
                activeClientId = updatedClientId;
            const data = (await response.json());
            const items = (data.collection || data.tracks || []).map((item) => (item?.track ? item.track : item));
            accumulated.push(...items);
            options.onPage?.(accumulated.length);
            nextEndpoint = typeof data.next_href === "string" && data.next_href ? data.next_href : null;
        }
        return accumulated;
    }
    async function tryFetchAll(endpoints, token, clientId, signal, options = {}) {
        let lastError = null;
        for (const endpoint of endpoints) {
            if (!endpoint)
                continue;
            try {
                const items = await fetchAllTracks(endpoint, token, clientId, signal, options);
                return { items, endpoint };
            }
            catch (e) {
                throwIfAborted(signal);
                lastError = e;
                const status = toApiError(e)?.status;
                if (status === 404 || status === 401 || status === 403)
                    continue;
            }
        }
        throw lastError || new Error("All endpoints failed");
    }
    function extractPlaylistId(input) {
        if (!input)
            return null;
        if (typeof input === "number" && Number.isFinite(input))
            return input;
        if (typeof input === "string") {
            const match = input.match(/\/playlists\/(\d+)/);
            return match?.[1] ? Number(match[1]) : null;
        }
        if (typeof input === "object") {
            const rec = input;
            if (typeof rec.id === "number" && Number.isFinite(rec.id))
                return rec.id;
            if (typeof rec.id === "string" && /^\d+$/.test(rec.id))
                return Number(rec.id);
            if (typeof rec.uri === "string")
                return extractPlaylistId(rec.uri);
        }
        return null;
    }
    async function fetchPlaylistDetails(playlistIdOrUri, token, clientId, signal, secretToken) {
        if (!playlistIdOrUri)
            return null;
        const maybeId = extractPlaylistId(playlistIdOrUri);
        const url = new URL(typeof playlistIdOrUri === "string" && playlistIdOrUri.startsWith("http")
            ? playlistIdOrUri
            : `https://api-v2.soundcloud.com/playlists/${maybeId || playlistIdOrUri}`);
        if (!url.searchParams.has("client_id"))
            url.searchParams.set("client_id", clientId);
        if (!url.searchParams.has("representation"))
            url.searchParams.set("representation", "full");
        appendSecretToken(url, secretToken);
        return fetchJson(url.toString(), token, signal, clientId);
    }
    async function fetchPlaylistTracksOffset(endpoint, token, clientId, expectedCount, signal, secretToken) {
        const seen = new Set();
        const results = [];
        const limit = 200;
        let offset = 0;
        for (let pageNum = 0; pageNum < MAX_PAGINATION_PAGES; pageNum += 1) {
            throwIfAborted(signal);
            const url = new URL(endpoint);
            if (!url.searchParams.has("client_id"))
                url.searchParams.set("client_id", clientId);
            url.searchParams.set("limit", String(limit));
            url.searchParams.set("offset", String(offset));
            url.searchParams.set("linked_partitioning", "1");
            appendSecretToken(url, secretToken);
            const data = await fetchJson(url.toString(), token, signal, clientId);
            const page = (data?.collection || data?.tracks || []).map((item) => (item?.track || item));
            if (!page.length)
                break;
            let added = 0;
            for (const item of page) {
                const key = item?.id ? `id:${item.id}` : item?.permalink_url ? `url:${item.permalink_url}` : item?.uri ? `uri:${item.uri}` : null;
                if (!key || seen.has(key))
                    continue;
                seen.add(key);
                results.push(item);
                added += 1;
            }
            if (added === 0 || page.length < limit || (expectedCount && results.length >= expectedCount))
                break;
            offset += page.length;
        }
        return results;
    }
    async function hydrateStubTracks(tracks, token, clientId, signal) {
        const stubIds = Array.from(new Set(tracks.filter((t) => t && typeof t.id === "number" && Number.isFinite(t.id) && (!t.permalink_url || !t.title)).map((t) => t.id)));
        if (!stubIds.length)
            return tracks;
        const batches = [];
        for (let i = 0; i < stubIds.length; i += TRACK_HYDRATE_BATCH_SIZE)
            batches.push(stubIds.slice(i, i + TRACK_HYDRATE_BATCH_SIZE));
        const hydratedById = new Map();
        await mapWithConcurrency(batches, PLAYABLE_URL_RESOLVE_CONCURRENCY, async (batch) => {
            try {
                const url = new URL("https://api-v2.soundcloud.com/tracks");
                url.searchParams.set("ids", batch.join(","));
                url.searchParams.set("client_id", clientId);
                const data = await fetchJson(url.toString(), token, signal, clientId);
                const list = Array.isArray(data) ? data : data?.collection || [];
                for (const item of list) {
                    const resolved = (item?.track || item);
                    if (typeof resolved?.id === "number" && Number.isFinite(resolved.id)) {
                        hydratedById.set(resolved.id, resolved);
                        if (typeof resolved.permalink_url === "string" && resolved.permalink_url.startsWith("http")) {
                            cachePlayableUrl(`https://api-v2.soundcloud.com/tracks/${resolved.id}`, resolved.permalink_url);
                        }
                    }
                }
            }
            catch (error) {
                throwIfAborted(signal);
                console.warn(LOG_PREFIX, "Batch track hydration failed:", errorMessage(error));
            }
        }, signal);
        if (!hydratedById.size)
            return tracks;
        return tracks.map((t) => (typeof t?.id === "number" && hydratedById.has(t.id) ? { ...t, ...hydratedById.get(t.id) } : t));
    }
    async function fetchPlaylistTracks(playlistData, token, clientId, triedDetails = false, signal, secretToken) {
        const effectiveSecret = secretToken || playlistData?.secret_token || null;
        const trackCount = typeof playlistData?.track_count === "number" && Number.isFinite(playlistData.track_count) ? playlistData.track_count : null;
        const embedded = Array.isArray(playlistData?.tracks)
            ? playlistData.tracks.map((item) => ("track" in item && item.track ? item.track : item))
            : null;
        if (embedded && embedded.length > 0 && (trackCount === null || embedded.length >= trackCount)) {
            const hydrated = await hydrateStubTracks(embedded, token, clientId, signal);
            if (hydrated.some((t) => !!normalizeTrackUrl(t))) {
                log("Playlist using embedded tracks", { count: hydrated.length, trackCount });
                return hydrated;
            }
        }
        const playlistUri = playlistData?.uri;
        const playlistId = playlistData?.id || (typeof playlistUri === "string" ? extractPlaylistId(playlistUri) || undefined : undefined);
        const candidates = [
            playlistData?.tracks_uri,
            playlistId ? `https://api-v2.soundcloud.com/playlists/${playlistId}/tracks` : null,
            playlistUri ? `${playlistUri.replace(/\/$/, "")}/tracks` : null,
        ];
        try {
            const { items, endpoint } = await tryFetchAll(candidates, token, clientId, signal, { secretToken: effectiveSecret });
            if (trackCount && items.length < trackCount) {
                const offsetItems = await fetchPlaylistTracksOffset(endpoint, token, clientId, trackCount, signal, effectiveSecret);
                if (offsetItems.length)
                    return hydrateStubTracks(offsetItems, token, clientId, signal);
            }
            return hydrateStubTracks(items, token, clientId, signal);
        }
        catch (e) {
            throwIfAborted(signal);
            if (!triedDetails && (playlistId || playlistUri)) {
                try {
                    const details = await fetchPlaylistDetails(playlistId || playlistUri, token, clientId, signal, effectiveSecret);
                    if (details)
                        return fetchPlaylistTracks(details, token, clientId, true, signal, effectiveSecret);
                }
                catch (detailErr) {
                    throwIfAborted(signal);
                    console.warn(LOG_PREFIX, "Playlist detail fetch failed:", errorMessage(detailErr));
                }
            }
            if (embedded && embedded.length > 0)
                return hydrateStubTracks(embedded, token, clientId, signal);
            throw e;
        }
    }
    async function resolveMe(token, signal) {
        if (!token)
            throw new Error("Login required for /you (no oauth_token cookie)");
        const { response } = await fetchApiResponse("https://api-v2.soundcloud.com/me", {
            token,
            headers: { "Content-Type": "application/json" },
            signal,
            allowClientIdRefresh: false,
        });
        return (await response.json());
    }
    async function resolveResource(url, clientId, token, signal) {
        const resolveUrl = new URL("https://api-v2.soundcloud.com/resolve");
        resolveUrl.searchParams.set("url", url);
        resolveUrl.searchParams.set("client_id", clientId);
        return (await (await fetchApiResponse(resolveUrl.toString(), { token, clientId, signal })).response.json());
    }
    function isYouUrl(rawUrl) {
        try {
            const pathname = new URL(rawUrl).pathname.toLowerCase();
            return pathname === "/you" || pathname.startsWith("/you/");
        }
        catch {
            const clean = String(rawUrl).split(/[?#]/)[0].toLowerCase();
            return clean.includes("/you/") || clean.endsWith("/you");
        }
    }
    async function resolveUserIdFromUrl(inputUrl, clientId, token, signal) {
        if (!inputUrl)
            throw new Error("Missing url");
        if (isYouUrl(inputUrl)) {
            const me = await resolveMe(token, signal);
            if (!me?.id)
                throw new Error("Unable to resolve /me");
            return me.id;
        }
        let profileUrl = String(inputUrl).split(/[?#]/)[0];
        try {
            const parsed = new URL(inputUrl);
            profileUrl = `${parsed.origin}${parsed.pathname.replace(/\/(likes|reposts|tracks|recommended|sets|albums|popular-tracks)\/?$/i, "")}`;
        }
        catch {
            profileUrl = profileUrl.replace(/\/(likes|reposts|tracks|recommended|sets|albums|popular-tracks)\/?$/i, "");
        }
        const resolved = await resolveResource(profileUrl, clientId, token, signal);
        const userId = resolved?.id || resolved?.user_id || resolved?.creator?.id;
        if (!userId)
            throw new Error("Unable to resolve user id from url");
        return userId;
    }
    // ---- TRACK NORMALIZATION & SHUFFLING ----
    function randomInt(maxExclusive) {
        if (maxExclusive <= 1)
            return 0;
        if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
            const limit = 0xffffffff - ((0xffffffff + 1) % maxExclusive);
            const buf = new Uint32Array(1);
            let value = 0;
            do {
                crypto.getRandomValues(buf);
                value = buf[0];
            } while (value > limit);
            return value % maxExclusive;
        }
        return Math.floor(Math.random() * maxExclusive);
    }
    function shuffleArray(array) {
        const copy = array.slice();
        for (let i = copy.length - 1; i > 0; i--) {
            const j = randomInt(i + 1);
            [copy[i], copy[j]] = [copy[j], copy[i]];
        }
        return copy;
    }
    function filterPlayableTracks(tracks) {
        const valid = tracks.filter((t) => !!t && Boolean(t.id || t.permalink_url || t.permalink || t.uri));
        const unblocked = valid.filter((t) => !(t.policy && String(t.policy).toUpperCase() === "BLOCK") &&
            t.streamable !== false &&
            !(t.state && String(t.state).toLowerCase() === "failed"));
        return unblocked.length > 0 ? unblocked : valid;
    }
    function dedupeTracks(tracks) {
        const seen = new Set();
        const unique = [];
        for (const track of tracks || []) {
            const key = track?.id ? `id:${track.id}` : track?.permalink_url ? `url:${track.permalink_url}` : track?.uri ? `uri:${track.uri}` : null;
            if (!key || seen.has(key))
                continue;
            seen.add(key);
            unique.push(track);
        }
        return unique;
    }
    function normalizeTrackUrl(track) {
        if (typeof track?.permalink_url === "string" && track.permalink_url.startsWith("http"))
            return track.permalink_url;
        if (typeof track?.permalink === "string" && track.permalink) {
            if (track.permalink.startsWith("http"))
                return track.permalink;
            if (track.permalink.includes("/"))
                return `https://soundcloud.com/${track.permalink.replace(/^\//, "")}`;
            if (track?.user?.permalink)
                return `https://soundcloud.com/${track.user.permalink}/${track.permalink}`;
        }
        if (typeof track?.uri === "string" && track.uri.startsWith("http"))
            return track.uri;
        if (typeof track?.id === "number" && Number.isFinite(track.id))
            return `https://api-v2.soundcloud.com/tracks/${track.id}`;
        const urn = track?.urn || track?.uri;
        if (typeof urn === "string") {
            const match = urn.match(/soundcloud:tracks:(\d+)/);
            if (match?.[1])
                return `https://api-v2.soundcloud.com/tracks/${match[1]}`;
        }
        return null;
    }
    async function mapWithConcurrency(items, limit, fn, signal) {
        const results = new Array(items.length);
        let nextIndex = 0;
        async function worker() {
            while (true) {
                throwIfAborted(signal);
                const index = nextIndex++;
                if (index >= items.length)
                    return;
                results[index] = await fn(items[index], index);
            }
        }
        await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => worker()));
        return results;
    }
    function extractPlaylistApiUrl(item) {
        const candidate = item?.playlist || item?.set || item;
        const uri = candidate?.uri;
        if (typeof uri === "string" && uri.includes("api-v2.soundcloud.com/")) {
            if (uri.includes("/playlists/"))
                return uri;
            if (uri.includes("/sets/"))
                return uri.replace("/sets/", "/playlists/");
        }
        return candidate?.id ? `https://api-v2.soundcloud.com/playlists/${candidate.id}` : null;
    }
    async function toPlayableSoundCloudUrl(url, signal) {
        if (!url)
            return null;
        if (playableUrlCache.has(url))
            return playableUrlCache.get(url) || null;
        let parsed;
        try {
            parsed = new URL(url);
        }
        catch {
            return null;
        }
        const hostname = (parsed.hostname || "").toLowerCase();
        if (hostname === "api-v2.soundcloud.com" && parsed.pathname.startsWith("/tracks/")) {
            try {
                const trackId = parsed.pathname.split("/").filter(Boolean)[1];
                if (!trackId || !/^\d+$/.test(trackId))
                    return null;
                const clientId = await getClientId(false, signal).catch((e) => fallbackUnlessAborted(e, signal, null));
                const token = await getAuthToken(signal).catch((e) => fallbackUnlessAborted(e, signal, null));
                const apiUrl = new URL(`https://api-v2.soundcloud.com/tracks/${trackId}`);
                if (clientId)
                    apiUrl.searchParams.set("client_id", clientId);
                const { response } = await fetchApiResponse(apiUrl.toString(), { token, clientId, signal });
                const permalinkUrl = (await response.json())?.permalink_url;
                if (typeof permalinkUrl === "string" && permalinkUrl.startsWith("http")) {
                    cachePlayableUrl(url, permalinkUrl);
                    return permalinkUrl;
                }
                return null;
            }
            catch (e) {
                throwIfAborted(signal);
                console.warn(LOG_PREFIX, "Failed to resolve API track URL", errorMessage(e));
                return null;
            }
        }
        if (hostname === "soundcloud.com" || (hostname.endsWith(".soundcloud.com") && hostname !== "api-v2.soundcloud.com")) {
            return url;
        }
        return null;
    }
    async function preResolvePlayableQueueEntries(entries, signal) {
        const uniqueUrls = Array.from(new Set(entries.map((entry) => entry?.url).filter(Boolean)));
        if (!uniqueUrls.length)
            return [];
        const apiUrls = uniqueUrls.filter((u) => u.startsWith("https://api-v2.soundcloud.com/tracks/"));
        const resolvedMap = new Map();
        if (apiUrls.length) {
            const resolvedApi = await mapWithConcurrency(apiUrls, PLAYABLE_URL_RESOLVE_CONCURRENCY, async (url) => (await toPlayableSoundCloudUrl(url, signal)) || url, signal);
            apiUrls.forEach((url, index) => resolvedMap.set(url, resolvedApi[index] || url));
        }
        const seenResolved = new Set();
        const resolvedEntries = [];
        for (const entry of entries) {
            const safeEntry = sanitizeQueueEntry(entry);
            if (!safeEntry)
                continue;
            const resolvedUrl = resolvedMap.get(safeEntry.url) || safeEntry.url;
            if (!resolvedUrl || seenResolved.has(resolvedUrl))
                continue;
            seenResolved.add(resolvedUrl);
            resolvedEntries.push({ ...safeEntry, url: resolvedUrl });
        }
        return resolvedEntries;
    }
    // ---- PLAYBACK CONTROL ----
    async function tryPlayViaContentNavigation(tabId, entry, signal) {
        throwIfAborted(signal);
        const resp = await tabsSendMessage(tabId, { action: "NAVIGATE_AND_PLAY", url: entry.url, title: entry.title });
        throwIfAborted(signal);
        if (resp?.ok === true)
            return { ok: true, tabUnavailable: false };
        const errText = resp?.error || (typeof resp === "string" ? resp : undefined);
        log("Native DOM navigation was not confirmed; keeping the current document loaded", { tabId, url: entry.url, error: errText || resp || null });
        return { ok: false, tabUnavailable: isTabCommunicationError(errText) };
    }
    async function playNextInQueue(tabId, signal, consecutiveFailures = 0) {
        throwIfAborted(signal);
        const targetTabId = tabId || activeTabId;
        if (!targetTabId || !playbackQueue.length || currentIndex >= playbackQueue.length)
            return false;
        const url = playbackQueue[currentIndex]?.url;
        if (!url) {
            await commitPlaybackPosition(currentIndex + 1, signal);
            return playNextInQueue(targetTabId, signal, consecutiveFailures);
        }
        const playableUrl = await toPlayableSoundCloudUrl(url, signal);
        throwIfAborted(signal);
        if (!playableUrl) {
            await commitPlaybackPosition(currentIndex + 1, signal);
            return playNextInQueue(targetTabId, signal, consecutiveFailures);
        }
        if (playableUrl !== url)
            await commitPlayableQueueUrl(currentIndex, playableUrl, signal);
        throwIfAborted(signal);
        log("Navigate through native page DOM", { tabId: targetTabId, index: currentIndex, url: playableUrl });
        const entry = playbackQueue[currentIndex];
        if (!entry)
            return false;
        const navResult = await tryPlayViaContentNavigation(targetTabId, entry, signal);
        if (navResult.ok)
            return true;
        if (!navResult.tabUnavailable && currentIndex + 1 < playbackQueue.length && consecutiveFailures + 1 < MAX_CONSECUTIVE_PLAYBACK_FAILURES) {
            log("Track navigation failed; auto-skipping to next track", { failedIndex: currentIndex, consecutiveFailures: consecutiveFailures + 1 });
            await commitPlaybackPosition(currentIndex + 1, signal);
            markAdvanced();
            await notifyActiveTabState(signal);
            return playNextInQueue(targetTabId, signal, consecutiveFailures + 1);
        }
        return false;
    }
    const shouldIgnoreTrackFinished = () => Date.now() - lastAdvanceAt < 1500;
    const markAdvanced = () => { lastAdvanceAt = Date.now(); };
    function getStatusSnapshot(options = {}) {
        const isShuffling = playbackQueue.length > 0 && currentIndex < playbackQueue.length;
        const requesterTabId = typeof options?.requesterTabId === "number" && Number.isFinite(options.requesterTabId) ? options.requesterTabId : null;
        const isActiveTab = requesterTabId === null || activeTabId === null || !Number.isFinite(activeTabId) || requesterTabId === activeTabId;
        return {
            isShuffling,
            isActiveTab,
            count: playbackQueue.length,
            currentIndex,
            activeTabId,
            currentEntry: playbackQueue[currentIndex] || null,
            sourceLabel: currentSourceLabel,
            autoReshuffle: autoReshuffleEnabled,
            progress: currentProgress,
        };
    }
    async function notifyActiveTabState(signal) {
        throwIfAborted(signal);
        const tabId = activeTabId;
        if (typeof tabId !== "number" || !Number.isFinite(tabId))
            return;
        await tabsSendMessage(tabId, { action: "SC_SHUFFLE_STATE", ...getStatusSnapshot({ requesterTabId: tabId }) });
        throwIfAborted(signal);
    }
    async function stopShuffle() {
        const generation = beginQueueGeneration();
        currentProgress = null;
        await hydratePlaybackState();
        await commitPlaybackQueue([], 0, activeTabId, generation, null);
        await notifyActiveTabState();
    }
    async function playQueueIndex(tabId, index) {
        if (!playbackQueue.length)
            return { ok: false, error: "Queue is empty" };
        if (!Number.isFinite(index) || index < 0 || index >= playbackQueue.length)
            return { ok: false, error: "Invalid queue index" };
        const stepSignal = beginPlaybackStep();
        await commitPlaybackPosition(index, stepSignal, activeTabId ?? tabId);
        markAdvanced();
        await notifyActiveTabState(stepSignal);
        await playNextInQueue(tabId, stepSignal);
        return { ok: true, ...getStatusSnapshot({ requesterTabId: tabId }) };
    }
    async function skipQueueStep(delta, senderTabId) {
        if (!playbackQueue.length)
            return;
        const stepSignal = beginPlaybackStep();
        const nextIndex = delta > 0 ? Math.min(currentIndex + 1, playbackQueue.length - 1) : Math.max(currentIndex - 1, 0);
        await commitPlaybackPosition(nextIndex, stepSignal);
        markAdvanced();
        await notifyActiveTabState(stepSignal);
        await playNextInQueue(resolveTargetTabId(activeTabId, senderTabId), stepSignal);
    }
    async function reshuffleRemainingQueue(requesterTabId) {
        if (playbackQueue.length <= currentIndex + 1)
            return { ok: true, ...getStatusSnapshot({ requesterTabId }) };
        const generation = beginQueueGeneration();
        const nextEntries = playbackQueue.slice(0, currentIndex + 1).concat(shuffleArray(playbackQueue.slice(currentIndex + 1)));
        await commitPlaybackQueue(nextEntries, currentIndex, activeTabId, generation, currentSourceLabel);
        await notifyActiveTabState();
        return { ok: true, ...getStatusSnapshot({ requesterTabId }) };
    }
    async function takeOverActiveTab(newTabId) {
        const previousTabId = activeTabId;
        await commitPlaybackPosition(currentIndex, undefined, newTabId);
        if (previousTabId !== null && previousTabId !== newTabId) {
            void tabsSendMessage(previousTabId, { action: "SC_SHUFFLE_STATE", ...getStatusSnapshot({ requesterTabId: previousTabId }) });
        }
        await notifyActiveTabState();
        return { ok: true, ...getStatusSnapshot({ requesterTabId: newTabId }) };
    }
    function formatContextSourceLabel(mode, url) {
        const labels = { likes: "Likes", tracks: "Tracks", reposts: "Reposts", all: "Profile Mix" };
        if (isYouUrl(url))
            return `Your ${labels[mode]}`;
        try {
            const slug = new URL(url).pathname.split("/").filter(Boolean)[0];
            if (slug)
                return `${decodeURIComponent(slug)} · ${labels[mode]}`;
        }
        catch { }
        return labels[mode];
    }
    // ---- SHARED SHUFFLE JOB RUNNER ----
    async function runShuffleJob(params) {
        const generation = beginQueueGeneration();
        const signal = getQueueGenerationSignal(generation);
        let targetTabId = null;
        try {
            await hydratePlaybackState();
            throwIfAborted(signal);
            targetTabId = resolveTargetTabId(params.requestTabId, params.sender?.tab?.id, activeTabId);
            const report = (progress) => updateProgress(generation, targetTabId, progress);
            report(params.initialProgress);
            const token = await getAuthToken(signal);
            const clientId = await getClientId(false, signal);
            const built = await params.build({ token, clientId, signal, report });
            const resolvedEntries = await preResolvePlayableQueueEntries(built.entries, signal);
            const shuffledEntries = shuffleArray(resolvedEntries);
            if (!shuffledEntries.length)
                throw new Error(built.emptyError);
            if (!isCurrentQueueGeneration(generation)) {
                params.sendResponse({ success: false, superseded: true, error: "Shuffle request was superseded" });
                return;
            }
            updateProgress(generation, targetTabId, null);
            await commitPlaybackQueue(shuffledEntries, 0, targetTabId, generation, built.sourceLabel);
            markAdvanced();
            await notifyActiveTabState(signal);
            if (!isCurrentQueueGeneration(generation)) {
                params.sendResponse({ success: false, superseded: true, error: "Shuffle request was superseded" });
                return;
            }
            log("Shuffle started", { count: playbackQueue.length, tabId: activeTabId, ...built.extraResponse });
            await playNextInQueue(targetTabId, signal);
            throwIfAborted(signal);
            params.sendResponse({ success: true, count: playbackQueue.length, ...built.extraResponse });
        }
        catch (error) {
            updateProgress(generation, targetTabId, null);
            if (!isCurrentQueueGeneration(generation)) {
                params.sendResponse({ success: false, superseded: true, error: "Shuffle request was superseded" });
                return;
            }
            console.error(LOG_PREFIX, params.failureLabel, error);
            params.sendResponse({ success: false, error: describeApiError(error) || params.failureLabel });
        }
    }
    async function buildEntriesFromTracks(tracks, token, clientId, signal, hydrate = true) {
        const unique = dedupeTracks(filterPlayableTracks(tracks));
        const finalTracks = hydrate ? await hydrateStubTracks(unique, token, clientId, signal) : unique;
        return finalTracks.map((track, index) => queueEntryFromTrack(track, index)).filter(isQueueEntry);
    }
    // ---- CORE LOGIC HANDLERS ----
    function handleShuffleContext(request, sender, sendResponse) {
        void runShuffleJob({
            requestTabId: request.tabId,
            sender,
            sendResponse,
            failureLabel: "Shuffle context failed",
            initialProgress: { phase: "auth", message: "Preparing SoundCloud session..." },
            async build({ token, clientId, signal, report }) {
                if (!request.url || !request.mode)
                    throw new Error("Missing url or mode");
                report({ phase: "resolve", message: "Resolving profile..." });
                const userId = await resolveUserIdFromUrl(request.url, clientId, token, signal);
                const repostEndpoints = [
                    `https://api-v2.soundcloud.com/users/${userId}/track_reposts`,
                    `https://api-v2.soundcloud.com/users/${userId}/reposts`,
                    `https://api-v2.soundcloud.com/stream/users/${userId}/reposts`,
                ];
                const onPage = (fetchedCount) => report({ phase: "fetch", message: `Fetching ${request.mode}... (${fetchedCount} tracks)`, fetchedCount });
                let flattened = [];
                if (request.mode === "likes") {
                    flattened = (await fetchAllTracks(`https://api-v2.soundcloud.com/users/${userId}/track_likes`, token, clientId, signal, { onPage }))
                        .map((item) => (item?.track || item));
                }
                else if (request.mode === "tracks") {
                    flattened = (await fetchAllTracks(`https://api-v2.soundcloud.com/users/${userId}/tracks`, token, clientId, signal, { onPage }))
                        .map((item) => (item?.track || item));
                }
                else if (request.mode === "reposts") {
                    const { items } = await tryFetchAll(repostEndpoints, token, clientId, signal, { onPage });
                    flattened = items.map((item) => (item?.track || item));
                }
                else if (request.mode === "all") {
                    let tracksCount = 0;
                    let repostsCount = 0;
                    const reportMix = () => report({ phase: "fetch", message: `Fetching profile mix... (${tracksCount + repostsCount} tracks)`, fetchedCount: tracksCount + repostsCount });
                    const [tracksRaw, repostsRaw] = await Promise.all([
                        fetchAllTracks(`https://api-v2.soundcloud.com/users/${userId}/tracks`, token, clientId, signal, {
                            onPage: (c) => { tracksCount = c; reportMix(); },
                        }),
                        tryFetchAll(repostEndpoints, token, clientId, signal, {
                            onPage: (c) => { repostsCount = c; reportMix(); },
                        }).then((r) => r.items).catch((e) => fallbackUnlessAborted(e, signal, [])),
                    ]);
                    flattened = tracksRaw.concat(repostsRaw).map((item) => (item?.track || item));
                }
                else {
                    throw new Error("Unknown mode");
                }
                return {
                    entries: await buildEntriesFromTracks(flattened, token, clientId, signal),
                    sourceLabel: formatContextSourceLabel(request.mode, request.url),
                    emptyError: "No playable track URLs found for context",
                    extraResponse: { mode: request.mode },
                };
            },
        });
    }
    function handleShufflePlaylist(request, sender, sendResponse) {
        void runShuffleJob({
            requestTabId: request.tabId,
            sender,
            sendResponse,
            failureLabel: "Shuffle playlist failed",
            initialProgress: { phase: "resolve", message: "Loading playlist..." },
            async build({ token, clientId, signal, report }) {
                if (!request.url)
                    throw new Error("No playlist URL provided");
                const urlSecretToken = extractSecretTokenFromUrl(request.url);
                const playlistData = await resolveResource(request.url, clientId, token, signal);
                const secretToken = playlistData?.secret_token || urlSecretToken;
                const hasAllEmbedded = Array.isArray(playlistData?.tracks) &&
                    playlistData.tracks.length > 0 &&
                    (typeof playlistData.track_count !== "number" || playlistData.tracks.length >= playlistData.track_count);
                const details = hasAllEmbedded
                    ? playlistData
                    : (await fetchPlaylistDetails(playlistData?.id || playlistData?.uri, token, clientId, signal, secretToken)
                        .catch((e) => fallbackUnlessAborted(e, signal, null))) || playlistData;
                report({ phase: "fetch", message: `Hydrating ${playlistData.title || "playlist"}...` });
                const tracks = await fetchPlaylistTracks(details, token, clientId, !hasAllEmbedded, signal, secretToken);
                return {
                    entries: await buildEntriesFromTracks(tracks, token, clientId, signal, false),
                    sourceLabel: playlistData.title ? `Playlist: ${playlistData.title}` : "Playlist",
                    emptyError: "No playable track URLs found in playlist",
                    extraResponse: { mode: "playlist", title: playlistData.title },
                };
            },
        });
    }
    function handleShufflePlaylists(request, sender, sendResponse) {
        void runShuffleJob({
            requestTabId: request.tabId,
            sender,
            sendResponse,
            failureLabel: "Shuffle playlists failed",
            initialProgress: { phase: "resolve", message: "Collecting playlists..." },
            async build({ token, clientId, signal, report }) {
                if (!request.url)
                    throw new Error("Missing url");
                const userId = await resolveUserIdFromUrl(request.url, clientId, token, signal);
                const { items: playlists } = await tryFetchAll([
                    `https://api-v2.soundcloud.com/users/${userId}/playlists_without_albums`,
                    `https://api-v2.soundcloud.com/users/${userId}/playlists`,
                    `https://api-v2.soundcloud.com/users/${userId}/sets`,
                ], token, clientId, signal);
                if (isYouUrl(request.url)) {
                    const likedPlaylists = await fetchAllTracks(`https://api-v2.soundcloud.com/users/${userId}/playlist_likes`, token, clientId, signal)
                        .catch((e) => fallbackUnlessAborted(e, signal, []));
                    if (likedPlaylists.length)
                        playlists.push(...likedPlaylists.map((item) => (item?.playlist || item)));
                }
                const playlistUris = Array.from(new Set(playlists.map(extractPlaylistApiUrl).filter((u) => typeof u === "string" && u.includes("api-v2.soundcloud.com/playlists/"))));
                if (!playlistUris.length)
                    throw new Error("No playlists found for user");
                const trackEntryMap = new Map();
                let completed = 0;
                await mapWithConcurrency(playlistUris, 3, async (uri) => {
                    try {
                        const details = (await fetchPlaylistDetails(uri, token, clientId, signal).catch((e) => fallbackUnlessAborted(e, signal, null))) || { uri };
                        const tracks = await fetchPlaylistTracks(details, token, clientId, true, signal);
                        for (const track of dedupeTracks(filterPlayableTracks(tracks))) {
                            const entry = queueEntryFromTrack(track);
                            if (entry?.url && !trackEntryMap.has(entry.url))
                                trackEntryMap.set(entry.url, entry);
                        }
                    }
                    catch (e) {
                        throwIfAborted(signal);
                        console.warn(LOG_PREFIX, "Playlist skipped (failed to fetch tracks):", errorMessage(e));
                    }
                    finally {
                        completed += 1;
                        report({
                            phase: "fetch",
                            message: `Playlists ${completed}/${playlistUris.length} (${trackEntryMap.size} tracks)`,
                            completed,
                            total: playlistUris.length,
                            fetchedCount: trackEntryMap.size,
                        });
                    }
                }, signal);
                return {
                    entries: Array.from(trackEntryMap.values()).map((entry, idx) => sanitizeQueueEntry({ ...entry, index: idx }, idx)).filter(isQueueEntry),
                    sourceLabel: `All Playlists (${playlistUris.length})`,
                    emptyError: "No playable tracks found across playlists",
                    extraResponse: { mode: "playlists", playlists: playlistUris.length },
                };
            },
        });
    }
    // ---- MESSAGE ROUTING ----
    function replyAsync(sendResponse, fn, onError) {
        fn()
            .then(sendResponse)
            .catch((e) => {
            if (isAbortError(e)) {
                sendResponse({ ok: true, superseded: true });
                return;
            }
            sendResponse(onError ? onError(e) : { ok: false, error: errorMessage(e) });
        });
        return true;
    }
    function handleSkipMessage(delta, req, sender, sendResponse) {
        return replyAsync(sendResponse, async () => {
            await hydratePlaybackState();
            if (sender?.tab?.id !== undefined && !isFromActiveTab(sender.tab.id)) {
                return { ok: true, ...getStatusSnapshot() };
            }
            await skipQueueStep(delta, resolveTargetTabId(req?.tabId, sender?.tab?.id));
            return { ok: true, ...getStatusSnapshot() };
        });
    }
    chrome.runtime.onMessage.addListener((req, sender, sendResponse) => {
        switch (req?.type) {
            case "GET_STATUS":
                return replyAsync(sendResponse, async () => {
                    await hydratePlaybackState();
                    return getStatusSnapshot({ requesterTabId: resolveTargetTabId(req.requesterTabId, sender?.tab?.id) });
                }, (e) => ({ isShuffling: false, count: 0, currentIndex: 0, error: errorMessage(e) }));
            case "GET_QUEUE":
                return replyAsync(sendResponse, async () => {
                    await hydratePlaybackState();
                    const requesterTabId = resolveTargetTabId(req.requesterTabId, sender?.tab?.id);
                    const maxItems = typeof req.maxItems === "number" && Number.isFinite(req.maxItems)
                        ? Math.max(1, Math.min(MAX_POPUP_QUEUE_ITEMS, Math.floor(req.maxItems)))
                        : MAX_POPUP_QUEUE_ITEMS;
                    const { entries, matchedCount } = getQueueEntriesForPopup(maxItems, typeof req.query === "string" ? req.query : "");
                    return {
                        ok: true,
                        ...getStatusSnapshot({ requesterTabId }),
                        currentEntry: playbackQueue[currentIndex] || null,
                        remainingCount: Math.max(playbackQueue.length - currentIndex - 1, 0),
                        matchedCount,
                        upNextEntries: entries,
                    };
                });
            case "STOP_SHUFFLE":
                return replyAsync(sendResponse, async () => {
                    await stopShuffle();
                    return { ok: true, ...getStatusSnapshot() };
                });
            case "PLAY_QUEUE_INDEX":
                return replyAsync(sendResponse, async () => {
                    await hydratePlaybackState();
                    const targetTabId = resolveTargetTabId(activeTabId, req.tabId, sender?.tab?.id);
                    if (targetTabId === null)
                        return { ok: false, error: "No active SoundCloud tab found" };
                    if (activeTabId === null)
                        activeTabId = targetTabId;
                    return playQueueIndex(targetTabId, Number(req.index));
                });
            case "RESHUFFLE_REMAINING":
                return replyAsync(sendResponse, async () => {
                    await hydratePlaybackState();
                    return reshuffleRemainingQueue(resolveTargetTabId(req.tabId, sender?.tab?.id));
                });
            case "SET_AUTO_RESHUFFLE":
                return replyAsync(sendResponse, async () => {
                    await hydratePlaybackState();
                    autoReshuffleEnabled = Boolean(req.enabled);
                    await storageSet({ [SETTINGS_STORAGE_KEY]: { autoReshuffle: autoReshuffleEnabled } });
                    await notifyActiveTabState();
                    return { ok: true, ...getStatusSnapshot() };
                });
            case "TAKE_OVER_TAB":
                return replyAsync(sendResponse, async () => {
                    await hydratePlaybackState();
                    const targetTabId = resolveTargetTabId(req.tabId, sender?.tab?.id);
                    return targetTabId === null ? { ok: false, error: "Invalid tab id" } : takeOverActiveTab(targetTabId);
                });
            case "CHECK_UPDATES":
                return replyAsync(sendResponse, async () => {
                    const updateInfo = await checkForUpdates(req.force === true);
                    return { ok: true, updateInfo };
                });
            case "DISMISS_UPDATE":
                return replyAsync(sendResponse, async () => {
                    const updateInfo = await dismissUpdateNotification(req.version);
                    return { ok: true, updateInfo };
                });
            case "START_SHUFFLE_CONTEXT":
                handleShuffleContext(req, sender, sendResponse);
                return true;
            case "START_SHUFFLE_LIKES":
                handleShuffleContext({ type: "START_SHUFFLE_CONTEXT", mode: "likes", url: "https://soundcloud.com/you/likes", tabId: req.tabId }, sender, sendResponse);
                return true;
            case "START_SHUFFLE_PLAYLIST":
                handleShufflePlaylist(req, sender, sendResponse);
                return true;
            case "START_SHUFFLE_PLAYLISTS":
                handleShufflePlaylists(req, sender, sendResponse);
                return true;
            case "TRACK_FINISHED":
                return replyAsync(sendResponse, async () => {
                    await hydratePlaybackState();
                    const senderTabId = sender?.tab?.id;
                    if (!isFromActiveTab(senderTabId) || shouldIgnoreTrackFinished() || !playbackQueue.length) {
                        return { ok: true };
                    }
                    const nextIndex = currentIndex + 1;
                    if (nextIndex >= playbackQueue.length && autoReshuffleEnabled) {
                        const generation = beginQueueGeneration();
                        const signal = getQueueGenerationSignal(generation);
                        await commitPlaybackQueue(shuffleArray(playbackQueue), 0, resolveTargetTabId(activeTabId, senderTabId), generation, currentSourceLabel);
                        markAdvanced();
                        await notifyActiveTabState(signal);
                        await playNextInQueue(resolveTargetTabId(senderTabId, activeTabId), signal);
                        return { ok: true };
                    }
                    const stepSignal = beginPlaybackStep();
                    await commitPlaybackPosition(nextIndex, stepSignal);
                    markAdvanced();
                    await notifyActiveTabState(stepSignal);
                    if (currentIndex < playbackQueue.length) {
                        await playNextInQueue(resolveTargetTabId(senderTabId, activeTabId), stepSignal);
                    }
                    return { ok: true };
                });
            case "SKIP_NEXT":
                return handleSkipMessage(1, req, sender, sendResponse);
            case "SKIP_PREV":
                return handleSkipMessage(-1, req, sender, sendResponse);
            default:
                return false;
        }
    });
})();
