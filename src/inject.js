"use strict";
// Native-context helper; runs in MAIN world to drive SoundCloud's player/router natively
(function () {
    const pageGlobal = window;
    if (pageGlobal.__SC_SHUFFLE_INJECT_LOADED__)
        return;
    pageGlobal.__SC_SHUFFLE_INJECT_LOADED__ = true;
    const log = (...args) => {
        if (pageGlobal.__SC_SHUFFLE_DEBUG__)
            console.log("[SC True Shuffle][inject]", ...args);
    };
    let cachedWebpackRuntime = null;
    let cachedPlaybackParts = null;
    let nativePlayGeneration = 0;
    let nativePlayInFlight = null;
    let shuffleActive = false;
    let nativeRepeatOne = false;
    let ownPlaySourceDepth = 0;
    let lastFinishSignalAt = 0;
    let lastNativeEndedEmitAt = 0;
    const hookedManagers = new WeakSet();
    const hookedMediaElements = new WeakSet();
    function emitNativeTrackEnded(reason) {
        lastFinishSignalAt = Date.now();
        if (!shuffleActive || nativeRepeatOne)
            return;
        const now = Date.now();
        if (now - lastNativeEndedEmitAt < 400)
            return;
        lastNativeEndedEmitAt = now;
        log("Native track end intercepted", reason);
        window.dispatchEvent(new CustomEvent("SC_SHUFFLE_NATIVE_TRACK_ENDED", { detail: { reason } }));
    }
    function installMediaElementHook() {
        if (typeof HTMLMediaElement === "undefined" || !HTMLMediaElement.prototype?.play)
            return;
        const proto = HTMLMediaElement.prototype;
        if (proto.__scShuffleHooked)
            return;
        proto.__scShuffleHooked = true;
        const originalPlay = proto.play;
        proto.play = function (...args) {
            if (!hookedMediaElements.has(this)) {
                hookedMediaElements.add(this);
                this.addEventListener("ended", () => {
                    emitNativeTrackEnded("media-ended");
                }, { passive: true });
                this.addEventListener("seeked", () => {
                    if (!shuffleActive || nativeRepeatOne)
                        return;
                    const dur = this.duration;
                    const cur = this.currentTime;
                    if (this.ended || (Number.isFinite(dur) && dur > 0 && Number.isFinite(cur) && dur - cur <= 0.35)) {
                        emitNativeTrackEnded("media-seeked-end");
                    }
                }, { passive: true });
            }
            return originalPlay.apply(this, args);
        };
    }
    function attachPlayManagerHooks(manager) {
        if (hookedManagers.has(manager))
            return;
        hookedManagers.add(manager);
        try {
            if (typeof manager.on === "function") {
                manager.on("finish", () => emitNativeTrackEnded("play-manager-finish"));
                manager.on("audio:finish", () => emitNativeTrackEnded("play-manager-audio-finish"));
            }
        }
        catch { }
        const wrapNextMethod = (key) => {
            const original = manager[key];
            if (typeof original !== "function")
                return;
            manager[key] = function (...args) {
                if (shuffleActive && !nativeRepeatOne && ownPlaySourceDepth === 0) {
                    emitNativeTrackEnded(`play-manager-${key}`);
                    return undefined;
                }
                return original.apply(this, args);
            };
        };
        wrapNextMethod("playNext");
        wrapNextMethod("next");
        const originalPlaySource = manager.playSource;
        if (typeof originalPlaySource === "function") {
            manager.playSource = function (source, sound, context, options) {
                if (shuffleActive && !nativeRepeatOne && ownPlaySourceDepth === 0) {
                    const opt = options;
                    const ctx = context;
                    const isAutomatic = opt?.userInitiated === false ||
                        opt?.autoplay === true ||
                        ctx?.autoplay === true ||
                        (opt?.userInitiated !== true && Date.now() - lastFinishSignalAt < 2500);
                    if (isAutomatic) {
                        try {
                            manager.pause?.();
                        }
                        catch { }
                        emitNativeTrackEnded("play-manager-autoplay");
                        return undefined;
                    }
                }
                return originalPlaySource.call(this, source, sound, context, options);
            };
        }
        log("Attached native PlayManager hooks");
    }
    installMediaElementHook();
    function urlsRoughlyMatch(a, b) {
        try {
            const ua = new URL(a, window.location.origin);
            const ub = new URL(b, window.location.origin);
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
    function clickRouterLink(permalink) {
        const link = Array.from(document.querySelectorAll("a[href]")).find((anchor) => urlsRoughlyMatch(anchor.href, permalink));
        if (!link)
            return false;
        try {
            link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, view: window }));
            log("router link click navigation", permalink);
            return true;
        }
        catch (e) {
            log("router link click failed", e);
            return false;
        }
    }
    function invokeReactClick(element) {
        const propsKey = Object.getOwnPropertyNames(element).find((key) => key.startsWith("__reactProps$"));
        const record = element;
        let onClick = (propsKey ? record[propsKey] : null)?.onClick;
        if (typeof onClick !== "function") {
            const fiberKey = Object.getOwnPropertyNames(element).find((key) => key.startsWith("__reactFiber$"));
            let fiber = (fiberKey ? record[fiberKey] : null);
            for (let depth = 0; fiber && depth < 8; depth += 1) {
                const candidate = fiber.memoizedProps?.onClick || fiber.pendingProps?.onClick;
                if (typeof candidate === "function") {
                    onClick = candidate;
                    break;
                }
                fiber = fiber.return;
            }
        }
        if (typeof onClick !== "function")
            return false;
        const nativeEvent = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, view: window });
        let defaultPrevented = false;
        let propagationStopped = false;
        const syntheticEvent = {
            bubbles: true,
            button: 0,
            buttons: 0,
            cancelable: true,
            currentTarget: element,
            get defaultPrevented() { return defaultPrevented; },
            detail: 1,
            isDefaultPrevented() { return defaultPrevented; },
            isPropagationStopped() { return propagationStopped; },
            nativeEvent,
            persist() { },
            preventDefault() { defaultPrevented = true; nativeEvent.preventDefault(); },
            stopPropagation() { propagationStopped = true; nativeEvent.stopPropagation(); },
            target: element,
            timeStamp: Date.now(),
            type: "click",
        };
        onClick(syntheticEvent);
        log("invoked React onClick", element.getAttribute("aria-label") || "unknown");
        return true;
    }
    function triggerMouseClick(element, label) {
        if (!element)
            return false;
        try {
            element.focus?.();
            if (invokeReactClick(element))
                return true;
            for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
                element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, view: window }));
            }
            element.click();
            log("mouse click sequence", label || "unknown");
            return true;
        }
        catch (e) {
            log("mouse click sequence failed", label || "unknown", e);
            return false;
        }
    }
    function captureSoundCloudWebpackRuntime() {
        if (cachedWebpackRuntime)
            return cachedWebpackRuntime;
        const legacyChunks = pageGlobal.webpackJsonp;
        if (Array.isArray(legacyChunks)) {
            const capture = { value: null };
            const moduleId = `sc_shuffle_capture_${Date.now()}_${Math.random().toString(36).slice(2)}`;
            try {
                legacyChunks.push([[], { [moduleId]: (_m, _e, req) => { capture.value = req; } }, [[moduleId]]]);
                if (capture.value) {
                    try {
                        delete capture.value.m?.[moduleId];
                        delete capture.value.c?.[moduleId];
                    }
                    catch { }
                    cachedWebpackRuntime = { require: capture.value, legacy: true };
                    return cachedWebpackRuntime;
                }
            }
            catch (error) {
                log("legacy webpack capture failed", error);
            }
        }
        for (const key of Object.keys(pageGlobal)) {
            if (!key.startsWith("webpackChunk"))
                continue;
            const chunks = pageGlobal[key];
            if (!Array.isArray(chunks))
                continue;
            const capture = { value: null };
            try {
                chunks.push([[`sc_shuffle_capture_${Date.now()}_${Math.random().toString(36).slice(2)}`], {}, (req) => { capture.value = req; }]);
                if (capture.value) {
                    cachedWebpackRuntime = { require: capture.value, legacy: false };
                    return cachedWebpackRuntime;
                }
            }
            catch (error) {
                log(`webpack capture failed for ${key}`, error);
            }
        }
        return null;
    }
    function exportCandidates(value) {
        if (!value || (typeof value !== "object" && typeof value !== "function"))
            return [value];
        const defaultExport = value.default;
        return defaultExport && defaultExport !== value ? [value, defaultExport] : [value];
    }
    function findWebpackExport(runtime, legacyModuleIds, predicate) {
        if (runtime.legacy) {
            for (const moduleId of legacyModuleIds) {
                try {
                    for (const candidate of exportCandidates(runtime.require(moduleId))) {
                        if (predicate(candidate))
                            return candidate;
                    }
                }
                catch { }
            }
        }
        for (const moduleRecord of Object.values(runtime.require.c || {})) {
            for (const candidate of exportCandidates(moduleRecord?.exports)) {
                if (predicate(candidate))
                    return candidate;
            }
        }
        return null;
    }
    function isSoundCloudPlayerManager(value) {
        const c = value;
        return !!c &&
            typeof c.playSource === "function" &&
            typeof c.playCurrent === "function" &&
            typeof c.getCurrentSound === "function" &&
            typeof c.isPlaying === "function";
    }
    function isSoundCloudModelConstructor(value) {
        return typeof value === "function" &&
            typeof value.resolve === "function" &&
            value.prototype?.resource_type === "sound";
    }
    function getModelString(model, key) {
        const value = model?.get?.(key);
        return typeof value === "string" ? value : null;
    }
    function currentSoundMatches(manager, targetModel, permalink) {
        const current = manager.getCurrentSound();
        if (!current)
            return false;
        if (targetModel && current === targetModel)
            return true;
        const currentUrn = getModelString(current, "urn");
        const targetUrn = getModelString(targetModel, "urn");
        if (currentUrn && targetUrn && currentUrn === targetUrn)
            return true;
        const currentPermalink = getModelString(current, "permalink_url");
        return !!currentPermalink && urlsRoughlyMatch(currentPermalink, permalink);
    }
    function waitForNativePlayback(manager, targetModel, permalink, generation, timeoutMs = 5000, stableMs = 400) {
        const startedAt = Date.now();
        let playingSince = 0;
        return new Promise((resolve) => {
            const tick = () => {
                if (generation !== nativePlayGeneration) {
                    resolve(false);
                    return;
                }
                let matches = false;
                let playing = false;
                try {
                    matches = currentSoundMatches(manager, targetModel, permalink);
                    playing = manager.isPlaying() === true;
                }
                catch { }
                if (matches && playing) {
                    if (!playingSince)
                        playingSince = Date.now();
                    if (Date.now() - playingSince >= stableMs) {
                        resolve(true);
                        return;
                    }
                }
                else {
                    playingSince = 0;
                }
                if (Date.now() - startedAt >= timeoutMs) {
                    resolve(false);
                    return;
                }
                window.setTimeout(tick, 100);
            };
            tick();
        });
    }
    function resolveSoundCloudTrack(SoundModel, permalink, timeoutMs = 8000) {
        let parsed;
        try {
            parsed = new URL(permalink, window.location.origin);
        }
        catch {
            return Promise.resolve(null);
        }
        const parts = parsed.pathname.split("/").filter(Boolean).map((p) => decodeURIComponent(p));
        if (parts.length < 2 || parts[1] === "sets")
            return Promise.resolve(null);
        const secretToken = parsed.searchParams.get("secret_token") || (parts[2]?.startsWith("s-") ? parts[2] : undefined);
        return new Promise((resolve) => {
            let settled = false;
            const finish = (model) => {
                if (settled)
                    return;
                settled = true;
                window.clearTimeout(timeout);
                resolve(model);
            };
            const timeout = window.setTimeout(() => finish(null), timeoutMs);
            try {
                const deferred = SoundModel.resolve(parts[0], parts[1], secretToken);
                if (typeof deferred?.done === "function") {
                    deferred.done((model) => finish(model || null));
                    deferred.fail?.(() => finish(null));
                    return;
                }
                if (typeof deferred?.then === "function") {
                    deferred.then((model) => finish(model || null), () => finish(null));
                    return;
                }
            }
            catch (error) {
                log("SoundCloud track resolve failed", error);
            }
            finish(null);
        });
    }
    function getNativePlaybackParts() {
        if (cachedPlaybackParts)
            return cachedPlaybackParts;
        const runtime = captureSoundCloudWebpackRuntime();
        if (!runtime)
            return null;
        const manager = findWebpackExport(runtime, [20], isSoundCloudPlayerManager);
        const SoundModel = findWebpackExport(runtime, [27], isSoundCloudModelConstructor);
        if (!manager || !SoundModel)
            return null;
        const layoutModule = findWebpackExport(runtime, [271], (value) => !!value && typeof value.getCurrentLayoutInfo === "function");
        attachPlayManagerHooks(manager);
        cachedPlaybackParts = { manager, SoundModel, layoutModule };
        return cachedPlaybackParts;
    }
    async function playThroughSoundCloudManager(permalink) {
        if (!permalink)
            return false;
        if (nativePlayInFlight && urlsRoughlyMatch(nativePlayInFlight.permalink, permalink)) {
            return nativePlayInFlight.promise;
        }
        const generation = ++nativePlayGeneration;
        const operation = (async () => {
            const parts = getNativePlaybackParts();
            if (!parts || generation !== nativePlayGeneration)
                return false;
            const { manager, SoundModel, layoutModule } = parts;
            if (currentSoundMatches(manager, null, permalink)) {
                if (manager.isPlaying() === true)
                    return true;
                try {
                    manager.playCurrent({ userInitiated: true });
                    return await waitForNativePlayback(manager, null, permalink, generation);
                }
                catch (error) {
                    log("native playCurrent failed", error);
                    return false;
                }
            }
            const track = await resolveSoundCloudTrack(SoundModel, permalink);
            if (!track || generation !== nativePlayGeneration)
                return false;
            try {
                const layoutInfo = layoutModule?.getCurrentLayoutInfo();
                ownPlaySourceDepth += 1;
                try {
                    manager.playSource(track, track, { restoreUrl: permalink, sourceInfo: {}, ...(layoutInfo === undefined ? {} : { layoutInfo }) }, { userInitiated: true, seek: 0 });
                }
                finally {
                    ownPlaySourceDepth = Math.max(0, ownPlaySourceDepth - 1);
                }
                const playing = await waitForNativePlayback(manager, track, permalink, generation);
                log(playing ? "native PlayManager started track" : "native PlayManager did not confirm playback", permalink);
                return playing;
            }
            catch (error) {
                log("native playSource failed", error);
                return false;
            }
        })();
        nativePlayInFlight = { permalink, generation, promise: operation };
        try {
            return await operation;
        }
        finally {
            if (nativePlayInFlight?.promise === operation)
                nativePlayInFlight = null;
        }
    }
    function getFooterPlayButton() {
        const selectors = [
            'button[aria-label][class*="playControl"]',
            "button.playControl[aria-label]",
            '.playControls button[aria-label^="Play"]',
            '.playControls button[aria-label^="Pause"]',
            'button[aria-label^="Play"]',
            'button[aria-label^="Pause"]',
        ];
        for (const sel of selectors) {
            const btn = document.querySelector(sel);
            if (btn)
                return btn;
        }
        return null;
    }
    function isPlayStartButton(element) {
        if (!element)
            return false;
        const label = `${element.getAttribute("aria-label") || ""} ${element.getAttribute("title") || ""}`.toLowerCase();
        const className = String(element.className || "").toLowerCase();
        if (label.includes("pause") || className.includes("sc-button-pause"))
            return false;
        return label.includes("play") || className.includes("sc-button-play");
    }
    function isVisiblyRendered(element) {
        if (!element)
            return false;
        const rect = element.getBoundingClientRect?.();
        if (rect && (rect.width <= 0 || rect.height <= 0))
            return false;
        const style = window.getComputedStyle?.(element);
        return !style || (style.display !== "none" && style.visibility !== "hidden");
    }
    function getModernTrackPageButton(expectedTitle = null) {
        const normalizedExpectedTitle = normalizeTrackText(expectedTitle);
        const buttonSelector = 'button[aria-label="Play"], button[aria-label="Pause"], button[aria-label^="Play "], button[aria-label^="Pause "]';
        const headings = Array.from(document.querySelectorAll('main section[aria-label="Track header"] h1[title], main section[aria-label="Track header"] h2[title], h1[title], h2[title], h1, h2'));
        const candidates = [];
        for (const heading of headings) {
            if (normalizedExpectedTitle) {
                const headingTitle = normalizeTrackText(heading.getAttribute?.("title") || heading.textContent);
                if (headingTitle && headingTitle !== normalizedExpectedTitle)
                    continue;
            }
            const headerButton = heading.closest('section[aria-label="Track header"]')?.querySelector(buttonSelector);
            if (headerButton && !candidates.includes(headerButton))
                candidates.push(headerButton);
            let container = heading.parentElement;
            for (let depth = 0; container && depth < 6; depth += 1, container = container.parentElement) {
                const button = container.querySelector(buttonSelector);
                if (button && !candidates.includes(button))
                    candidates.push(button);
            }
        }
        const visibleCandidate = candidates.find(isVisiblyRendered);
        if (visibleCandidate)
            return visibleCandidate;
        if (candidates.length)
            return candidates[0];
        const direct = Array.from(document.querySelectorAll(buttonSelector)).filter((button) => !button.closest("nav, [role='navigation'], .playControls, aside"));
        return direct.find(isVisiblyRendered) || direct[0] || null;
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
        '.fullHero button.playButton',
        '.fullHero button[class*="playButton"]',
        '.fullHero button[class*="sc-button-play"]',
        '.fullHero button[aria-label^="Play"]',
        ".listenEngagement a.playButton",
        ".listenEngagement button.playButton",
        '.listenEngagement button[aria-label^="Play"]',
        ".soundActions a.playButton",
        ".soundActions button.playButton",
        '.soundActions button[aria-label^="Play"]',
    ];
    function getTargetedPagePlayButton(permalink, expectedTitle = null) {
        if (!permalink)
            return null;
        if (urlsRoughlyMatch(window.location.href, permalink)) {
            const modernButton = getModernTrackPageButton(expectedTitle);
            if (isPlayStartButton(modernButton))
                return modernButton;
        }
        const links = Array.from(document.querySelectorAll("a[href]"))
            .filter((anchor) => urlsRoughlyMatch(anchor.href, permalink))
            .slice(0, 12);
        for (const link of links) {
            const container = link.closest(".listenEngagement, .fullHero, .soundActions, .trackItem, li, article, section, div") || link.parentElement;
            const playBtn = container?.querySelector("a.playButton, a[class*='playButton'], a[class*='sc-button-play'], a[role='button'][title^='Play'], a[role='button'][aria-label^='Play'], button.playButton, button[class*='playButton'], button[class*='sc-button-play'], button[aria-label^='Play'], button[title^='Play']");
            if (playBtn && !playBtn.closest(".playControls") && isPlayStartButton(playBtn))
                return playBtn;
        }
        for (const sel of LEGACY_PLAY_BUTTON_SELECTORS) {
            const btn = document.querySelector(sel);
            if (btn && !btn.closest(".playControls") && isPlayStartButton(btn))
                return btn;
        }
        return null;
    }
    function clickFooterPlayCurrent() {
        const btn = getFooterPlayButton();
        const label = `${btn?.getAttribute("aria-label") || ""} ${btn?.getAttribute("title") || ""}`.toLowerCase();
        return !!btn && label.includes("play current") && triggerMouseClick(btn, "footer-play-current");
    }
    function clickTargetedPagePlay(permalink, expectedTitle = null) {
        const btn = getTargetedPagePlayButton(permalink, expectedTitle);
        return !!btn && triggerMouseClick(btn, "targeted-page-play");
    }
    function normalizePushStateUrl(permalink) {
        try {
            const parsed = new URL(permalink, window.location.origin);
            if (parsed.origin !== window.location.origin && (parsed.hostname === "soundcloud.com" || parsed.hostname.endsWith(".soundcloud.com"))) {
                return `${parsed.pathname}${parsed.search}${parsed.hash}`;
            }
            return permalink;
        }
        catch {
            return permalink;
        }
    }
    function navigateTo(permalink) {
        if (!permalink)
            return false;
        try {
            if (clickRouterLink(permalink))
                return true;
            if (window.history && typeof window.history.pushState === "function") {
                const safeTarget = normalizePushStateUrl(permalink);
                window.history.pushState({}, "", safeTarget);
                window.dispatchEvent(new PopStateEvent("popstate"));
                window.dispatchEvent(new Event("pushstate"));
                window.dispatchEvent(new Event("locationchange"));
                log("pushState navigation", safeTarget);
                return true;
            }
            return false;
        }
        catch (e) {
            log("navigation failed; hard reload intentionally skipped", e);
            return false;
        }
    }
    window.addEventListener("SC_SHUFFLE_SYNC_STATE", (e) => {
        const detail = e.detail;
        shuffleActive = detail?.isShuffling === true;
        nativeRepeatOne = detail?.repeatOne === true;
        if (shuffleActive)
            getNativePlaybackParts();
    });
    window.addEventListener("SC_SHUFFLE_MANUAL_SEEK_END", () => {
        lastFinishSignalAt = Date.now();
        if (shuffleActive)
            getNativePlaybackParts();
    });
    window.addEventListener("SC_SHUFFLE_NAVIGATE", (e) => {
        navigateTo(e.detail);
    });
    window.addEventListener("SC_SHUFFLE_PLAY_CURRENT", () => {
        clickFooterPlayCurrent();
    });
    window.addEventListener("SC_SHUFFLE_PAGE_PLAY", (e) => {
        const detail = e.detail;
        const permalink = typeof detail === "string" ? detail : detail?.url || null;
        const expectedTitle = typeof detail === "object" && detail ? detail.title || null : null;
        if (!permalink)
            return;
        void playThroughSoundCloudManager(permalink).then((nativeStarted) => {
            const domClicked = nativeStarted ? false : clickTargetedPagePlay(permalink, expectedTitle);
            window.dispatchEvent(new CustomEvent("SC_SHUFFLE_PAGE_PLAY_RESULT", {
                detail: {
                    url: permalink,
                    ok: nativeStarted || domClicked,
                    method: nativeStarted ? "soundcloud-play-manager" : domClicked ? "dom-fallback" : "none",
                },
            }));
        });
    });
    pageGlobal.SCShuffleNative = {
        navigateTo,
        findPlayer() { return getNativePlaybackParts()?.manager || null; },
        playTrack(trackUrnOrUrl) { return playThroughSoundCloudManager(trackUrnOrUrl); },
        playThroughSoundCloudManager,
        clickFooterPlayCurrent,
        clickTargetedPagePlay,
    };
    log("Native injector loaded");
})();
