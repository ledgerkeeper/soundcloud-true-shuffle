"use strict";
(() => {
    // Content-script bridge: UI hooks, SPA navigation coordination, and reliable track-end detection
    const LOG_PREFIX = "[SC True Shuffle Listener]";
    const STATE_STORAGE_KEY = "sc_shuffle_state_v2";
    const POSITION_STORAGE_KEY = "sc_shuffle_position_v1";
    const DEBUG_STORAGE_KEY = "sc_shuffle_debug";
    let debugLoggingEnabled = false;
    let showToastTimer = 0;
    let ensurePlayingLastKickAt = 0;
    let timelineEndSeekWatcherBound = false;
    let observerMaintenanceFrame = 0;
    let lastObserverEvalAt = 0;
    let lastHeroCheckPathname = "";
    let activeNavigationToken = 0;
    let lastSyncedMainWorldKey = "";
    const errorMessage = (error) => (error instanceof Error ? error.message : String(error));
    const log = (...args) => { if (debugLoggingEnabled)
        console.log(LOG_PREFIX, ...args); };
    try {
        chrome.storage?.local?.get?.(DEBUG_STORAGE_KEY, (items) => {
            if (!chrome.runtime.lastError && typeof items?.[DEBUG_STORAGE_KEY] === "boolean") {
                debugLoggingEnabled = items[DEBUG_STORAGE_KEY];
            }
        });
    }
    catch { }
    const shuffleRuntime = {
        isShuffling: false,
        isActiveTab: true,
        lastStatusAt: 0,
    };
    function cancelActiveNavigation() {
        activeNavigationToken += 1;
    }
    function syncMainWorldState(force = false) {
        const repeat = getNativeRepeatState();
        const repeatOne = repeat.mode === "one" || repeat.mode === "on";
        const key = `${shuffleRuntime.isShuffling}:${repeatOne}`;
        if (!force && key === lastSyncedMainWorldKey)
            return;
        lastSyncedMainWorldKey = key;
        try {
            window.dispatchEvent(new CustomEvent("SC_SHUFFLE_SYNC_STATE", {
                detail: { isShuffling: shuffleRuntime.isShuffling, repeatOne },
            }));
        }
        catch { }
    }
    function updateRuntimeFromStatus(status) {
        if (status && typeof status.isShuffling === "boolean") {
            const isActiveTab = status.isActiveTab !== false;
            shuffleRuntime.isActiveTab = isActiveTab;
            shuffleRuntime.isShuffling = status.isShuffling && isActiveTab;
        }
        shuffleRuntime.lastStatusAt = Date.now();
        syncMainWorldState(true);
        if (!shuffleRuntime.isShuffling) {
            cancelActiveNavigation();
            removeFooterButtons();
            unbindAudioEndListener();
            state.manualSeekNearEndAt = 0;
            state.manualSeekHitEdgeAt = 0;
            state.repeatSkipLoggedAt = 0;
            state.lastRepeatMode = "off";
            state.pendingAdvanceUntil = 0;
            state.pendingAdvanceUrl = null;
            state.pendingExpectedUrl = null;
            state.pendingExpectedTitle = null;
            state.lastAdvanceKickAt = 0;
        }
    }
    function refreshStatus() {
        safeSendMessage({ type: "GET_STATUS" }, (resp) => {
            if (!chrome.runtime.lastError)
                updateRuntimeFromStatus(resp);
        });
    }
    function safeSendMessage(message, callback) {
        try {
            chrome.runtime.sendMessage(message, callback);
            return true;
        }
        catch (e) {
            log("chrome.runtime.sendMessage threw:", errorMessage(e));
            showToast("Extension reloaded. Refresh the tab.", true);
            return false;
        }
    }
    function sendToBackground(message) {
        safeSendMessage(message, () => {
            const err = chrome.runtime.lastError;
            if (err)
                log("sendMessage failed:", err.message || err);
        });
    }
    function showToast(text, isError = false) {
        if (!document.body)
            return;
        ensureGlassStyles();
        let toast = document.getElementById("sc-shuffle-toast");
        if (!toast) {
            toast = document.createElement("div");
            toast.id = "sc-shuffle-toast";
            toast.setAttribute("role", "status");
            toast.setAttribute("aria-live", "polite");
            document.body.appendChild(toast);
        }
        toast.textContent = text;
        toast.className = isError ? "sc-shuffle-toast sc-shuffle-toast--error" : "sc-shuffle-toast";
        toast.style.display = "block";
        clearTimeout(showToastTimer);
        showToastTimer = window.setTimeout(() => {
            const el = document.getElementById("sc-shuffle-toast");
            if (el)
                el.style.display = "none";
        }, 4500);
    }
    function sendToBackgroundWithResult(message, actionLabel) {
        showToast(actionLabel || "Working...");
        safeSendMessage(message, (resp) => {
            const err = chrome.runtime.lastError;
            if (err) {
                showToast(err.message || "Background not available", true);
                return;
            }
            if (resp?.success) {
                showToast(typeof resp.count === "number" ? `Shuffling ${resp.count} tracks` : "Shuffle started");
                return;
            }
            if (resp?.ok) {
                showToast("OK");
                return;
            }
            if (resp?.superseded)
                return;
            showToast(resp?.error || "No response", true);
        });
    }
    function ensureGlassStyles() {
        if (document.getElementById("sc-shuffle-glass-style"))
            return;
        const style = document.createElement("style");
        style.id = "sc-shuffle-glass-style";
        style.textContent = `
    .sc-shuffle-glass {
      border-radius: 10px !important;
      background: rgba(255, 255, 255, 0.72) !important;
      border: 1px solid rgba(255, 85, 0, 0.28) !important;
      color: #ff5500 !important;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.08) !important;
      backdrop-filter: blur(12px) !important;
      -webkit-backdrop-filter: blur(12px) !important;
      transition: background 120ms ease, transform 120ms ease !important;
    }
    .sc-shuffle-glass:hover { background: rgba(255, 255, 255, 0.9) !important; }
    .sc-shuffle-glass:active, .sc-shuffle-footer-btn:active { transform: translateY(1px) !important; }
    .sc-shuffle-skip {
      width: 32px !important; height: 32px !important; min-width: 32px !important;
      padding: 0 !important; display: inline-flex !important;
      align-items: center !important; justify-content: center !important; line-height: 0 !important;
    }
    .sc-shuffle-skip svg { width: 15px !important; height: 15px !important; display: block !important; }
    #sc-shuffle-footer-group {
      display: inline-flex !important; align-items: center !important; gap: 5px !important;
      margin-left: 10px !important; padding-left: 10px !important;
      border-left: 1px solid rgba(18, 18, 18, 0.12) !important; line-height: 1 !important;
    }
    .sc-shuffle-footer-btn {
      border-radius: 999px !important; border: 1px solid rgba(18, 18, 18, 0.12) !important;
      background: rgba(255, 255, 255, 0.78) !important; color: #ff5500 !important;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.06) !important;
      backdrop-filter: blur(10px) !important; -webkit-backdrop-filter: blur(10px) !important;
      transition: transform 120ms ease, background 120ms ease, border-color 120ms ease !important;
    }
    .sc-shuffle-footer-btn:hover { background: rgba(255, 255, 255, 0.96) !important; border-color: rgba(255, 85, 0, 0.28) !important; }
    .sc-shuffle-footer-btn.sc-shuffle-footer-btn--stop { color: #121212 !important; background: rgba(255, 85, 0, 0.14) !important; }
    #sc-shuffle-toast.sc-shuffle-toast {
      position: fixed !important; left: 16px !important; bottom: 88px !important; z-index: 2147483647 !important;
      max-width: 320px !important; padding: 8px 12px !important; border-radius: 10px !important;
      font-size: 12px !important; font-weight: 600 !important; pointer-events: none !important;
      backdrop-filter: blur(14px) !important; -webkit-backdrop-filter: blur(14px) !important;
      background: rgba(255, 255, 255, 0.86) !important; border: 1px solid rgba(255, 85, 0, 0.28) !important;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.12) !important; color: #ff5500 !important;
    }
    #sc-shuffle-toast.sc-shuffle-toast--error { border-color: rgba(220, 48, 48, 0.35) !important; color: #cc2828 !important; }
    #sc-shuffle-fallback-actions {
      position: fixed !important; top: 60px !important; right: 24px !important; z-index: 2147483000 !important;
      display: flex !important; gap: 8px !important; align-items: center !important; pointer-events: none !important;
    }
    #sc-shuffle-fallback-actions .sc-shuffle-glass {
      pointer-events: auto !important; margin-left: 0 !important; height: 34px !important;
      padding: 0 14px !important; font-size: 12px !important; font-weight: 600 !important;
      display: inline-flex !important; align-items: center !important; cursor: pointer !important;
    }
    @media (prefers-color-scheme: dark) {
      .sc-shuffle-glass { background: rgba(24, 24, 26, 0.84) !important; border-color: rgba(255, 106, 43, 0.36) !important; color: #ff6a2b !important; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4) !important; }
      .sc-shuffle-glass:hover { background: rgba(38, 30, 26, 0.92) !important; }
      #sc-shuffle-footer-group { border-left-color: rgba(255, 255, 255, 0.14) !important; }
      .sc-shuffle-footer-btn { background: rgba(30, 30, 32, 0.86) !important; border-color: rgba(255, 255, 255, 0.14) !important; color: #ff6a2b !important; }
      .sc-shuffle-footer-btn:hover { background: rgba(44, 36, 32, 0.96) !important; border-color: rgba(255, 106, 43, 0.4) !important; }
      .sc-shuffle-footer-btn.sc-shuffle-footer-btn--stop { color: #f5f5f7 !important; background: rgba(255, 106, 43, 0.22) !important; }
      #sc-shuffle-toast.sc-shuffle-toast { background: rgba(20, 20, 22, 0.9) !important; border-color: rgba(255, 106, 43, 0.36) !important; color: #ff6a2b !important; }
      #sc-shuffle-toast.sc-shuffle-toast--error { border-color: rgba(255, 110, 110, 0.4) !important; color: #ff8080 !important; }
    }
  `;
        (document.head || document.documentElement).appendChild(style);
    }
    ensureGlassStyles();
    function urlsRoughlyMatch(a, b) {
        try {
            const ua = new URL(a, location.origin);
            const ub = new URL(b, location.origin);
            return ua.hostname === ub.hostname && ua.pathname.replace(/\/$/, "") === ub.pathname.replace(/\/$/, "");
        }
        catch {
            return false;
        }
    }
    function normalizeTrackText(value) {
        return String(value || "")
            .normalize("NFKC")
            .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
            .replace(/\s+/g, " ")
            .trim()
            .toLocaleLowerCase();
    }
    function isVisiblyRendered(element) {
        if (!element)
            return false;
        const htmlEl = element;
        const rect = htmlEl.getBoundingClientRect?.();
        if (rect && (rect.width <= 0 || rect.height <= 0))
            return false;
        const style = window.getComputedStyle?.(htmlEl);
        return !style || (style.display !== "none" && style.visibility !== "hidden");
    }
    function isValidPagePlayButton(btn) {
        if (!btn)
            return false;
        if (btn.closest(".playControls, .relatedSounds, .trackList, .soundList, [class*='queue'], [class*='related'], aside"))
            return false;
        const rect = btn.getBoundingClientRect?.();
        return !rect || rect.width !== 0 || rect.height !== 0;
    }
    function isPlayStartButton(btn) {
        if (!btn)
            return false;
        const label = `${btn.getAttribute("aria-label") || ""} ${btn.getAttribute("title") || ""}`.toLowerCase();
        const cls = String(btn.className || "").toLowerCase();
        if (label.includes("pause") || cls.includes("sc-button-pause"))
            return false;
        return label.includes("play") || cls.includes("sc-button-play");
    }
    function getModernTrackPageButton(expectedTitle = null) {
        const normalizedExpectedTitle = normalizeTrackText(expectedTitle);
        const buttonSelector = 'button[aria-label="Play"], button[aria-label="Pause"], button[aria-label^="Play "], button[aria-label^="Pause "]';
        const headings = Array.from(document.querySelectorAll('main section[aria-label="Track header"] h1[title], main section[aria-label="Track header"] h2[title], h1[title], h2[title], h1, h2'));
        const candidates = [];
        for (const heading of headings) {
            const headingTitle = normalizeTrackText(heading.getAttribute("title") || heading.textContent);
            if (normalizedExpectedTitle && headingTitle !== normalizedExpectedTitle)
                continue;
            const headerButton = heading.closest('section[aria-label="Track header"]')?.querySelector(buttonSelector);
            if (headerButton && isValidPagePlayButton(headerButton) && !candidates.includes(headerButton))
                candidates.push(headerButton);
            let container = heading.parentElement;
            for (let depth = 0; container && depth < 6; depth += 1, container = container.parentElement) {
                const button = container.querySelector(buttonSelector);
                if (button && isValidPagePlayButton(button) && !candidates.includes(button))
                    candidates.push(button);
            }
        }
        const visibleCandidate = candidates.find(isVisiblyRendered);
        if (visibleCandidate)
            return visibleCandidate;
        if (candidates.length)
            return candidates[0];
        if (!normalizedExpectedTitle) {
            const direct = Array.from(document.querySelectorAll(buttonSelector)).filter(isValidPagePlayButton);
            return direct.find(isVisiblyRendered) || direct[0] || null;
        }
        return null;
    }
    const LEGACY_PLAY_BUTTON_SELECTORS = [
        ".soundTitle__playButton a.playButton",
        '.soundTitle__playButton a[class*="playButton"]',
        '.soundTitle__playButton a[class*="sc-button-play"]',
        '.soundTitle__playButton a[role="button"][aria-label^="Play"]',
        '.soundTitle__playButton a[role="button"][title^="Play"]',
        ".soundTitle__playButton button.playButton",
        '.soundTitle__playButton button[class*="playButton"]',
        '.soundTitle__playButton button[class*="sc-button-play"]',
        ".fullHero a.playButton",
        '.fullHero a[class*="playButton"]',
        '.fullHero a[class*="sc-button-play"]',
        ".fullHero button.playButton",
        '.fullHero button[class*="playButton"]',
        '.fullHero button[class*="sc-button-play"]',
        '.fullHero button[aria-label^="Play"]',
        ".listenEngagement button.playButton",
        '.listenEngagement button[aria-label^="Play"]',
        ".listenEngagement a.playButton",
        ".soundActions button.playButton",
        '.soundActions button[aria-label^="Play"]',
        ".soundActions a.playButton",
    ];
    function getPagePlayButton(expectedUrl = null) {
        const targetUrl = expectedUrl || location.href;
        if (expectedUrl) {
            const matchingLinks = Array.from(document.querySelectorAll("a[href]"))
                .filter((link) => urlsRoughlyMatch(link.href, targetUrl))
                .slice(0, 12);
            for (const link of matchingLinks) {
                const container = link.closest(".listenEngagement, .fullHero, .soundActions, .trackItem, li, article, section, div") || link.parentElement;
                const playBtn = container?.querySelector("a.playButton, a[class*='playButton'], a[class*='sc-button-play'], a[role='button'][title^='Play'], a[role='button'][aria-label^='Play'], button.playButton, button[class*='playButton'], button[class*='sc-button-play'], button[aria-label^='Play'], button[title^='Play']") || null;
                if (isValidPagePlayButton(playBtn) && isPlayStartButton(playBtn))
                    return playBtn;
            }
        }
        for (const sel of LEGACY_PLAY_BUTTON_SELECTORS) {
            const btn = document.querySelector(sel);
            if (isValidPagePlayButton(btn) && isPlayStartButton(btn))
                return btn;
        }
        return null;
    }
    function getPageTransportButton(expectedUrl = null, expectedTitle = null) {
        if (!expectedUrl || urlsRoughlyMatch(location.href, expectedUrl)) {
            const modernButton = getModernTrackPageButton(expectedTitle);
            if (modernButton)
                return modernButton;
        }
        return getPagePlayButton(expectedUrl);
    }
    function waitForExpectedPageReady(targetUrl, expectedTitle = null, timeoutMs = 5000, token = activeNavigationToken) {
        const startedAt = Date.now();
        return new Promise((resolve) => {
            const tick = () => {
                if (token !== activeNavigationToken) {
                    resolve(false);
                    return;
                }
                const pageMatches = urlsRoughlyMatch(location.href, targetUrl);
                const footerTrackHref = getCurrentTrackHref();
                if (pageMatches && (getPageTransportButton(targetUrl, expectedTitle) || (!!footerTrackHref && urlsRoughlyMatch(footerTrackHref, targetUrl)))) {
                    resolve(true);
                    return;
                }
                if (Date.now() - startedAt > timeoutMs) {
                    resolve(false);
                    return;
                }
                setTimeout(tick, 100);
            };
            tick();
        });
    }
    function dispatchNativeClick(action, detail = null) {
        try {
            window.dispatchEvent(new CustomEvent(action, { detail }));
            return true;
        }
        catch {
            return false;
        }
    }
    function requestExpectedPagePlay(expectedUrl, source, expectedTitle = null) {
        state.lastAdvanceKickAt = Date.now();
        const candidate = getPageTransportButton(expectedUrl, expectedTitle);
        const pageBtn = isPlayStartButton(candidate) ? candidate : null;
        const nativeRequested = dispatchNativeClick("SC_SHUFFLE_PAGE_PLAY", { url: expectedUrl, title: expectedTitle });
        log(`${source}: requested page play for expected track`, { expectedUrl, hasPageButton: !!pageBtn, nativeRequested });
        return nativeRequested || !!pageBtn;
    }
    // Listen for MAIN-world PlayManager confirmations and native track-end interceptions (including 0:00 seeks)
    window.addEventListener?.("SC_SHUFFLE_PAGE_PLAY_RESULT", (event) => {
        const detail = event.detail;
        if (!detail?.url)
            return;
        if (detail.ok && detail.method === "soundcloud-play-manager" && state.pendingExpectedUrl && urlsRoughlyMatch(detail.url, state.pendingExpectedUrl)) {
            state.pendingAdvanceUntil = 0;
            state.pendingAdvanceUrl = null;
            state.pendingExpectedUrl = null;
            state.pendingExpectedTitle = null;
            log("MAIN-world PlayManager confirmed playback", detail);
        }
    });
    window.addEventListener?.("SC_SHUFFLE_NATIVE_TRACK_ENDED", (event) => {
        const detail = event.detail;
        if (!shuffleRuntime.isShuffling)
            return;
        reportTrackFinished(`native:${detail?.reason || "ended"}`);
    });
    async function navigateAndPlay(url, expectedTitle = null) {
        const token = ++activeNavigationToken;
        state.pendingAdvanceUntil = Math.max(state.pendingAdvanceUntil || 0, Date.now() + 6000);
        state.pendingExpectedUrl = url;
        state.pendingExpectedTitle = expectedTitle;
        const currentAudio = getAudioEl();
        const currentFooterTrackHref = getCurrentTrackHref();
        if (currentAudio && currentAudio.paused === false && currentFooterTrackHref && !urlsRoughlyMatch(currentFooterTrackHref, url)) {
            try {
                currentAudio.pause();
            }
            catch { }
        }
        window.dispatchEvent(new CustomEvent("SC_SHUFFLE_NAVIGATE", { detail: url }));
        const pageReady = await waitForExpectedPageReady(url, expectedTitle, 5000, token);
        if (token !== activeNavigationToken)
            return false;
        if (!pageReady) {
            if (urlsRoughlyMatch(location.href, url)) {
                requestExpectedPagePlay(url, "NAVIGATE_AND_PLAY_LATE_DOM", expectedTitle);
                void ensurePlayingWithRetry(url, { attempts: 14, intervalMs: 450, expectedTitle, token });
                return true;
            }
            return false;
        }
        const footerTrackHref = getCurrentTrackHref();
        const footerBtn = getPlayButton();
        const footerPlayLabel = `${footerBtn?.getAttribute("aria-label") || ""} ${footerBtn?.getAttribute("title") || ""}`.toLowerCase();
        const playerOnExpected = !!footerTrackHref && urlsRoughlyMatch(footerTrackHref, url);
        const pagePlaying = isPlaying(getPageTransportButton(url, expectedTitle));
        if (pagePlaying === true) {
            log("NAVIGATE_AND_PLAY: new page player already reports playback", { url });
        }
        else if (playerOnExpected && footerBtn && footerPlayLabel.includes("play current")) {
            state.lastAdvanceKickAt = Date.now();
            if (!dispatchNativeClick("SC_SHUFFLE_PLAY_CURRENT"))
                footerBtn.click();
        }
        else {
            requestExpectedPagePlay(url, "NAVIGATE_AND_PLAY", expectedTitle);
        }
        void ensurePlayingWithRetry(url, { attempts: 14, intervalMs: 450, expectedTitle, token });
        return true;
    }
    chrome.runtime.onMessage.addListener((req, _sender, sendResponse) => {
        if (req?.action === "GET_CURRENT_CONTEXT") {
            sendResponse({ url: window.location.href });
            return false;
        }
        if (req?.action === "SC_SHUFFLE_STATE") {
            updateRuntimeFromStatus(req);
            sendResponse?.({ ok: true });
            return false;
        }
        if (req?.action === "SC_SHUFFLE_PROGRESS") {
            if (req.progress?.message)
                showToast(req.progress.message);
            sendResponse?.({ ok: true });
            return false;
        }
        if (req?.action === "NAVIGATE_AND_PLAY" && typeof req.url === "string") {
            navigateAndPlay(req.url, req.title || null)
                .then((ok) => sendResponse({ ok }))
                .catch((e) => sendResponse({ ok: false, error: errorMessage(e) }));
            return true;
        }
        if (req?.action === "ENSURE_PLAYING") {
            const token = ++activeNavigationToken;
            ensurePlayingWithRetry(req.url, { attempts: 14, intervalMs: 450, expectedTitle: req.title || null, token })
                .then((ok) => sendResponse({ ok }))
                .catch((e) => sendResponse({ ok: false, error: errorMessage(e) }));
            return true;
        }
        return false;
    });
    function ensurePlayingOnce(expectedUrl, expectedTitle = null) {
        const now = Date.now();
        const audio = getAudioEl();
        const audioPaused = audio ? audio.paused === true : null;
        const footerTrackHref = getCurrentTrackHref();
        const footerBtn = getPlayButton();
        const pageMatches = expectedUrl ? urlsRoughlyMatch(location.href, expectedUrl) : false;
        const pagePlaying = isPlaying(getPageTransportButton(expectedUrl || null, expectedTitle));
        const playerOnExpected = !!expectedUrl && !!footerTrackHref && urlsRoughlyMatch(footerTrackHref, expectedUrl);
        if (expectedUrl) {
            if (pageMatches && pagePlaying === true)
                return true;
            if (playerOnExpected && ((audio && audio.paused === false) || isPlaying(footerBtn) === true))
                return true;
        }
        else if (audio && audio.paused === false) {
            return true;
        }
        const canKick = now - ensurePlayingLastKickAt > 1200;
        if (expectedUrl && pageMatches && !playerOnExpected && canKick) {
            ensurePlayingLastKickAt = now;
            requestExpectedPagePlay(expectedUrl, "ENSURE_PLAYING", expectedTitle);
            return false;
        }
        if ((playerOnExpected || !expectedUrl) && (audioPaused === true || audioPaused === null) && canKick) {
            const playingByAria = isPlaying(footerBtn);
            if (footerBtn && (audioPaused === true || (audioPaused === null && (playingByAria === false || playingByAria === null)))) {
                ensurePlayingLastKickAt = now;
                footerBtn.click();
                return false;
            }
            if (audio && audio.paused === true) {
                ensurePlayingLastKickAt = now;
                audio.play?.().catch?.(() => { });
                return false;
            }
        }
        return false;
    }
    function ensurePlayingWithRetry(expectedUrl, options = {}) {
        const attempts = typeof options.attempts === "number" && Number.isFinite(options.attempts) ? Math.max(1, options.attempts) : 20;
        const intervalMs = typeof options.intervalMs === "number" && Number.isFinite(options.intervalMs) ? Math.max(50, options.intervalMs) : 500;
        const token = options.token ?? activeNavigationToken;
        return new Promise((resolve) => {
            let attemptsLeft = attempts;
            const tick = () => {
                if (token !== activeNavigationToken) {
                    resolve(false);
                    return;
                }
                if (ensurePlayingOnce(expectedUrl, options.expectedTitle || null)) {
                    resolve(true);
                    return;
                }
                attemptsLeft -= 1;
                if (attemptsLeft <= 0) {
                    resolve(false);
                    return;
                }
                setTimeout(tick, intervalMs);
            };
            tick();
        });
    }
    const state = {
        lastUrl: location.href,
        lastTrackHref: null,
        lastAudioSrc: null,
        endedReported: false,
        lastProgress: 0,
        lastProgressAt: 0,
        nearEndSince: null,
        manualSeekNearEndAt: 0,
        manualSeekHitEdgeAt: 0,
        repeatSkipLoggedAt: 0,
        lastRepeatMode: "off",
        pendingAdvanceUntil: 0,
        pendingAdvanceUrl: null,
        pendingExpectedUrl: null,
        pendingExpectedTitle: null,
        lastAdvanceSuppressionAt: 0,
        lastAdvanceKickAt: 0,
        boundAudioEl: null,
        boundAudioOnEnded: null,
    };
    function reportTrackFinished(reason, extra = null) {
        if (!shuffleRuntime.isShuffling || state.endedReported)
            return;
        const repeatState = getNativeRepeatState();
        if (repeatState.mode === "one" || repeatState.mode === "on") {
            const now = Date.now();
            if (now - state.repeatSkipLoggedAt > 1500 || state.lastRepeatMode !== repeatState.mode) {
                log("Suppress TRACK_FINISHED because native repeat is enabled", { reason, repeatMode: repeatState.mode });
                state.repeatSkipLoggedAt = now;
                state.lastRepeatMode = repeatState.mode;
            }
            return;
        }
        state.lastRepeatMode = repeatState.mode;
        state.endedReported = true;
        state.pendingAdvanceUntil = Date.now() + 6000;
        state.pendingAdvanceUrl = location.href;
        state.pendingExpectedUrl = null;
        state.pendingExpectedTitle = null;
        log(`Track end reported via ${reason}`, extra || "");
        sendToBackground({ type: "TRACK_FINISHED" });
    }
    function suppressUnexpectedPlaybackWhileAdvancing() {
        if (!shuffleRuntime.isShuffling || !state.pendingAdvanceUntil)
            return;
        const now = Date.now();
        if (now > state.pendingAdvanceUntil) {
            state.pendingAdvanceUntil = 0;
            state.pendingAdvanceUrl = null;
            state.pendingExpectedUrl = null;
            state.pendingExpectedTitle = null;
            return;
        }
        const footerTrackHref = getCurrentTrackHref();
        const expectedModernPagePlaying = !!state.pendingExpectedUrl &&
            urlsRoughlyMatch(location.href, state.pendingExpectedUrl) &&
            isPlaying(getModernTrackPageButton(state.pendingExpectedTitle)) === true;
        if (expectedModernPagePlaying || (state.pendingExpectedUrl && footerTrackHref && urlsRoughlyMatch(footerTrackHref, state.pendingExpectedUrl))) {
            state.pendingAdvanceUntil = 0;
            state.pendingAdvanceUrl = null;
            state.pendingExpectedUrl = null;
            state.pendingExpectedTitle = null;
            return;
        }
        if (state.pendingExpectedUrl && urlsRoughlyMatch(location.href, state.pendingExpectedUrl) && now - state.lastAdvanceKickAt > 450) {
            requestExpectedPagePlay(state.pendingExpectedUrl, "ADVANCE_SUPPRESSION", state.pendingExpectedTitle);
        }
        if (now - state.lastAdvanceSuppressionAt < 250)
            return;
        const footerBtn = getPlayButton();
        const audio = getAudioEl();
        const shouldClickFooter = !!footerBtn && isPlaying(footerBtn) === true;
        const shouldPauseAudio = !!audio && audio.paused !== true;
        if (!shouldClickFooter && !shouldPauseAudio)
            return;
        state.lastAdvanceSuppressionAt = now;
        if (shouldClickFooter)
            footerBtn.click();
        if (shouldPauseAudio) {
            try {
                audio.pause();
            }
            catch { }
        }
    }
    function parseTimeToSeconds(text) {
        if (!text)
            return null;
        const parts = String(text).trim().split(":").map((p) => p.trim());
        if (!parts.length || parts.some((p) => p === "" || Number.isNaN(Number(p))))
            return null;
        const nums = parts.map(Number);
        if (nums.length === 2)
            return nums[0] * 60 + nums[1];
        if (nums.length === 3)
            return nums[0] * 3600 + nums[1] * 60 + nums[2];
        return null;
    }
    function getCurrentTrackHref() {
        const link = document.querySelector("a.playbackSoundBadge__titleLink") ||
            document.querySelector('a[href*="soundcloud.com"][class*="playbackSoundBadge__titleLink"]') ||
            document.querySelector('.playControls a[class*="titleLink"][href]');
        return link?.href || null;
    }
    const getAudioEl = () => document.querySelector("audio");
    function getPlayButton() {
        return (document.querySelector('button[aria-label][class*="playControl"]') ||
            document.querySelector("button.playControl[aria-label]") ||
            document.querySelector('.playControls button[aria-label^="Play"], .playControls button[aria-label^="Pause"]') ||
            document.querySelector('button[aria-label^="Play"], button[aria-label^="Pause"]'));
    }
    function getRepeatButton() {
        const selectors = [
            ".playControls button.repeatControl",
            '.playControls button[class*="repeatControl"]',
            '.playControls button[aria-label*="Repeat"]',
            '.playControls button[aria-label*="repeat"]',
            '.playControls button[title*="Repeat"]',
            '.playControls button[title*="repeat"]',
        ];
        for (const sel of selectors) {
            const btn = document.querySelector(sel);
            if (btn)
                return btn;
        }
        return Array.from(document.querySelectorAll(".playControls button")).find((btn) => {
            const meta = `${btn.getAttribute("aria-label") || ""} ${btn.getAttribute("title") || ""} ${btn.className || ""}`.toLowerCase();
            return meta.includes("repeat");
        }) || null;
    }
    function getNativeRepeatState() {
        const btn = getRepeatButton();
        if (!btn)
            return { enabled: false, mode: "off", reason: "missing-button" };
        const label = `${btn.getAttribute("aria-label") || ""} ${btn.getAttribute("title") || ""}`.toLowerCase();
        const cls = String(btn.className || "").toLowerCase();
        const isPressed = btn.getAttribute("aria-pressed") === "true";
        const isExplicitOff = label.includes("enable repeat") || label.includes("turn on repeat") || label.includes("repeat off");
        const isExplicitOn = label.includes("disable repeat") || label.includes("turn off repeat") || label.includes("repeat on") ||
            label.includes("repeat all") || label.includes("repeat one") || label.includes("repeat track");
        const activeByClass = cls.includes("sc-button-selected") || cls.includes("m-active") || cls.includes("is-active") ||
            cls.includes("repeatcontrol--active") || cls.includes("repeatcontrol--one") || cls.includes("m-one");
        const enabled = isExplicitOff ? false : (isExplicitOn || isPressed || activeByClass);
        const isOne = label.includes("repeat one") || label.includes("repeat track") || cls.includes("repeatcontrol--one") || cls.includes("m-one");
        const isAll = label.includes("repeat all") || cls.includes("repeatcontrol--all") || cls.includes("m-all");
        const mode = !enabled ? "off" : isOne ? "one" : isAll ? "all" : "on";
        return { enabled, mode, reason: "button-detected" };
    }
    function readProgress() {
        const audio = getAudioEl();
        if (audio && Number.isFinite(audio.duration) && audio.duration > 0 && Number.isFinite(audio.currentTime)) {
            return audio.currentTime / audio.duration;
        }
        const elapsedSec = parseTimeToSeconds(document.querySelector(".playbackTimeline__timePassed")?.textContent ||
            document.querySelector('[class*="playbackTimeline__timePassed"]')?.textContent);
        const durationSec = parseTimeToSeconds(document.querySelector(".playbackTimeline__duration")?.textContent ||
            document.querySelector('[class*="playbackTimeline__duration"]')?.textContent);
        if (elapsedSec !== null && durationSec !== null && durationSec > 0)
            return elapsedSec / durationSec;
        const progressEl = document.querySelector('[role="progressbar"].playbackTimeline__progressBar') ||
            document.querySelector(".playbackTimeline__progressBar") ||
            document.querySelector('[role="progressbar"]');
        if (progressEl) {
            const now = parseFloat(progressEl.getAttribute("aria-valuenow") || "");
            const max = parseFloat(progressEl.getAttribute("aria-valuemax") || "");
            if (!Number.isNaN(now) && !Number.isNaN(max) && max > 0)
                return now / max;
            const width = progressEl.style?.width;
            if (width?.includes("%"))
                return parseFloat(width.replace("%", "")) / 100;
        }
        return null;
    }
    function isPlaying(btn) {
        if (!btn)
            return null;
        const aria = (btn.getAttribute("aria-label") || "").toLowerCase();
        if (aria.includes("pause"))
            return true;
        if (aria.includes("play"))
            return false;
        return null;
    }
    function getTimelineElement(target) {
        if (!(target instanceof Element))
            return null;
        const matched = target.closest(".playbackTimeline, [class*='playbackTimeline'], [class*='Timeline'], [role='progressbar'], [role='slider'], .waveform, [class*='waveform'], [class*='Waveform'], [class*='scrubber'], [class*='Scrubber']");
        if (matched)
            return matched;
        if (target.tagName?.toUpperCase() === "CANVAS" && target.closest(".sound, .fullHero, .playControls, main")) {
            return target;
        }
        return null;
    }
    function computePointerProgressRatio(event, timelineEl) {
        const clientX = typeof event.clientX === "number"
            ? event.clientX
            : typeof event.changedTouches?.[0]?.clientX === "number"
                ? event.changedTouches[0].clientX
                : null;
        if (clientX === null)
            return null;
        const rect = timelineEl.getBoundingClientRect?.();
        if (!rect || !Number.isFinite(rect.width) || rect.width <= 0)
            return null;
        return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    }
    function scheduleManualSeekEndCheck(source, edgeRatio = null) {
        if (!shuffleRuntime.isShuffling)
            return;
        const now = Date.now();
        state.manualSeekNearEndAt = now;
        if (edgeRatio !== null && edgeRatio >= 0.94) {
            state.manualSeekHitEdgeAt = now;
            try {
                window.dispatchEvent(new CustomEvent("SC_SHUFFLE_MANUAL_SEEK_END"));
            }
            catch { }
        }
        const baselineHref = getCurrentTrackHref();
        const baselineUrl = location.href;
        const baselineAudio = getAudioEl();
        const baselineSrc = baselineAudio?.currentSrc || baselineAudio?.src || null;
        const delays = [0, 20, 60, 120, 200, 320, 480, 680];
        let step = 0;
        const tick = () => {
            if (!shuffleRuntime.isShuffling || state.endedReported)
                return;
            const progress = readProgress();
            const audio = getAudioEl();
            const audioTime = audio && Number.isFinite(audio.currentTime) ? audio.currentTime : null;
            const audioDuration = audio && Number.isFinite(audio.duration) ? audio.duration : null;
            const remainingSec = audioTime !== null && audioDuration !== null && audioDuration > 0 ? audioDuration - audioTime : null;
            const isHardEnd = audio?.ended === true ||
                (progress !== null && progress >= 0.995) ||
                (remainingSec !== null && remainingSec <= 0.25);
            const currentHref = getCurrentTrackHref();
            const currentSrc = audio?.currentSrc || audio?.src || null;
            const trackJumpedImmediately = (!!baselineHref && !!currentHref && currentHref !== baselineHref) ||
                (location.href !== baselineUrl) ||
                (!!baselineSrc && !!currentSrc && currentSrc !== baselineSrc);
            const resetToStartAfterEdgeSeek = edgeRatio !== null && edgeRatio >= 0.95 && progress !== null && progress <= 0.05;
            if (isHardEnd || trackJumpedImmediately || resetToStartAfterEdgeSeek) {
                const reason = isHardEnd
                    ? `manual-seek:${source}`
                    : trackJumpedImmediately
                        ? `manual-seek-jump:${source}`
                        : `manual-seek-edge-reset:${source}`;
                reportTrackFinished(reason, { progress, remainingSec, edgeRatio });
                suppressUnexpectedPlaybackWhileAdvancing();
                return;
            }
            step += 1;
            if (step >= delays.length)
                return;
            setTimeout(tick, delays[step]);
        };
        tick();
    }
    function evaluateEnd(source) {
        if (!shuffleRuntime.isShuffling)
            return;
        const now = Date.now();
        const prevProgressSnapshot = state.lastProgress;
        const prevProgressAtSnapshot = state.lastProgressAt;
        const prevEndedReportedSnapshot = state.endedReported;
        const currentUrl = location.href;
        const currentTrackHref = getCurrentTrackHref();
        const audio = getAudioEl();
        const currentAudioSrc = audio?.currentSrc || audio?.src || null;
        const audioTime = audio && Number.isFinite(audio.currentTime) ? audio.currentTime : null;
        const audioDuration = audio && Number.isFinite(audio.duration) ? audio.duration : null;
        const audioSrcChangedLooksLikeNewTrack = currentAudioSrc && currentAudioSrc !== state.lastAudioSrc && (audioTime === null || audioTime < 5);
        const trackChanged = currentUrl !== state.lastUrl ||
            (currentTrackHref && currentTrackHref !== state.lastTrackHref) ||
            audioSrcChangedLooksLikeNewTrack;
        if (trackChanged) {
            const likelyNaturalAdvance = !prevEndedReportedSnapshot && prevProgressSnapshot >= 0.9 && prevProgressAtSnapshot > 0 && now - prevProgressAtSnapshot < 15000;
            const likelyManualSeekAdvance = !prevEndedReportedSnapshot && state.manualSeekNearEndAt > 0 && now - state.manualSeekNearEndAt < 4500;
            let justReportedTrackEnd = false;
            if (likelyNaturalAdvance || likelyManualSeekAdvance) {
                log("Track changed after near-end; enforcing shuffle advance");
                reportTrackFinished("track-changed-after-near-end");
                justReportedTrackEnd = state.endedReported;
            }
            const expectedAdvanceReached = !!state.pendingExpectedUrl &&
                ((currentTrackHref && urlsRoughlyMatch(currentTrackHref, state.pendingExpectedUrl)) ||
                    (urlsRoughlyMatch(currentUrl, state.pendingExpectedUrl) && isPlaying(getModernTrackPageButton(state.pendingExpectedTitle)) === true));
            const unexpectedTrackWhilePending = !!state.pendingExpectedUrl && !expectedAdvanceReached;
            state.lastUrl = currentUrl;
            state.lastTrackHref = currentTrackHref;
            state.lastAudioSrc = currentAudioSrc;
            state.lastProgress = 0;
            state.lastProgressAt = 0;
            state.nearEndSince = null;
            state.manualSeekNearEndAt = 0;
            state.manualSeekHitEdgeAt = 0;
            if (justReportedTrackEnd) {
                // Keep endedReported & pendingAdvanceUntil intact so we suppress SoundCloud's native next track
                suppressUnexpectedPlaybackWhileAdvancing();
            }
            else if (unexpectedTrackWhilePending) {
                state.pendingAdvanceUntil = Math.max(state.pendingAdvanceUntil, Date.now() + 3000);
                suppressUnexpectedPlaybackWhileAdvancing();
            }
            else {
                state.endedReported = false;
                state.pendingAdvanceUntil = 0;
                state.pendingAdvanceUrl = null;
                state.pendingExpectedUrl = null;
                state.pendingExpectedTitle = null;
            }
        }
        const btn = getPlayButton();
        const playing = isPlaying(btn);
        const progress = readProgress();
        const audioEnded = !!audio && audio.ended === true;
        const prevProgress = state.lastProgress;
        const prevProgressAt = state.lastProgressAt;
        if (progress !== null) {
            state.lastProgress = progress;
            state.lastProgressAt = now;
        }
        const endedByAudioTime = audioTime !== null && audioDuration !== null && audioDuration > 0 && audioTime > 1 && audioDuration - audioTime <= 0.35 && playing !== true;
        const nearEnd = progress !== null && progress >= 0.97;
        if (nearEnd && state.nearEndSince === null)
            state.nearEndSince = Date.now();
        if (!nearEnd)
            state.nearEndSince = null;
        const endedByAria = playing === false && nearEnd;
        const endedByStall = state.nearEndSince !== null && Date.now() - state.nearEndSince > 4000 && playing !== true;
        const endedByProgressReset = progress !== null && prevProgress >= 0.9 && progress <= 0.05 && playing !== true;
        const endedByEdgeSeekReset = progress !== null && progress <= 0.05 && state.manualSeekHitEdgeAt > 0 && now - state.manualSeekHitEdgeAt < 2500;
        const endedByNoProgressUpdates = playing === false && prevProgress >= 0.9 && prevProgressAt > 0 && now - prevProgressAt > 8000;
        const remainingSec = audioTime !== null && audioDuration !== null && audioDuration > 0 && audioTime > 1 ? audioDuration - audioTime : null;
        const endedPreemptivelyByNearEnd = !state.endedReported &&
            playing === true &&
            ((remainingSec !== null && remainingSec <= 0.22) ||
                (progress !== null && progress >= 0.997 && state.nearEndSince !== null && Date.now() - state.nearEndSince > 700));
        if (endedPreemptivelyByNearEnd) {
            reportTrackFinished(`preemptive:${source}`, { progress, remainingSec });
            return;
        }
        if ((audioEnded || endedByAudioTime || endedByAria || endedByStall || endedByProgressReset || endedByEdgeSeekReset || endedByNoProgressUpdates) &&
            !state.endedReported) {
            reportTrackFinished(`detector:${source}`, { progress, playing });
        }
    }
    function unbindAudioEndListener() {
        if (!state.boundAudioEl || !state.boundAudioOnEnded)
            return;
        try {
            state.boundAudioEl.removeEventListener("ended", state.boundAudioOnEnded, true);
        }
        catch { }
        state.boundAudioEl = null;
        state.boundAudioOnEnded = null;
    }
    function bindAudioEndListener() {
        if (!shuffleRuntime.isShuffling)
            return;
        const audio = getAudioEl();
        if (!audio || audio === state.boundAudioEl)
            return;
        unbindAudioEndListener();
        state.boundAudioEl = audio;
        state.boundAudioOnEnded = onAudioEnded;
        audio.addEventListener("ended", state.boundAudioOnEnded, true);
    }
    function onAudioEnded() {
        if (!shuffleRuntime.isShuffling)
            return;
        reportTrackFinished("audio.ended");
    }
    function bindTimelineEndSeekWatcher() {
        if (timelineEndSeekWatcherBound)
            return;
        timelineEndSeekWatcherBound = true;
        const onSeekStart = (event) => {
            if (!shuffleRuntime.isShuffling)
                return;
            const timelineEl = getTimelineElement(event.target);
            if (!timelineEl)
                return;
            syncMainWorldState();
            const ratio = computePointerProgressRatio(event, timelineEl);
            state.manualSeekNearEndAt = Date.now();
            if (ratio !== null && ratio >= 0.94) {
                state.manualSeekHitEdgeAt = Date.now();
                try {
                    window.dispatchEvent(new CustomEvent("SC_SHUFFLE_MANUAL_SEEK_END"));
                }
                catch { }
            }
        };
        const onSeekEnd = (event) => {
            if (!shuffleRuntime.isShuffling)
                return;
            const timelineEl = getTimelineElement(event.target);
            if (!timelineEl)
                return;
            syncMainWorldState();
            scheduleManualSeekEndCheck(event.type, computePointerProgressRatio(event, timelineEl));
        };
        document.addEventListener("pointerdown", onSeekStart, true);
        document.addEventListener("pointerup", onSeekEnd, true);
        document.addEventListener("mouseup", onSeekEnd, true);
        document.addEventListener("touchend", onSeekEnd, true);
        document.addEventListener("click", onSeekEnd, true);
    }
    function runObserverMaintenance() {
        const now = Date.now();
        if (shuffleRuntime.isShuffling) {
            suppressUnexpectedPlaybackWhileAdvancing();
            if (now - lastObserverEvalAt >= 200) {
                lastObserverEvalAt = now;
                bindAudioEndListener();
                evaluateEnd("observer");
                ensureFooterButtons();
            }
        }
        ensureHeroButtons();
    }
    function scheduleObserverMaintenance() {
        if (observerMaintenanceFrame)
            return;
        observerMaintenanceFrame = window.requestAnimationFrame(() => {
            observerMaintenanceFrame = 0;
            runObserverMaintenance();
        });
    }
    const observer = new MutationObserver(() => {
        scheduleObserverMaintenance();
    });
    function startObservers() {
        const target = document.body || document.documentElement;
        if (!target)
            return;
        observer.observe(target, { childList: true, subtree: true });
    }
    startObservers();
    bindTimelineEndSeekWatcher();
    setInterval(() => {
        ensureGlassStyles();
        if (shuffleRuntime.isShuffling) {
            syncMainWorldState();
            suppressUnexpectedPlaybackWhileAdvancing();
            bindAudioEndListener();
            evaluateEnd("poller");
        }
        ensureFooterButtons();
        ensureHeroButtons();
    }, 1000);
    refreshStatus();
    chrome.storage?.onChanged?.addListener?.((changes, areaName) => {
        if (areaName !== "local")
            return;
        if (Object.prototype.hasOwnProperty.call(changes, DEBUG_STORAGE_KEY)) {
            debugLoggingEnabled = Boolean(changes[DEBUG_STORAGE_KEY]?.newValue);
        }
        if (Object.prototype.hasOwnProperty.call(changes, POSITION_STORAGE_KEY) || Object.prototype.hasOwnProperty.call(changes, STATE_STORAGE_KEY)) {
            refreshStatus();
        }
    });
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible")
            refreshStatus();
    });
    setInterval(() => {
        if (shuffleRuntime.isShuffling)
            refreshStatus();
    }, 15000);
    // -------- UI Injection: footer controls --------
    function createIconButton(id, svg, title, onClick) {
        const btn = document.createElement("button");
        btn.id = id;
        btn.className = "sc-button-icon sc-button-medium sc-shuffle-skip sc-shuffle-footer-btn";
        btn.type = "button";
        btn.innerHTML = svg;
        btn.title = title;
        btn.setAttribute("aria-label", title);
        btn.addEventListener("click", onClick);
        return btn;
    }
    function removeFooterButtons() {
        for (const id of ["sc-shuffle-footer-group", "sc-shuffle-prev", "sc-shuffle-next", "sc-shuffle-stop"]) {
            document.getElementById(id)?.remove?.();
        }
    }
    function ensureFooterButtons() {
        if (!shuffleRuntime.isShuffling) {
            removeFooterButtons();
            return;
        }
        const prevNative = document.querySelector(".skipControl__previous");
        const nextNative = document.querySelector(".skipControl__next");
        const controlsHost = nextNative?.parentNode || prevNative?.parentNode;
        if (!controlsHost || document.getElementById("sc-shuffle-footer-group"))
            return;
        const group = document.createElement("div");
        group.id = "sc-shuffle-footer-group";
        const prevBtn = createIconButton("sc-shuffle-prev", '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M4 3h1v10H4V3zm8 0v10L6 8l6-5z"/></svg>', "Shuffle Prev", () => sendToBackground({ type: "SKIP_PREV" }));
        const stopBtn = createIconButton("sc-shuffle-stop", '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M4 4h8v8H4z"/></svg>', "Stop Shuffle", () => {
            sendToBackgroundWithResult({ type: "STOP_SHUFFLE" }, "Stopping shuffle...");
            updateRuntimeFromStatus({ isShuffling: false });
            refreshStatus();
        });
        stopBtn.classList.add("sc-shuffle-footer-btn--stop");
        const nextBtn = createIconButton("sc-shuffle-next", '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M11 3h1v10h-1V3zM4 3v10l6-5-6-5z"/></svg>', "Shuffle Next", () => sendToBackground({ type: "SKIP_NEXT" }));
        group.appendChild(prevBtn);
        group.appendChild(stopBtn);
        group.appendChild(nextBtn);
        if (nextNative?.nextSibling)
            controlsHost.insertBefore(group, nextNative.nextSibling);
        else
            controlsHost.appendChild(group);
    }
    // -------- UI Injection: hero buttons on likes/playlist pages --------
    const RESERVED_TOP_SLUGS = new Set([
        "you", "feed", "discover", "stream", "home", "search", "upload", "messages",
        "notifications", "settings", "people", "charts", "mobile", "pro", "premium",
        "pages", "tags", "popular", "stations", "jobs", "imprint", "terms-of-use",
        "logout", "signin", "signout", "connect", "activity", "for-artists",
        "artist-plans", "library", "apps", "help", "legal", "community-guidelines",
    ]);
    const isLikelyUsername = (slug) => !!slug && !RESERVED_TOP_SLUGS.has(slug);
    const HERO_SPECS = {
        likes: { id: "sc-shuffle-likes-hero", label: "Shuffle Likes", toast: "Starting likes shuffle...", makeMessage: () => ({ type: "START_SHUFFLE_CONTEXT", mode: "likes", url: window.location.href, tabId: null }) },
        all: { id: "sc-shuffle-all-hero", label: "Shuffle All", toast: "Starting all shuffle...", makeMessage: () => ({ type: "START_SHUFFLE_CONTEXT", mode: "all", url: window.location.href, tabId: null }) },
        reposts: { id: "sc-shuffle-reposts-hero", label: "Shuffle Reposts", toast: "Starting reposts shuffle...", makeMessage: () => ({ type: "START_SHUFFLE_CONTEXT", mode: "reposts", url: window.location.href, tabId: null }) },
        tracks: { id: "sc-shuffle-tracks-hero", label: "Shuffle Tracks", toast: "Starting tracks shuffle...", makeMessage: () => ({ type: "START_SHUFFLE_CONTEXT", mode: "tracks", url: window.location.href, tabId: null }) },
        playlists: { id: "sc-shuffle-playlists-hero", label: "Shuffle Playlists", toast: "Collecting playlists...", makeMessage: () => ({ type: "START_SHUFFLE_PLAYLISTS", tabId: null, url: window.location.href }) },
        playlist: { id: "sc-shuffle-playlist-hero", label: "Shuffle Playlist", toast: "Starting playlist shuffle...", makeMessage: () => ({ type: "START_SHUFFLE_PLAYLIST", tabId: null, url: window.location.href }) },
    };
    const HERO_BUTTON_IDS = Object.values(HERO_SPECS).map((s) => s.id);
    function removeStaleHeroButtons(keepId) {
        for (const id of HERO_BUTTON_IDS) {
            if (id !== keepId)
                document.getElementById(id)?.remove?.();
        }
        const fallback = document.getElementById("sc-shuffle-fallback-actions");
        if (fallback && !fallback.querySelector(`#${HERO_BUTTON_IDS.join(", #")}`))
            fallback.remove();
    }
    function getHeroActionsContainer() {
        return (document.querySelector(".fullHero__actions, .listenEngagement__actions, .soundActions__actions, .audibleEditForm__buttons, .profileHeaderInfo__actions, .userInfoBar__buttons, .userInfoBar__actions") ||
            null);
    }
    function getShareButton() {
        const btn = document.querySelector('button.sc-button-share, button[aria-label="Share"], button[title="Share"]');
        if (!btn || btn.closest("li, .sound, .soundList__item, .searchList__item, .trackItem, .playControls"))
            return null;
        return btn;
    }
    function ensureFallbackActionsContainer() {
        let el = document.getElementById("sc-shuffle-fallback-actions");
        if (el)
            return el;
        el = document.createElement("div");
        el.id = "sc-shuffle-fallback-actions";
        document.body.appendChild(el);
        return el;
    }
    function resolveHeroSpecKey() {
        const parts = (location.pathname || "").toLowerCase().split("/").filter(Boolean);
        const first = parts[0] || "";
        const isYou = first === "you";
        const ownerLike = isYou || isLikelyUsername(first);
        if (ownerLike && parts.length === 2 && parts[1] === "likes")
            return "likes";
        if (ownerLike && parts.length === 2 && parts[1] === "reposts")
            return "reposts";
        if (ownerLike && parts.length === 2 && parts[1] === "tracks")
            return "tracks";
        if (ownerLike && parts.length === 2 && parts[1] === "sets")
            return "playlists";
        if (!isYou && isLikelyUsername(first) && parts.length >= 3 && parts[1] === "sets")
            return "playlist";
        if (!isYou && isLikelyUsername(first) && parts.length === 1)
            return "all";
        return null;
    }
    function ensureHeroButtons() {
        const path = (location.pathname || "").toLowerCase();
        const key = resolveHeroSpecKey();
        const spec = key ? HERO_SPECS[key] : null;
        if (path === lastHeroCheckPathname) {
            if (!spec && !document.getElementById("sc-shuffle-fallback-actions"))
                return;
            if (spec && document.getElementById(spec.id))
                return;
        }
        lastHeroCheckPathname = path;
        removeStaleHeroButtons(spec?.id || null);
        if (!spec || document.getElementById(spec.id))
            return;
        const shareBtn = key === "likes" ? getShareButton() : null;
        const container = shareBtn?.parentElement || getHeroActionsContainer() || ensureFallbackActionsContainer();
        const btn = document.createElement("button");
        btn.id = spec.id;
        btn.className = "sc-button sc-button-medium sc-shuffle-glass";
        btn.type = "button";
        btn.textContent = spec.label;
        btn.style.marginLeft = "10px";
        btn.addEventListener("click", () => sendToBackgroundWithResult(spec.makeMessage(), spec.toast));
        if (shareBtn?.parentElement)
            shareBtn.parentElement.insertBefore(btn, shareBtn);
        else
            container.appendChild(btn);
    }
})();
