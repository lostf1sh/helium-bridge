// Helium Bridge: answers JSON requests from the native host (hb) with chrome.* APIs
// and streams browser events back to it.

import { connectCdpBridge, isTabDebuggedByCdp } from "./cdp-relay.js";

const HOST = "helium_bridge";
let port = null;
let retry = 500;

function connect() {
  try {
    port = chrome.runtime.connectNative(HOST);
  } catch (e) {
    return scheduleReconnect();
  }
  port.onMessage.addListener(onRequest);
  port.onDisconnect.addListener(() => {
    console.warn("host disconnected", chrome.runtime.lastError?.message);
    port = null;
    scheduleReconnect();
  });
  retry = 500;
  post({ event: "bridge.ready", data: { version: chrome.runtime.getManifest().version, cdpBridge: true } });
}

function scheduleReconnect() {
  setTimeout(connect, retry);
  retry = Math.min(retry * 2, 30000);
}

function post(msg) {
  if (port) port.postMessage(msg);
}

async function onRequest(msg) {
  const { id, method, params = {} } = msg;
  const fn = methods[method];
  if (!fn) return post({ id, error: `unknown method: ${method}` });
  try {
    post({ id, result: (await fn(params)) ?? null });
  } catch (e) {
    post({ id, error: String(e?.message ?? e) });
  }
}

// ---------- helpers ----------

const tabView = (t) => ({
  id: t.id, windowId: t.windowId, index: t.index, groupId: t.groupId === -1 ? null : t.groupId,
  title: t.title, url: t.url || t.pendingUrl, active: t.active, pinned: t.pinned,
  audible: t.audible, muted: t.mutedInfo?.muted, discarded: t.discarded, status: t.status,
  lastAccessed: t.lastAccessed,
});

async function resolveTab(tab) {
  if (tab === undefined || tab === null || tab === "active") {
    const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!t) throw new Error("no active tab");
    return t.id;
  }
  return Number(tab);
}

async function withDebugger(tabId, fn) {
  const target = { tabId };
  let attached = false;
  if (!isTabDebuggedByCdp(tabId)) {
    try {
      await chrome.debugger.attach(target, "1.3");
      attached = true;
    } catch (e) {
      if (!/already attached/i.test(String(e?.message))) throw e;
    }
  }
  try {
    return await fn((method, params) => chrome.debugger.sendCommand(target, method, params));
  } finally {
    if (attached && !isTabDebuggedByCdp(tabId)) await chrome.debugger.detach(target).catch(() => {});
  }
}

// ---------- methods ----------

const methods = {
  ping: () => ({ pong: true, version: chrome.runtime.getManifest().version }),
  methods: () => Object.keys(methods).sort(),
  // Reload the extension (and so restart the native host) after hb was rebuilt.
  "bridge.reload": () => { setTimeout(() => chrome.runtime.reload(), 100); return { reloading: true }; },
  // Connect the extension's chrome.debugger CDP relay to the native host's private loopback proxy.
  "cdp.connect": ({ url }) => connectCdpBridge(url),

  "tabs.list": async ({ windowId } = {}) =>
    (await chrome.tabs.query(windowId ? { windowId } : {})).map(tabView),
  "tabs.get": async ({ tab }) => tabView(await chrome.tabs.get(await resolveTab(tab))),
  "tabs.open": async ({ url, windowId, active = true, pinned, index }) =>
    tabView(await chrome.tabs.create({ url, windowId, active, pinned, index })),
  "tabs.navigate": async ({ tab, url }) =>
    tabView(await chrome.tabs.update(await resolveTab(tab), { url })),
  "tabs.activate": async ({ tab }) => {
    const t = await chrome.tabs.update(await resolveTab(tab), { active: true });
    await chrome.windows.update(t.windowId, { focused: true });
    return tabView(t);
  },
  "tabs.close": async ({ tab, tabs }) => {
    const ids = tabs ? tabs.map(Number) : [await resolveTab(tab)];
    await chrome.tabs.remove(ids);
    return { closed: ids };
  },
  "tabs.reload": async ({ tab }) => chrome.tabs.reload(await resolveTab(tab)),
  "tabs.back": async ({ tab }) => chrome.tabs.goBack(await resolveTab(tab)),
  "tabs.forward": async ({ tab }) => chrome.tabs.goForward(await resolveTab(tab)),
  "tabs.duplicate": async ({ tab }) => tabView(await chrome.tabs.duplicate(await resolveTab(tab))),
  "tabs.pin": async ({ tab, pinned = true }) =>
    tabView(await chrome.tabs.update(await resolveTab(tab), { pinned })),
  "tabs.mute": async ({ tab, muted = true }) =>
    tabView(await chrome.tabs.update(await resolveTab(tab), { muted })),
  "tabs.move": async ({ tab, windowId, index = -1 }) =>
    chrome.tabs.move(await resolveTab(tab), { windowId, index }),
  "tabs.discard": async ({ tab }) => tabView(await chrome.tabs.discard(await resolveTab(tab))),

  "windows.list": async () =>
    (await chrome.windows.getAll({ populate: true })).map((w) => ({
      id: w.id, focused: w.focused, incognito: w.incognito, state: w.state, type: w.type,
      bounds: { left: w.left, top: w.top, width: w.width, height: w.height },
      tabs: w.tabs.map(tabView),
    })),
  "windows.open": async ({ urls, incognito, focused = true }) => {
    const w = await chrome.windows.create({ url: urls, incognito, focused });
    return { id: w.id };
  },
  "windows.update": async ({ windowId, ...props }) => chrome.windows.update(windowId, props),
  "windows.close": async ({ windowId }) => chrome.windows.remove(windowId),

  "groups.list": async () => {
    const groups = await chrome.tabGroups.query({});
    const tabs = await chrome.tabs.query({});
    return groups.map((g) => ({
      id: g.id, windowId: g.windowId, title: g.title, color: g.color, collapsed: g.collapsed,
      tabs: tabs.filter((t) => t.groupId === g.id).map((t) => t.id),
    }));
  },
  "groups.create": async ({ tabs, title, color, collapsed }) => {
    const groupId = await chrome.tabs.group({ tabIds: tabs.map(Number) });
    await chrome.tabGroups.update(groupId, { title, color, collapsed });
    return { groupId };
  },
  "groups.update": async ({ groupId, ...props }) => chrome.tabGroups.update(groupId, props),
  "groups.add": async ({ groupId, tabs }) => chrome.tabs.group({ groupId, tabIds: tabs.map(Number) }),
  "groups.ungroup": async ({ tabs }) => chrome.tabs.ungroup(tabs.map(Number)),

  "closed.list": async ({ max = 25 } = {}) =>
    (await chrome.sessions.getRecentlyClosed({ maxResults: max })).map((s) => ({
      sessionId: (s.tab ?? s.window)?.sessionId,
      kind: s.tab ? "tab" : "window",
      closedAt: s.lastModified,
      title: s.tab?.title ?? `${s.window?.tabs?.length ?? 0} tabs`,
      url: s.tab?.url,
    })),
  "closed.restore": async ({ sessionId } = {}) => chrome.sessions.restore(sessionId),

  // Evaluate JS in a page through the DevTools protocol (works on any page, no CSP issues).
  eval: async ({ tab, expression, awaitPromise = true }) => {
    const tabId = await resolveTab(tab);
    return withDebugger(tabId, async (send) => {
      const r = await send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    });
  },
  // Raw CDP command on a tab.
  cdp: async ({ tab, method, params }) =>
    withDebugger(await resolveTab(tab), (send) => send(method, params)),
  screenshot: async ({ tab, format = "png", fullPage = false }) => {
    const tabId = await resolveTab(tab);
    return withDebugger(tabId, async (send) => {
      let clip;
      if (fullPage) {
        const m = await send("Page.getLayoutMetrics");
        const s = m.cssContentSize ?? m.contentSize;
        clip = { x: 0, y: 0, width: s.width, height: s.height, scale: 1 };
      }
      const r = await send("Page.captureScreenshot", { format, clip, captureBeyondViewport: fullPage });
      return { format, data: r.data };
    });
  },
};

// ---------- more methods ----------

// Only files hb wrote into userscripts/ are ever injected, never the extension's own code.
async function scriptMode() {
  return (await chrome.management.getSelf()).installType === "development" ? "files" : "api";
}
function userScriptsApi() {
  if (!chrome.userScripts)
    throw new Error('turn on "Allow user scripts" for Helium Bridge (helium://extensions, Details), then run: hb scripts sync');
  return chrome.userScripts;
}
function userscriptFile(file) {
  if (!/^userscripts\/[A-Za-z0-9_]+\.js$/.test(String(file))) throw new Error(`not a userscript file: ${file}`);
  return file;
}

Object.assign(methods, {
  "tabs.pinned": async () => (await chrome.tabs.query({ pinned: true })).map(tabView),

  // Userscripts: files live in extension/userscripts/, hb writes them and sends the registry.
  // Userscripts. Loaded from a folder (development) hb writes files into userscripts/ and they register as
  // content scripts. Installed as a package the folder can't be written, so the code comes in the request and
  // goes through chrome.userScripts, which the user allows for this extension once.
  "scripts.mode": async () => ({ mode: await scriptMode(), userScripts: !!chrome.userScripts }),
  "scripts.clear": async () => {
    const old = (await chrome.scripting.getRegisteredContentScripts()).filter((s) => s.id.startsWith("us_")).map((s) => s.id);
    if (old.length) await chrome.scripting.unregisterContentScripts({ ids: old });
    if (chrome.userScripts) await chrome.userScripts.unregister();
    return { cleared: true };
  },
  "scripts.add": async (s) => {
    if (!/^us_[0-9a-f]+$/.test(String(s.id))) throw new Error(`bad script id: ${s.id}`);
    const common = {
      id: s.id, matches: s.matches, excludeMatches: s.excludeMatches?.length ? s.excludeMatches : undefined,
      runAt: s.runAt ?? "document_end", allFrames: s.allFrames ?? true,
    };
    if ((await scriptMode()) === "files") {
      await chrome.scripting.registerContentScripts([{ ...common, js: [userscriptFile(s.file)], world: s.world ?? "MAIN", persistAcrossSessions: true }]);
    } else {
      await userScriptsApi().register([{ ...common, js: [{ code: String(s.code) }], world: s.world === "ISOLATED" ? "USER_SCRIPT" : "MAIN" }]);
    }
    return { id: s.id };
  },
  "scripts.registered": async () => [
    ...(await chrome.scripting.getRegisteredContentScripts()).map((s) => s.id),
    ...(chrome.userScripts ? (await chrome.userScripts.getScripts()).map((s) => s.id) : []),
  ],
  "scripts.inject": async ({ tab, file, code, world = "MAIN" }) => {
    const tabId = await resolveTab(tab);
    if ((await scriptMode()) === "files") {
      await chrome.scripting.executeScript({ target: { tabId, allFrames: false }, files: [userscriptFile(file)], world });
    } else {
      await userScriptsApi().execute({ target: { tabId }, js: [{ code: String(code) }], world: world === "ISOLATED" ? "USER_SCRIPT" : "MAIN" });
    }
    return { injected: true, tabId };
  },

  // Network rules (rewrite / block), from hooks.json.
  "rules.set": async ({ rules = [] }) => {
    const old = await chrome.declarativeNetRequest.getDynamicRules();
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: old.map((r) => r.id),
      addRules: rules.map((r, i) => ({ ...r, id: i + 1 })),
    });
    return { count: rules.length };
  },
  "rules.list": async () => chrome.declarativeNetRequest.getDynamicRules(),

  "history.search": async ({ text = "", days = 1, limit = 200 }) =>
    chrome.history.search({ text, startTime: Date.now() - days * 864e5, maxResults: limit || 100000 }),
  // Each visit in the window, for reports.
  "history.visits": async ({ days = 1, maxPages = 2000 }) => {
    const since = Date.now() - days * 864e5;
    const items = await chrome.history.search({ text: "", startTime: since, maxResults: maxPages });
    const out = [];
    for (const it of items) {
      const visits = await chrome.history.getVisits({ url: it.url });
      for (const v of visits)
        if (v.visitTime >= since) out.push({ url: it.url, title: it.title, time: v.visitTime, transition: v.transition });
    }
    return out.sort((a, b) => a.time - b.time);
  },
  "history.remove": async ({ url }) => chrome.history.deleteUrl({ url }),

  "bookmarks.tree": async () => chrome.bookmarks.getTree(),
  "bookmarks.search": async ({ query }) => chrome.bookmarks.search(query),
  "bookmarks.add": async ({ url, title, parentId }) => chrome.bookmarks.create({ url, title, parentId }),
  "bookmarks.remove": async ({ id }) => chrome.bookmarks.removeTree(id),

  "downloads.list": async ({ limit = 20, query = [] } = {}) =>
    (await chrome.downloads.search({ orderBy: ["-startTime"], limit, query })).map((d) => ({
      id: d.id, url: d.finalUrl || d.url, file: d.filename, state: d.state, bytes: d.bytesReceived,
      total: d.totalBytes, started: d.startTime, ended: d.endTime, error: d.error, paused: d.paused,
    })),
  "downloads.pause": ({ id }) => chrome.downloads.pause(id),
  "downloads.resume": ({ id }) => chrome.downloads.resume(id),
  "downloads.cancel": ({ id }) => chrome.downloads.cancel(id),
  "downloads.open": ({ id }) => chrome.downloads.open(id),
  "downloads.reveal": ({ id }) => chrome.downloads.show(id),
  "downloads.download": async ({ url, filename }) => ({ id: await chrome.downloads.download({ url, filename }) }),

  displays: async () => chrome.system.display.getInfo(),

  // Two tabs side by side in two windows filling the display of the first tab's window.
  split: async ({ tabs, vertical = false, ratio = 0.5 }) => {
    const [a, b] = await Promise.all(tabs.slice(0, 2).map(async (t) => chrome.tabs.get(await resolveTab(t))));
    const win = await chrome.windows.get(a.windowId);
    const displays = await chrome.system.display.getInfo();
    const cx = (win.left ?? 0) + (win.width ?? 0) / 2, cy = (win.top ?? 0) + (win.height ?? 0) / 2;
    const d = displays.find((d) => cx >= d.bounds.left && cx < d.bounds.left + d.bounds.width &&
      cy >= d.bounds.top && cy < d.bounds.top + d.bounds.height) ?? displays.find((d) => d.isPrimary) ?? displays[0];
    const w = d.workArea;
    const first = vertical
      ? { left: w.left, top: w.top, width: w.width, height: Math.round(w.height * ratio) }
      : { left: w.left, top: w.top, width: Math.round(w.width * ratio), height: w.height };
    const second = vertical
      ? { left: w.left, top: w.top + first.height, width: w.width, height: w.height - first.height }
      : { left: w.left + first.width, top: w.top, width: w.width - first.width, height: w.height };
    const winA = (await chrome.tabs.query({ windowId: a.windowId })).length > 1
      ? (await chrome.windows.create({ tabId: a.id })).id : a.windowId;
    const winB = (await chrome.tabs.query({ windowId: b.windowId })).length > 1 || b.windowId === winA
      ? (await chrome.windows.create({ tabId: b.id })).id : b.windowId;
    await chrome.windows.update(winA, { state: "normal", ...first });
    await chrome.windows.update(winB, { state: "normal", ...second, focused: true });
    return { windows: [winA, winB] };
  },
  // Join every tab of the given windows into the first one.
  join: async ({ windows }) => {
    const [target, ...rest] = windows;
    for (const w of rest) {
      const tabs = await chrome.tabs.query({ windowId: w });
      await chrome.tabs.move(tabs.map((t) => t.id), { windowId: target, index: -1 });
    }
    await chrome.windows.update(target, { state: "maximized", focused: true });
    return { windowId: target };
  },
  // A small popup window over the current one.
  peek: async ({ url, scale = 0.75 }) => {
    const cur = await chrome.windows.getLastFocused();
    const width = Math.round((cur.width ?? 1200) * scale), height = Math.round((cur.height ?? 800) * scale);
    const left = Math.round((cur.left ?? 0) + ((cur.width ?? width) - width) / 2);
    const top = Math.round((cur.top ?? 0) + ((cur.height ?? height) - height) / 2);
    const w = await chrome.windows.create({ url, type: "popup", width, height, left, top, focused: true });
    return { windowId: w.id, tabId: w.tabs?.[0]?.id };
  },
  // Move a peek (popup) tab into the last normal window.
  "peek.toTab": async ({ tab }) => {
    const t = await chrome.tabs.get(await resolveTab(tab));
    const [normal] = await chrome.windows.getAll({ windowTypes: ["normal"] });
    const moved = await chrome.tabs.move(t.id, { windowId: normal.id, index: -1 });
    await chrome.tabs.update(t.id, { active: true });
    await chrome.windows.update(normal.id, { focused: true });
    return tabView(Array.isArray(moved) ? moved[0] : moved);
  },
});

// ---------- events ----------
// Every tab event carries tabId, windowId, url and title where known, so `hb on` can filter and set env.

const emit = (event, data) => post({ event, data, time: Date.now() });
const known = new Map(); // tabId -> {url, title}, so tab.closed can say what closed
const tabInfo = (t) => {
  const url = t.url || t.pendingUrl || known.get(t.id)?.url;
  const title = t.title || known.get(t.id)?.title;
  if (url) known.set(t.id, { url, title });
  return { tabId: t.id, windowId: t.windowId, url, title, pinned: t.pinned };
};
chrome.tabs.query({}).then((tabs) => tabs.forEach(tabInfo));

chrome.tabs.onCreated.addListener((t) => emit("tab.opened", tabInfo(t)));
chrome.tabs.onRemoved.addListener((tabId, info) => {
  const k = known.get(tabId);
  known.delete(tabId);
  emit("tab.closed", { tabId, windowId: info.windowId, url: k?.url, title: k?.title, windowClosing: info.isWindowClosing });
});
chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  const t = await chrome.tabs.get(tabId).catch(() => null);
  emit("tab.activated", t ? tabInfo(t) : { tabId, windowId });
});
chrome.tabs.onUpdated.addListener((id, change, t) => {
  if (change.url) emit("tab.navigated", tabInfo(t));
  if (change.status === "complete") emit("tab.loaded", tabInfo(t));
  if (change.title) emit("tab.title", tabInfo(t));
  if (change.pinned !== undefined) emit(change.pinned ? "tab.pinned" : "tab.unpinned", tabInfo(t));
  if (change.audible !== undefined) emit(change.audible ? "tab.audible" : "tab.silent", tabInfo(t));
});
chrome.tabGroups.onCreated.addListener((g) => emit("group.created", g));
chrome.tabGroups.onUpdated.addListener((g) => emit("group.updated", g));
chrome.tabGroups.onRemoved.addListener((g) => emit("group.removed", g));
chrome.windows.onCreated.addListener((w) => emit("window.opened", { windowId: w.id, type: w.type }));
chrome.windows.onRemoved.addListener((windowId) => emit("window.closed", { windowId }));
chrome.windows.onFocusChanged.addListener((windowId) => windowId > 0 && emit("window.focused", { windowId }));
chrome.downloads.onCreated.addListener((d) => emit("download.started", { id: d.id, url: d.finalUrl || d.url, file: d.filename }));
chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state) return;
  const [d] = await chrome.downloads.search({ id: delta.id });
  const ev = { complete: "download.finished", interrupted: "download.failed" }[delta.state.current];
  if (ev && d) emit(ev, { id: d.id, url: d.finalUrl || d.url, file: d.filename, error: d.error });
});
chrome.bookmarks.onCreated.addListener((id, b) => emit("bookmark.added", { id, url: b.url, title: b.title }));

// Keep the service worker (and so the native port) alive.
chrome.alarms.create("keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => port || connect());

chrome.runtime.onStartup.addListener(() => port || connect());
chrome.runtime.onInstalled.addListener(() => port || connect());
connect();
