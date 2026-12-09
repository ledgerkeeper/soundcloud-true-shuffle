import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const compiledInject = await readFile(new URL("../src/inject.js", import.meta.url), "utf8");

test("main-world bridge clicks the new MUI track-page Play button", () => {
  const dispatched = [];
  const createButton = (visible, marker) => ({
    className: "MuiButton-root",
    closest() { return null; },
    getBoundingClientRect() {
      return visible ? { width: 40, height: 40 } : { width: 0, height: 0 };
    },
    dispatchEvent(event) {
      dispatched.push(event.type);
      return true;
    },
    click() { dispatched.push(`${marker}-click`); },
    focus() {},
    getAttribute(name) {
      return name === "aria-label" ? "Play" : null;
    },
  });
  const hiddenButton = createButton(false, "hidden");
  const button = createButton(true, "visible");
  Object.defineProperty(button, "__reactFiber$test", {
    value: {
      memoizedProps: {
        onClick(event) {
          assert.equal(event.currentTarget, button);
          dispatched.push("react-click");
        },
      },
    },
  });
  const createRoot = (candidate) => ({
    parentElement: null,
    querySelector(selector) {
      return selector.includes('button[aria-label="Play"]') ? candidate : null;
    },
  });
  const hiddenRoot = createRoot(hiddenButton);
  const root = createRoot(button);
  const hiddenSection = { querySelector: () => hiddenButton };
  const section = { querySelector: () => button };
  const hiddenHeading = {
    parentElement: hiddenRoot,
    closest: () => hiddenSection,
  };
  const heading = {
    parentElement: root,
    closest: () => section,
  };
  const location = {
    href: "https://soundcloud.com/yuiseven/metall",
    origin: "https://soundcloud.com",
  };
  const window = {
    history: { pushState() {} },
    location,
    addEventListener() {},
    dispatchEvent() {},
    getComputedStyle() { return { display: "block", visibility: "visible" }; },
  };
  const document = {
    querySelectorAll(selector) {
      if (selector.includes("h1[title]")) return [hiddenHeading, heading];
      if (selector.includes('button[aria-label="Play"]')) return [hiddenButton, button];
      return [];
    },
    querySelector() { return null; },
  };

  class FakeMouseEvent {
    constructor(type) { this.type = type; }
  }

  vm.runInNewContext(compiledInject, {
    URL,
    CustomEvent: class {},
    Event: class {},
    MouseEvent: FakeMouseEvent,
    PopStateEvent: class {},
    console: { log() {} },
    document,
    window,
  }, { filename: "src/inject.js" });

  assert.equal(
    window.SCShuffleNative.clickTargetedPagePlay("https://soundcloud.com/yuiseven/metall"),
    true,
  );
  assert.deepEqual(dispatched, ["react-click"]);
});

test("main-world bridge resolves the target and starts it through SoundCloud PlayManager", async () => {
  const targetUrl = "https://soundcloud.com/vbil/16a";
  const calls = [];
  const resultEvents = [];
  const listeners = new Map();
  let currentSound = null;
  let playing = false;
  let playingChecks = 0;

  const track = {
    get(key) {
      if (key === "urn") return "soundcloud:tracks:1908281384";
      if (key === "permalink_url") return targetUrl;
      if (key === "kind") return "track";
      return null;
    },
  };

  const manager = {
    getCurrentSound() { return currentSound; },
    isPlaying() {
      playingChecks += 1;
      return playing;
    },
    playCurrent(options) {
      calls.push({ method: "playCurrent", options });
      playing = true;
    },
    playSource(source, sound, context, options) {
      calls.push({ method: "playSource", source, sound, context, options });
      currentSound = sound;
      playing = true;
    },
  };

  function SoundModel() {}
  SoundModel.prototype.resource_type = "sound";
  SoundModel.resolve = (userPermalink, soundPermalink, secretToken) => {
    calls.push({ method: "resolve", userPermalink, soundPermalink, secretToken });
    const deferred = {
      done(callback) {
        callback(track);
        return deferred;
      },
      fail() { return deferred; },
    };
    return deferred;
  };

  const layoutModule = {
    getCurrentLayoutInfo() { return { page: "track" }; },
  };
  const modules = { 20: manager, 27: SoundModel, 271: layoutModule };
  const fakeRequire = (moduleId) => modules[moduleId];
  fakeRequire.c = Object.fromEntries(
    Object.entries(modules).map(([moduleId, exports]) => [moduleId, { exports }]),
  );
  fakeRequire.m = {};

  const webpackJsonp = [];
  webpackJsonp.push = (payload) => {
    const moduleId = payload[2][0][0];
    payload[1][moduleId]({}, {}, fakeRequire);
    return 1;
  };

  const location = {
    href: targetUrl,
    origin: "https://soundcloud.com",
  };
  const window = {
    webpackJsonp,
    history: { pushState() {} },
    location,
    setTimeout,
    clearTimeout,
    addEventListener(type, listener) { listeners.set(type, listener); },
    dispatchEvent(event) {
      resultEvents.push(event);
      listeners.get(event.type)?.(event);
      return true;
    },
    getComputedStyle() { return { display: "block", visibility: "visible" }; },
  };
  const document = {
    querySelectorAll() { return []; },
    querySelector() { return null; },
  };

  class FakeEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  vm.runInNewContext(compiledInject, {
    URL,
    CustomEvent: FakeEvent,
    Event: FakeEvent,
    MouseEvent: FakeEvent,
    PopStateEvent: FakeEvent,
    console: { log() {} },
    document,
    setTimeout,
    clearTimeout,
    window,
  }, { filename: "src/inject.js" });

  assert.equal(await window.SCShuffleNative.playThroughSoundCloudManager(targetUrl), true);
  assert.deepEqual(calls[0], {
    method: "resolve",
    userPermalink: "vbil",
    soundPermalink: "16a",
    secretToken: undefined,
  });
  assert.equal(calls[1].method, "playSource");
  assert.equal(calls[1].source, track);
  assert.equal(calls[1].sound, track);
  assert.equal(calls[1].context.restoreUrl, targetUrl);
  assert.equal(Object.keys(calls[1].context.sourceInfo).length, 0);
  assert.equal(calls[1].context.layoutInfo.page, "track");
  assert.equal(calls[1].options.userInitiated, true);
  assert.equal(calls[1].options.seek, 0);
  assert.ok(playingChecks >= 4, "playback must remain active before the bridge reports success");

  window.dispatchEvent(new FakeEvent("SC_SHUFFLE_PAGE_PLAY", {
    detail: { url: targetUrl },
  }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.length, 2, "already-playing target is not restarted");
  assert.equal(resultEvents.at(-1).type, "SC_SHUFFLE_PAGE_PLAY_RESULT");
  assert.equal(resultEvents.at(-1).detail.method, "soundcloud-play-manager");
});


test("main-world bridge cancels superseded track resolve and normalizes cross-subdomain pushState", async () => {
  const pushedUrls = [];
  const playSourceUrns = [];
  const resolvers = new Map();
  let currentSound = null;
  let playing = false;

  const makeTrack = (urn, url) => ({
    get(key) {
      if (key === "urn") return urn;
      if (key === "permalink_url") return url;
      return null;
    },
  });

  const manager = {
    getCurrentSound() { return currentSound; },
    isPlaying() { return playing; },
    playCurrent() { playing = true; },
    playSource(_source, sound) {
      playSourceUrns.push(sound.get("urn"));
      currentSound = sound;
      playing = true;
    },
  };

  function SoundModel() {}
  SoundModel.prototype.resource_type = "sound";
  SoundModel.resolve = (_user, soundPermalink) => {
    return new Promise((resolve) => {
      resolvers.set(soundPermalink, resolve);
    });
  };

  const modules = { 20: manager, 27: SoundModel };
  const fakeRequire = (moduleId) => modules[moduleId];
  fakeRequire.c = Object.fromEntries(
    Object.entries(modules).map(([moduleId, exports]) => [moduleId, { exports }]),
  );
  fakeRequire.m = {};

  const webpackJsonp = [];
  webpackJsonp.push = (payload) => {
    const moduleId = payload[2][0][0];
    payload[1][moduleId]({}, {}, fakeRequire);
    return 1;
  };

  const window = {
    webpackJsonp,
    history: {
      pushState(_state, _title, url) {
        pushedUrls.push(url);
      },
    },
    location: { href: "https://soundcloud.com/home", origin: "https://soundcloud.com" },
    setTimeout,
    clearTimeout,
    addEventListener() {},
    dispatchEvent() { return true; },
    getComputedStyle() { return { display: "block", visibility: "visible" }; },
  };

  class FakeEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  vm.runInNewContext(compiledInject, {
    URL,
    CustomEvent: FakeEvent,
    Event: FakeEvent,
    MouseEvent: FakeEvent,
    PopStateEvent: FakeEvent,
    console: { log() {} },
    document: { querySelectorAll: () => [], querySelector: () => null },
    setTimeout,
    clearTimeout,
    window,
  }, { filename: "src/inject.js" });

  // Cross-subdomain SoundCloud URLs are normalized to path+query before pushState
  assert.equal(window.SCShuffleNative.navigateTo("https://m.soundcloud.com/artist/track?in=set"), true);
  assert.deepEqual(pushedUrls, ["/artist/track?in=set"]);

  // Track A starts resolving, then Track B supersedes it before Track A finishes
  const firstPromise = window.SCShuffleNative.playThroughSoundCloudManager("https://soundcloud.com/a/first");
  const secondPromise = window.SCShuffleNative.playThroughSoundCloudManager("https://soundcloud.com/b/second");

  resolvers.get("second")(makeTrack("soundcloud:tracks:2", "https://soundcloud.com/b/second"));
  resolvers.get("first")(makeTrack("soundcloud:tracks:1", "https://soundcloud.com/a/first"));

  const [firstOk, secondOk] = await Promise.all([firstPromise, secondPromise]);
  assert.equal(firstOk, false);
  assert.equal(secondOk, true);
  assert.deepEqual(playSourceUrns, ["soundcloud:tracks:2"]);
});

test("main-world PlayManager hooks intercept 0:00 autoplay and playNext without blocking user clicks", () => {
  const events = [];
  const listeners = new Map();
  let nativeNextCalls = 0;
  let nativePlaySourceCalls = 0;
  let pausedCalls = 0;

  const manager = {
    getCurrentSound: () => null,
    isPlaying: () => true,
    playCurrent() {},
    pause() { pausedCalls += 1; },
    playNext() { nativeNextCalls += 1; },
    playSource() { nativePlaySourceCalls += 1; },
  };
  function SoundModel() {}
  SoundModel.prototype.resource_type = "sound";
  SoundModel.resolve = () => ({ done() {}, fail() {} });

  const modules = { 20: manager, 27: SoundModel };
  const fakeRequire = (id) => modules[id];
  fakeRequire.c = Object.fromEntries(Object.entries(modules).map(([id, exports]) => [id, { exports }]));
  fakeRequire.m = {};
  const webpackJsonp = [];
  webpackJsonp.push = (payload) => {
    const id = payload[2][0][0];
    payload[1][id]({}, {}, fakeRequire);
    return 1;
  };

  class FakeEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  const window = {
    webpackJsonp,
    history: { pushState() {} },
    location: { href: "https://soundcloud.com/a/one", origin: "https://soundcloud.com" },
    setTimeout,
    clearTimeout,
    addEventListener(type, fn) { listeners.set(type, fn); },
    dispatchEvent(event) {
      events.push(event);
      listeners.get(event.type)?.(event);
      return true;
    },
    getComputedStyle() { return { display: "block", visibility: "visible" }; },
  };

  vm.runInNewContext(compiledInject, {
    URL,
    CustomEvent: FakeEvent,
    Event: FakeEvent,
    MouseEvent: FakeEvent,
    PopStateEvent: FakeEvent,
    console: { log() {} },
    document: { querySelectorAll: () => [], querySelector: () => null },
    setTimeout,
    clearTimeout,
    window,
  }, { filename: "src/inject.js" });

  // Activate shuffle -> hooks attach to PlayManager
  window.dispatchEvent(new FakeEvent("SC_SHUFFLE_SYNC_STATE", { detail: { isShuffling: true, repeatOne: false } }));

  // 1. Native playNext is intercepted and routed to shuffle
  manager.playNext();
  assert.equal(nativeNextCalls, 0);
  assert.ok(events.some((e) => e.type === "SC_SHUFFLE_NATIVE_TRACK_ENDED" && e.detail.reason === "play-manager-playNext"));

  // 2. Automatic playSource after a 0:00 seek is blocked and routed to shuffle
  window.dispatchEvent(new FakeEvent("SC_SHUFFLE_MANUAL_SEEK_END"));
  manager.playSource({}, {}, {}, { userInitiated: false });
  assert.equal(nativePlaySourceCalls, 0);
  assert.equal(pausedCalls, 1);

  // 3. Explicit user click on a track still works normally
  manager.playSource({}, {}, {}, { userInitiated: true });
  assert.equal(nativePlaySourceCalls, 1);
});
