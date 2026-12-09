"use strict";
(() => {
    const STATE_STORAGE_KEY = "sc_shuffle_state_v2";
    const POSITION_STORAGE_KEY = "sc_shuffle_position_v1";
    const SETTINGS_STORAGE_KEY = "sc_shuffle_settings_v1";
    const statusEl = document.getElementById("status");
    const statePillEl = document.getElementById("state-pill");
    const statePillTextEl = document.getElementById("state-pill-text");
    const sourceCaptionEl = document.getElementById("source-caption");
    const stopBtn = document.getElementById("stop-shuffle");
    const tabBannerEl = document.getElementById("tab-banner");
    const focusActiveTabBtn = document.getElementById("focus-active-tab");
    const takeOverTabBtn = document.getElementById("take-over-tab");
    const updateBannerEl = document.getElementById("update-banner");
    const updateBannerTextEl = document.getElementById("update-banner-text");
    const updateDownloadLinkEl = document.getElementById("update-download-link");
    const dismissUpdateBtn = document.getElementById("dismiss-update");
    const checkUpdatesBtn = document.getElementById("check-updates");
    const versionLabelEl = document.getElementById("version-label");
    const contextActionsEl = document.getElementById("context-actions");
    const nowDockEl = document.getElementById("now-dock");
    const nowArtEl = document.getElementById("now-art");
    const nowTitleEl = document.getElementById("now-title");
    const nowArtistEl = document.getElementById("now-artist");
    const prevBtn = document.getElementById("btn-prev");
    const nextBtn = document.getElementById("btn-next");
    const reshuffleBtn = document.getElementById("btn-reshuffle");
    const loopBtn = document.getElementById("btn-loop");
    const queueSearchWrapEl = document.getElementById("queue-search-wrap");
    const queueSearchEl = document.getElementById("queue-search");
    const queueCaptionEl = document.getElementById("queue-caption");
    const queueListEl = document.getElementById("queue-list");
    const queueEmptyEl = document.getElementById("queue-empty");
    const queueEmptyTitleEl = document.getElementById("queue-empty-title");
    const queueEmptySubEl = document.getElementById("queue-empty-sub");
    let currentPageUrl = null;
    let currentActiveTabId = null;
    let controllerTabId = null;
    let autoReshuffleState = false;
    let searchQuery = "";
    let isActionBusy = false;
    let manualStatusUntil = 0;
    let lastActionsFingerprint = "";
    let lastCurrentFingerprint = "";
    let lastQueueFingerprint = "";
    let searchDebounceTimer = 0;
    let progressPollTimer = 0;
    let latestUpdateInfo = null;
    function renderUpdateInfo(info) {
        latestUpdateInfo = info;
        const currentVersion = info?.currentVersion || chrome.runtime?.getManifest?.()?.version || "";
        if (versionLabelEl && currentVersion)
            versionLabelEl.textContent = `v${currentVersion}`;
        const showBanner = !!info?.hasUpdate && !!info.latestVersion && info.latestVersion !== info.dismissedVersion;
        if (checkUpdatesBtn) {
            checkUpdatesBtn.dataset.hasUpdate = info?.hasUpdate ? "true" : "false";
            checkUpdatesBtn.title = info?.hasUpdate && info.latestVersion
                ? `Update v${info.latestVersion} available — click to re-check`
                : "Check for updates";
        }
        if (updateBannerEl)
            updateBannerEl.hidden = !showBanner;
        if (showBanner && info?.latestVersion) {
            if (updateBannerTextEl)
                updateBannerTextEl.textContent = `Update v${info.latestVersion} available`;
            if (updateDownloadLinkEl)
                updateDownloadLinkEl.href = info.releaseUrl;
        }
    }
    const REPO_URL = "https://github.com/ledgerkeeper/soundcloud-true-shuffle";
    const RELEASES_API_URL = "https://api.github.com/repos/ledgerkeeper/soundcloud-true-shuffle/releases/latest";
    function compareSemver(a, b) {
        const parse = (v) => v.trim().replace(/^v/i, "").split("-", 1)[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
        const pa = parse(a);
        const pb = parse(b);
        for (let i = 0; i < 3; i += 1) {
            if ((pa[i] || 0) !== (pb[i] || 0))
                return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
        }
        return 0;
    }
    async function fetchUpdatesDirectly() {
        const currentVersion = chrome.runtime?.getManifest?.()?.version || "0.0.0";
        const res = await fetch(RELEASES_API_URL, { headers: { Accept: "application/vnd.github+json" } });
        if (!res.ok)
            throw new Error(`GitHub API ${res.status}`);
        const data = (await res.json());
        const latestVersion = typeof data.tag_name === "string" ? data.tag_name.trim().replace(/^v/i, "") : null;
        const releaseUrl = typeof data.html_url === "string" && data.html_url.startsWith(`${REPO_URL}/`)
            ? data.html_url
            : `${REPO_URL}/releases/latest`;
        return {
            currentVersion,
            latestVersion,
            releaseUrl,
            hasUpdate: !!latestVersion && compareSemver(latestVersion, currentVersion) > 0,
            dismissedVersion: null,
            checkedAt: Date.now(),
        };
    }
    async function checkUpdates(force = false) {
        if (force && checkUpdatesBtn)
            checkUpdatesBtn.disabled = true;
        if (force)
            showStatus("Checking for updates...", "info", 3000);
        try {
            let info = null;
            const result = await sendRuntimeMessage({ type: "CHECK_UPDATES", force });
            if (result.ok && result.response?.ok !== false && result.response?.updateInfo) {
                info = result.response.updateInfo;
            }
            else if (force) {
                info = await fetchUpdatesDirectly();
            }
            else {
                return;
            }
            renderUpdateInfo(info);
            if (force && info) {
                if (info.hasUpdate && info.latestVersion) {
                    showStatus(`New version v${info.latestVersion} available`, "ok", 4000);
                }
                else {
                    showStatus(`Up to date (v${info.currentVersion})`, "ok", 2500);
                }
            }
        }
        catch (error) {
            if (force)
                showStatus(error instanceof Error ? error.message : "Update check failed", "error", 3500);
        }
        finally {
            if (checkUpdatesBtn)
                checkUpdatesBtn.disabled = false;
        }
    }
    function showStatus(message, tone = "info", holdMs = 0) {
        statusEl.textContent = message;
        statusEl.className = `status status--${tone}`;
        if (holdMs > 0)
            manualStatusUntil = Date.now() + holdMs;
    }
    async function getActiveTab() {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        return tab || null;
    }
    function isSoundCloudUrl(url) {
        if (!url)
            return false;
        try {
            const hostname = new URL(url).hostname.toLowerCase();
            return hostname === "soundcloud.com" || hostname.endsWith(".soundcloud.com");
        }
        catch {
            return false;
        }
    }
    function sendRuntimeMessage(message) {
        return new Promise((resolve) => {
            chrome.runtime.sendMessage(message, (resp) => {
                const err = chrome.runtime.lastError;
                if (err) {
                    resolve({ ok: false, error: err.message || String(err), response: null });
                    return;
                }
                resolve({ ok: true, response: resp || null });
            });
        });
    }
    async function requestQueue(requesterTabId, query) {
        const result = await sendRuntimeMessage({
            type: "GET_QUEUE",
            requesterTabId,
            maxItems: 50,
            query: query || undefined,
        });
        return result.ok ? (result.response || null) : null;
    }
    function getSafeArtworkUrl(value) {
        if (typeof value !== "string")
            return null;
        try {
            const url = new URL(value);
            return url.protocol === "https:" ? url.toString() : null;
        }
        catch {
            return null;
        }
    }
    function setArtwork(el, artworkUrl) {
        if (!el)
            return;
        const safeUrl = getSafeArtworkUrl(artworkUrl);
        if (safeUrl)
            el.style.backgroundImage = `url("${safeUrl.replaceAll('"', "%22")}")`;
        else
            el.style.removeProperty("background-image");
    }
    function setActionButtonsDisabled(disabled) {
        contextActionsEl.querySelectorAll("button.action-pill").forEach((btn) => {
            btn.disabled = btn.dataset.placeholder === "true" ? true : disabled;
        });
    }
    function setUiFromStatus(status) {
        const isShuffling = status?.isShuffling === true;
        const isActiveTab = status?.isActiveTab !== false;
        const hasProgress = !!status?.progress;
        controllerTabId = typeof status?.activeTabId === "number" && Number.isFinite(status.activeTabId) ? status.activeTabId : null;
        autoReshuffleState = status?.autoReshuffle === true;
        if (stopBtn)
            stopBtn.disabled = !isShuffling && !isActionBusy && !hasProgress;
        sourceCaptionEl.textContent = status?.sourceLabel || "SoundCloud";
        if (loopBtn)
            loopBtn.setAttribute("aria-pressed", autoReshuffleState ? "true" : "false");
        if (prevBtn)
            prevBtn.disabled = !isShuffling || (typeof status?.currentIndex === "number" ? status.currentIndex : 0) <= 0;
        if (nextBtn)
            nextBtn.disabled = !isShuffling || (typeof status?.remainingCount === "number" ? status.remainingCount : 0) <= 0;
        if (reshuffleBtn)
            reshuffleBtn.disabled = !isShuffling || (typeof status?.remainingCount === "number" ? status.remainingCount : 0) <= 1;
        if (tabBannerEl) {
            const showBanner = isShuffling && !isActiveTab;
            tabBannerEl.hidden = !showBanner;
            if (showBanner) {
                if (focusActiveTabBtn)
                    focusActiveTabBtn.hidden = controllerTabId === null;
                if (takeOverTabBtn)
                    takeOverTabBtn.hidden = !isSoundCloudUrl(currentPageUrl) || currentActiveTabId === null;
            }
        }
        if (!isShuffling) {
            statePillEl.dataset.active = "false";
            statePillTextEl.textContent = hasProgress ? "Loading" : "Idle";
            return;
        }
        const count = typeof status?.count === "number" && Number.isFinite(status.count) ? status.count : null;
        const current = typeof status?.currentIndex === "number" && Number.isFinite(status.currentIndex) ? status.currentIndex + 1 : null;
        statePillEl.dataset.active = "true";
        statePillTextEl.textContent = !isActiveTab ? "Other tab" : count && current ? `${current} / ${count}` : "Active";
    }
    function createQueueRow(entry) {
        const btn = document.createElement("button");
        btn.className = "queue-row";
        btn.type = "button";
        btn.dataset.index = String(entry.index);
        const idx = document.createElement("span");
        idx.className = "queue-row__idx";
        idx.textContent = String(entry.index + 1);
        const art = document.createElement("span");
        art.className = "queue-row__art";
        setArtwork(art, entry.artworkUrl);
        const text = document.createElement("span");
        text.className = "queue-row__text";
        const title = document.createElement("div");
        title.className = "queue-row__title";
        title.textContent = entry.title || "Untitled track";
        const artist = document.createElement("div");
        artist.className = "queue-row__artist";
        artist.textContent = entry.artist || entry.url || "";
        text.append(title, artist);
        btn.append(idx, art, text);
        btn.addEventListener("click", () => { void playQueueIndex(entry.index); });
        return btn;
    }
    async function playQueueIndex(index) {
        showStatus("Switching track...", "info", 1500);
        const result = await sendRuntimeMessage({ type: "PLAY_QUEUE_INDEX", index, tabId: currentActiveTabId });
        if (!result.ok || result.response?.ok === false) {
            showStatus(result.error || result.response?.error || "Failed to play queue item", "error", 3500);
            return;
        }
        showStatus("Track selected", "ok", 1500);
        await refreshPopup();
    }
    function renderQueue(queueState) {
        const currentEntry = queueState?.currentEntry || null;
        const upNextEntries = Array.isArray(queueState?.upNextEntries) ? queueState.upNextEntries : [];
        const remainingCount = typeof queueState?.remainingCount === "number" && Number.isFinite(queueState.remainingCount)
            ? queueState.remainingCount
            : upNextEntries.length;
        const matchedCount = typeof queueState?.matchedCount === "number" && Number.isFinite(queueState.matchedCount)
            ? queueState.matchedCount
            : upNextEntries.length;
        const currentFingerprint = currentEntry
            ? `${currentEntry.index}|${currentEntry.url}|${currentEntry.title}|${currentEntry.artworkUrl || ""}`
            : "none";
        if (currentFingerprint !== lastCurrentFingerprint) {
            lastCurrentFingerprint = currentFingerprint;
            if (nowDockEl)
                nowDockEl.hidden = !currentEntry;
            if (currentEntry) {
                setArtwork(nowArtEl, currentEntry.artworkUrl);
                if (nowTitleEl)
                    nowTitleEl.textContent = currentEntry.title || "Untitled track";
                if (nowArtistEl)
                    nowArtistEl.textContent = currentEntry.artist || currentEntry.url || "";
            }
        }
        if (queueSearchWrapEl)
            queueSearchWrapEl.hidden = remainingCount === 0 && !searchQuery;
        const queueFingerprint = upNextEntries.map((e) => `${e.index}:${e.url}:${e.title}`).join("|");
        if (!upNextEntries.length) {
            if (lastQueueFingerprint !== "") {
                lastQueueFingerprint = "";
                queueListEl.replaceChildren();
            }
            queueListEl.hidden = true;
            queueEmptyEl.hidden = false;
            if (searchQuery && remainingCount > 0) {
                queueCaptionEl.textContent = `0 / ${remainingCount}`;
                queueEmptyTitleEl.textContent = "No matching tracks";
                queueEmptySubEl.textContent = `Nothing in upcoming queue matches "${searchQuery}".`;
            }
            else if (currentEntry) {
                queueCaptionEl.textContent = "0";
                queueEmptyTitleEl.textContent = "End of queue";
                queueEmptySubEl.textContent = "Enable Loop or start a new shuffle.";
            }
            else {
                queueCaptionEl.textContent = "";
                queueEmptyTitleEl.textContent = "No active queue";
                queueEmptySubEl.textContent = "Pick a shuffle action above on any SoundCloud page.";
            }
            return;
        }
        queueListEl.hidden = false;
        queueEmptyEl.hidden = true;
        queueCaptionEl.textContent = searchQuery ? `${matchedCount} of ${remainingCount}` : String(remainingCount);
        if (queueFingerprint !== lastQueueFingerprint) {
            lastQueueFingerprint = queueFingerprint;
            queueListEl.replaceChildren(...upNextEntries.map(createQueueRow));
        }
    }
    // Top-level paths that are SoundCloud app pages, not user profiles.
    // Must stay in sync with the list in content.ts.
    const RESERVED_TOP_SLUGS = new Set([
        "you", "feed", "discover", "stream", "home", "search", "upload", "messages",
        "notifications", "settings", "people", "charts", "mobile", "pro", "premium",
        "pages", "tags", "popular", "stations", "jobs", "imprint", "terms-of-use",
        "logout", "signin", "signout", "connect", "activity", "for-artists",
        "artist-plans", "library", "apps", "help", "legal", "community-guidelines",
    ]);
    const isLikelyUsername = (slug) => !!slug && !RESERVED_TOP_SLUGS.has(slug);
    function resolveContextActions(url) {
        if (!url)
            return [];
        let parsed;
        try {
            parsed = new URL(url);
        }
        catch {
            return [];
        }
        const hostname = parsed.hostname.toLowerCase();
        if (hostname !== "soundcloud.com" && !hostname.endsWith(".soundcloud.com"))
            return [];
        const parts = parsed.pathname.toLowerCase().split("/").filter(Boolean);
        const first = parts[0] || "";
        const isYou = first === "you";
        const ownerLike = isYou || isLikelyUsername(first);
        const actions = [
            { label: "Your Likes", meta: "Shuffle your liked tracks", run: (tabId) => sendRuntimeMessage({ type: "START_SHUFFLE_LIKES", tabId }) },
        ];
        if (ownerLike && parts.length === 2 && parts[1] === "likes") {
            actions.unshift({ label: isYou ? "Shuffle Likes" : "Page Likes", meta: "Shuffle likes on this page", run: (tabId) => sendRuntimeMessage({ type: "START_SHUFFLE_CONTEXT", mode: "likes", url, tabId }) });
        }
        else if (ownerLike && parts.length === 2 && parts[1] === "reposts") {
            actions.unshift({ label: "Shuffle Reposts", meta: "Shuffle reposts from this profile", run: (tabId) => sendRuntimeMessage({ type: "START_SHUFFLE_CONTEXT", mode: "reposts", url, tabId }) });
        }
        else if (ownerLike && parts.length === 2 && parts[1] === "tracks") {
            actions.unshift({ label: "Shuffle Tracks", meta: "Shuffle tracks from this profile", run: (tabId) => sendRuntimeMessage({ type: "START_SHUFFLE_CONTEXT", mode: "tracks", url, tabId }) });
        }
        else if (!isYou && isLikelyUsername(first) && parts.length >= 3 && parts[1] === "sets") {
            actions.unshift({ label: "This Playlist", meta: "Shuffle current playlist", run: (tabId) => sendRuntimeMessage({ type: "START_SHUFFLE_PLAYLIST", url, tabId }) });
        }
        else if (ownerLike && parts.length === 2 && parts[1] === "sets") {
            actions.unshift({ label: "All Playlists", meta: "Shuffle tracks across all playlists", run: (tabId) => sendRuntimeMessage({ type: "START_SHUFFLE_PLAYLISTS", url, tabId }) });
        }
        else if (!isYou && isLikelyUsername(first) && parts.length === 1) {
            actions.unshift({ label: "Profile Mix", meta: "Tracks + reposts from this profile", run: (tabId) => sendRuntimeMessage({ type: "START_SHUFFLE_CONTEXT", mode: "all", url, tabId }) });
        }
        return actions.filter((a, i, list) => list.findIndex((x) => x.label === a.label) === i).slice(0, 2);
    }
    function startProgressPolling() {
        stopProgressPolling();
        progressPollTimer = window.setInterval(() => { refreshPopup().catch(() => { }); }, 700);
    }
    function stopProgressPolling() {
        if (progressPollTimer) {
            clearInterval(progressPollTimer);
            progressPollTimer = 0;
        }
    }
    const SHUFFLE_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 5h2.2l5.6 6h3.2M11.5 9.2 13.5 11l-2 1.8M2.5 11h2.2l1.6-1.7M8.8 6.7 10.3 5h3.2M11.5 3.2 13.5 5l-2 1.8"/></svg>';
    function renderContextActions(url) {
        const fingerprint = url || "none";
        if (fingerprint === lastActionsFingerprint) {
            setActionButtonsDisabled(isActionBusy);
            return;
        }
        lastActionsFingerprint = fingerprint;
        const actions = resolveContextActions(url);
        contextActionsEl.replaceChildren();
        if (!actions.length) {
            const placeholder = document.createElement("button");
            placeholder.className = "action-pill";
            placeholder.dataset.placeholder = "true";
            placeholder.disabled = true;
            placeholder.textContent = "Open a SoundCloud tab to shuffle";
            contextActionsEl.appendChild(placeholder);
            return;
        }
        actions.forEach((action, index) => {
            const btn = document.createElement("button");
            btn.className = `action-pill${index === 0 ? " action-pill--primary" : ""}`;
            btn.type = "button";
            btn.title = action.meta;
            btn.disabled = isActionBusy;
            btn.innerHTML = SHUFFLE_SVG;
            const label = document.createElement("span");
            label.textContent = action.label;
            btn.appendChild(label);
            btn.addEventListener("click", async () => {
                if (isActionBusy)
                    return;
                isActionBusy = true;
                setActionButtonsDisabled(true);
                if (stopBtn)
                    stopBtn.disabled = false;
                showStatus(`Starting ${action.label.toLowerCase()}...`, "info");
                startProgressPolling();
                try {
                    const activeTab = await getActiveTab().catch(() => null);
                    const tabId = typeof activeTab?.id === "number" && Number.isFinite(activeTab.id) ? activeTab.id : null;
                    const result = await action.run(tabId);
                    if (!result.ok) {
                        showStatus(result.error || "Background unavailable", "error", 4000);
                        return;
                    }
                    const resp = result.response || {};
                    if (resp.success) {
                        showStatus(`${action.label} · ${Number.isFinite(resp.count) ? `${resp.count} tracks` : "started"}`, "ok", 2500);
                        await refreshPopup();
                        return;
                    }
                    if (resp.superseded) {
                        showStatus("Shuffle cancelled", "info", 2000);
                        await refreshPopup();
                        return;
                    }
                    showStatus(resp.error || `Failed to start ${action.label.toLowerCase()}`, "error", 4000);
                }
                finally {
                    isActionBusy = false;
                    stopProgressPolling();
                    setActionButtonsDisabled(false);
                }
            });
            contextActionsEl.appendChild(btn);
        });
    }
    async function refreshPopup() {
        const activeTab = await getActiveTab().catch(() => null);
        currentActiveTabId = typeof activeTab?.id === "number" && Number.isFinite(activeTab.id) ? activeTab.id : null;
        currentPageUrl = activeTab?.url || null;
        const queueState = await requestQueue(currentActiveTabId, searchQuery);
        renderContextActions(currentPageUrl);
        setUiFromStatus(queueState);
        renderQueue(queueState);
        if (queueState?.progress?.message) {
            showStatus(queueState.progress.message, "info");
            return;
        }
        if (Date.now() < manualStatusUntil)
            return;
        if (queueState?.isShuffling)
            showStatus("Queue active", "ok");
        else if (!isActionBusy)
            showStatus("Ready", "info");
    }
    async function runSimpleAction(message, pendingText, okText) {
        if (pendingText)
            showStatus(pendingText, "info", 1200);
        const result = await sendRuntimeMessage(message);
        if (!result.ok || result.response?.ok === false) {
            showStatus(result.error || result.response?.error || "Action failed", "error", 3000);
            return false;
        }
        if (okText)
            showStatus(okText, "ok", 1800);
        await refreshPopup();
        return true;
    }
    stopBtn?.addEventListener("click", async () => {
        if (await runSimpleAction({ type: "STOP_SHUFFLE" }, "Stopping...", "Shuffle stopped")) {
            searchQuery = "";
            if (queueSearchEl)
                queueSearchEl.value = "";
        }
    });
    prevBtn?.addEventListener("click", () => { void runSimpleAction({ type: "SKIP_PREV", tabId: currentActiveTabId }, "Previous track..."); });
    nextBtn?.addEventListener("click", () => { void runSimpleAction({ type: "SKIP_NEXT", tabId: currentActiveTabId }, "Next track..."); });
    reshuffleBtn?.addEventListener("click", () => { void runSimpleAction({ type: "RESHUFFLE_REMAINING", tabId: currentActiveTabId }, "Reshuffling...", "Queue reshuffled"); });
    loopBtn?.addEventListener("click", () => {
        const next = !autoReshuffleState;
        void runSimpleAction({ type: "SET_AUTO_RESHUFFLE", enabled: next }, "", next ? "Loop enabled" : "Loop disabled");
    });
    focusActiveTabBtn?.addEventListener("click", async () => {
        if (controllerTabId === null)
            return;
        try {
            await chrome.tabs.update(controllerTabId, { active: true });
            window.close();
        }
        catch (e) {
            showStatus(e instanceof Error ? e.message : "Unable to focus tab", "error", 3000);
        }
    });
    takeOverTabBtn?.addEventListener("click", () => {
        if (currentActiveTabId === null)
            return;
        void runSimpleAction({ type: "TAKE_OVER_TAB", tabId: currentActiveTabId }, "", "Moved queue to this tab");
    });
    checkUpdatesBtn?.addEventListener("click", () => { void checkUpdates(true); });
    dismissUpdateBtn?.addEventListener("click", async () => {
        const version = latestUpdateInfo?.latestVersion;
        if (!version)
            return;
        const result = await sendRuntimeMessage({ type: "DISMISS_UPDATE", version });
        if (result.ok && result.response?.updateInfo)
            renderUpdateInfo(result.response.updateInfo);
    });
    queueSearchEl?.addEventListener("input", () => {
        searchQuery = queueSearchEl.value.trim();
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = window.setTimeout(() => { refreshPopup().catch(() => { }); }, 150);
    });
    chrome.storage?.onChanged?.addListener?.((changes, areaName) => {
        if (areaName !== "local")
            return;
        if (Object.prototype.hasOwnProperty.call(changes, POSITION_STORAGE_KEY) ||
            Object.prototype.hasOwnProperty.call(changes, STATE_STORAGE_KEY) ||
            Object.prototype.hasOwnProperty.call(changes, SETTINGS_STORAGE_KEY)) {
            refreshPopup().catch(() => { });
        }
    });
    refreshPopup().catch((e) => showStatus(e?.message || "Failed to load popup state", "error"));
    renderUpdateInfo(null);
    void checkUpdates(false);
    setInterval(() => { if (!isActionBusy)
        refreshPopup().catch(() => { }); }, 5000);
})();
