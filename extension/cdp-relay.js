// CDP relay over chrome.debugger: speaks the Chrome DevTools Protocol over a private loopback WebSocket
// to hb's native host, so hb browse / hb repl / Playwright never need Helium's remote debugging port
// (no per-launch "allow remote debugging?" dialog, no "controlled by automated test software" banner).
//
// Only attaches chrome.debugger while a CDP client holds a session on a tab, and detaches as soon as the
// last client session on that tab leaves.

let ws = null;
let wsUrl = null;
let sessionSeq = 0;
let discovering = false;

// Stable tabId <-> targetId mapping (uses Chromium's real debugger targetId when available).
const tabToTarget = new Map();       // tabId -> targetId
const targetToTab = new Map();       // targetId -> tabId
const pendingTargetId = new Map();   // tabId -> Promise<string>
const announcedTargets = new Set();  // targetIds announced via Target.targetCreated

// Active CDP sessions.
const sessions = new Map();          // sessionId -> { kind: "tab"|"target"|"browser", tabId?, targetId? }
const tabSessions = new Map();       // tabId -> Set<sessionId>
const targetSessions = new Map();    // targetId -> Set<sessionId> (non-tab targets, e.g. workers)
const childToRoot = new Map();       // childSessionId -> { tabId?, targetId?, parentSessionId }
const announcedDownloads = new Set();

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(msg)); } catch {}
  }
}

export function isTabDebuggedByCdp(tabId) {
  return (tabSessions.get(tabId)?.size ?? 0) > 0;
}

function toCdpError(err) {
  const raw = String(err?.message ?? err);
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.message === "string") {
      return { code: typeof parsed.code === "number" ? parsed.code : -32000, message: parsed.message };
    }
  } catch {}
  return { code: -32000, message: raw };
}

function fallbackTargetId(tabId) {
  return `000000000000000000000000${Math.max(0, Number(tabId)).toString(16).toUpperCase().padStart(8, "0")}`;
}

async function syncDebuggerTargets() {
  let list = [];
  try { list = await chrome.debugger.getTargets(); } catch {}
  for (const t of list) {
    if (typeof t.tabId === "number" && t.type === "page" && t.id && !tabToTarget.has(t.tabId)) {
      tabToTarget.set(t.tabId, t.id);
      targetToTab.set(t.id, t.tabId);
    }
  }
  return list;
}

async function ensureTargetId(tabId) {
  const existing = tabToTarget.get(tabId);
  if (existing) return existing;
  const inflight = pendingTargetId.get(tabId);
  if (inflight) return inflight;
  const p = (async () => {
    await syncDebuggerTargets();
    const found = tabToTarget.get(tabId);
    if (found) return found;
    const id = fallbackTargetId(tabId);
    tabToTarget.set(tabId, id);
    targetToTab.set(id, tabId);
    return id;
  })().finally(() => pendingTargetId.delete(tabId));
  pendingTargetId.set(tabId, p);
  return p;
}

function tabTargetInfo(tab, targetId) {
  return {
    targetId,
    type: "page",
    title: tab.title ?? "",
    url: tab.url || tab.pendingUrl || "",
    attached: (tabSessions.get(tab.id)?.size ?? 0) > 0,
    canAccessOpener: false,
    browserContextId: "default",
  };
}

function announceTargetCreated(tab, targetId) {
  if (!discovering || announcedTargets.has(targetId)) return;
  announcedTargets.add(targetId);
  send({ method: "Target.targetCreated", params: { targetInfo: tabTargetInfo(tab, targetId) } });
}

function cleanupTabSessions(tabId, emitDetach) {
  const set = tabSessions.get(tabId);
  if (set) {
    tabSessions.delete(tabId);
    for (const sid of set) {
      const entry = sessions.get(sid);
      sessions.delete(sid);
      if (emitDetach) {
        send({ method: "Target.detachedFromTarget", params: { sessionId: sid, targetId: entry?.targetId ?? "" } });
      }
    }
  }
  for (const [childSid, info] of childToRoot) {
    if (info.tabId === tabId) childToRoot.delete(childSid);
  }
}

function cleanupTargetSessions(targetId, emitDetach) {
  const set = targetSessions.get(targetId);
  if (set) {
    targetSessions.delete(targetId);
    for (const sid of set) {
      sessions.delete(sid);
      if (emitDetach) {
        send({ method: "Target.detachedFromTarget", params: { sessionId: sid, targetId } });
      }
    }
  }
  for (const [childSid, info] of childToRoot) {
    if (info.targetId === targetId) childToRoot.delete(childSid);
  }
}

async function detachAll() {
  const tabs = [...tabSessions.keys()];
  const targets = [...targetSessions.keys()];
  sessions.clear();
  tabSessions.clear();
  targetSessions.clear();
  childToRoot.clear();
  announcedTargets.clear();
  discovering = false;
  await Promise.all([
    ...tabs.map((tabId) => chrome.debugger.detach({ tabId }).catch(() => {})),
    ...targets.map((targetId) => chrome.debugger.detach({ targetId }).catch(() => {})),
  ]);
}

// ---------- Cookie & permission helpers ----------

function chromeCookieToCdp(c) {
  const sameSite = c.sameSite === "no_restriction" ? "None"
    : c.sameSite === "lax" ? "Lax"
    : c.sameSite === "strict" ? "Strict"
    : undefined;
  return {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    expires: c.expirationDate ?? -1,
    size: c.name.length + c.value.length,
    httpOnly: !!c.httpOnly,
    secure: !!c.secure,
    session: !!c.session,
    ...(sameSite ? { sameSite } : {}),
  };
}

function cdpSameSiteToChrome(s) {
  if (s === "None") return "no_restriction";
  if (s === "Lax") return "lax";
  if (s === "Strict") return "strict";
  return undefined;
}

const CONTENT_SETTING_MAP = {
  geolocation: "location",
  notifications: "notifications",
  camera: "camera",
  videoCapture: "camera",
  microphone: "microphone",
  audioCapture: "microphone",
};

async function applyPermission(name, setting, origin) {
  const key = CONTENT_SETTING_MAP[name];
  if (!key || !chrome.contentSettings?.[key]) return;
  const value = setting === "granted" ? "allow" : setting === "denied" ? "block" : "ask";
  let primaryPattern = "<all_urls>";
  if (origin && /^https?:\/\//i.test(origin)) {
    try { primaryPattern = `${new URL(origin).origin}/*`; } catch {}
  }
  try {
    await chrome.contentSettings[key].set({ primaryPattern, setting: value });
  } catch {}
}

// ---------- Browser-level CDP handlers ----------

async function handleBrowserCommand(method, params = {}) {
  switch (method) {
    case "Browser.getVersion": {
      const ua = navigator.userAgent;
      const m = /Chrome\/([\d.]+)/.exec(ua);
      return {
        protocolVersion: "1.3",
        product: m ? `Chrome/${m[1]}` : "Chrome/0.0.0.0",
        revision: "",
        userAgent: ua,
        jsVersion: "",
      };
    }

    case "Browser.getWindowForTarget": {
      let tabId = params.targetId ? targetToTab.get(params.targetId) : undefined;
      if (tabId === undefined && params.targetId) {
        await syncDebuggerTargets();
        tabId = targetToTab.get(params.targetId);
      }
      const tab = tabId !== undefined
        ? await chrome.tabs.get(tabId)
        : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
      if (!tab) throw new Error("No target with given id found");
      const w = await chrome.windows.get(tab.windowId);
      return {
        windowId: w.id,
        bounds: { left: w.left, top: w.top, width: w.width, height: w.height, windowState: w.state },
      };
    }

    case "Browser.getWindowBounds": {
      let w;
      try { w = await chrome.windows.get(Number(params.windowId)); } catch {
        throw new Error("Browser window not found");
      }
      return { bounds: { left: w.left, top: w.top, width: w.width, height: w.height, windowState: w.state } };
    }

    case "Browser.setWindowBounds": {
      const b = params.bounds ?? {};
      const upd = {};
      if (b.windowState) upd.state = b.windowState;
      if (b.left !== undefined) upd.left = b.left;
      if (b.top !== undefined) upd.top = b.top;
      if (b.width !== undefined) upd.width = b.width;
      if (b.height !== undefined) upd.height = b.height;
      await chrome.windows.update(Number(params.windowId), upd);
      return {};
    }

    case "Browser.setPermission": {
      const name = params.permission?.name;
      if (name) await applyPermission(name, params.setting ?? "granted", params.origin);
      return {};
    }

    case "Browser.grantPermissions": {
      for (const name of params.permissions ?? []) {
        await applyPermission(name, "granted", params.origin);
      }
      return {};
    }

    case "Browser.resetPermissions": {
      if (chrome.contentSettings) {
        for (const key of new Set(Object.values(CONTENT_SETTING_MAP))) {
          try { await chrome.contentSettings[key]?.clear({}); } catch {}
        }
      }
      return {};
    }

    case "Browser.setDownloadBehavior":
      return {};

    case "Storage.getCookies": {
      const list = await chrome.cookies.getAll({});
      return { cookies: list.map(chromeCookieToCdp) };
    }

    case "Storage.setCookies": {
      for (const c of params.cookies ?? []) {
        const domain = (c.domain || "").replace(/^\./, "");
        const url = c.url || `${c.secure ? "https" : "http"}://${domain}${c.path || "/"}`;
        const details = { url, name: c.name, value: c.value };
        if (c.domain) details.domain = c.domain;
        if (c.path) details.path = c.path;
        if (c.secure !== undefined) details.secure = !!c.secure;
        if (c.httpOnly !== undefined) details.httpOnly = !!c.httpOnly;
        if (c.expires !== undefined && c.expires > 0) details.expirationDate = c.expires;
        const ss = cdpSameSiteToChrome(c.sameSite);
        if (ss) details.sameSite = ss;
        await chrome.cookies.set(details);
      }
      return {};
    }

    case "Storage.clearCookies": {
      const list = await chrome.cookies.getAll({});
      for (const c of list) {
        const domain = (c.domain || "").replace(/^\./, "");
        const url = `${c.secure ? "https" : "http"}://${domain}${c.path || "/"}`;
        await chrome.cookies.remove({ url, name: c.name }).catch(() => {});
      }
      return {};
    }

    case "Target.setDiscoverTargets": {
      discovering = !!params.discover;
      announcedTargets.clear();
      if (discovering) {
        const { targetInfos } = await handleBrowserCommand("Target.getTargets");
        for (const targetInfo of targetInfos) {
          announcedTargets.add(targetInfo.targetId);
          send({ method: "Target.targetCreated", params: { targetInfo } });
        }
      }
      return {};
    }

    case "Target.setAutoAttach":
      return {};

    case "Target.getTargets": {
      const dbg = await syncDebuggerTargets();
      const tabs = await chrome.tabs.query({});
      const seenTabs = new Set();
      const targetInfos = [];
      for (const tab of tabs) {
        seenTabs.add(tab.id);
        const tid = await ensureTargetId(tab.id);
        targetInfos.push(tabTargetInfo(tab, tid));
      }
      for (const t of dbg) {
        if (typeof t.tabId === "number" && seenTabs.has(t.tabId)) continue;
        if (!t.id) continue;
        targetInfos.push({
          targetId: t.id,
          type: t.type || "other",
          title: t.title ?? "",
          url: t.url ?? "",
          attached: !!t.attached,
          canAccessOpener: false,
          browserContextId: "default",
        });
      }
      return { targetInfos };
    }

    case "Target.getTargetInfo": {
      let tabId = params.targetId ? targetToTab.get(params.targetId) : undefined;
      if (tabId === undefined && params.targetId) {
        await syncDebuggerTargets();
        tabId = targetToTab.get(params.targetId);
      }
      if (tabId !== undefined) {
        const tab = await chrome.tabs.get(tabId);
        return { targetInfo: tabTargetInfo(tab, params.targetId) };
      }
      const dbg = await syncDebuggerTargets();
      const hit = dbg.find((t) => t.id === params.targetId);
      if (!hit) throw new Error(`No target with given id found`);
      return {
        targetInfo: {
          targetId: hit.id,
          type: hit.type || "other",
          title: hit.title ?? "",
          url: hit.url ?? "",
          attached: !!hit.attached,
          canAccessOpener: false,
          browserContextId: "default",
        },
      };
    }

    case "Target.createTarget": {
      const url = params.url || "about:blank";
      const active = !params.background;
      let tab;
      if (params.newWindow) {
        const w = await chrome.windows.create({ url, focused: active });
        tab = w.tabs?.[0];
      } else {
        try {
          tab = await chrome.tabs.create({ url, active });
        } catch {
          const w = await chrome.windows.create({ url, focused: active });
          tab = w.tabs?.[0];
        }
      }
      if (!tab) throw new Error("Failed to create target");
      const targetId = await ensureTargetId(tab.id);
      announceTargetCreated(tab, targetId);
      return { targetId };
    }

    case "Target.closeTarget": {
      let tabId = targetToTab.get(params.targetId);
      if (tabId === undefined) {
        await syncDebuggerTargets();
        tabId = targetToTab.get(params.targetId);
      }
      if (tabId === undefined) return { success: false };
      cleanupTabSessions(tabId, false);
      await chrome.debugger.detach({ tabId }).catch(() => {});
      try {
        await chrome.tabs.remove(tabId);
        return { success: true };
      } catch {
        return { success: false };
      }
    }

    case "Target.activateTarget": {
      let tabId = targetToTab.get(params.targetId);
      if (tabId === undefined) {
        await syncDebuggerTargets();
        tabId = targetToTab.get(params.targetId);
      }
      if (tabId === undefined) throw new Error("No target with given id found");
      const tab = await chrome.tabs.update(tabId, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      return {};
    }

    case "Target.attachToBrowserTarget": {
      const sessionId = `hb-b-${++sessionSeq}`;
      sessions.set(sessionId, { kind: "browser" });
      return { sessionId };
    }

    case "Target.attachToTarget": {
      const targetId = params.targetId;
      let tabId = targetToTab.get(targetId);
      if (tabId === undefined) {
        await syncDebuggerTargets();
        tabId = targetToTab.get(targetId);
      }
      if (tabId !== undefined) {
        let set = tabSessions.get(tabId);
        if (!set || set.size === 0) {
          try {
            await chrome.debugger.attach({ tabId }, "1.3");
          } catch (e) {
            if (!/already attached/i.test(String(e?.message))) throw e;
          }
          set = new Set();
          tabSessions.set(tabId, set);
        }
        const sessionId = `hb-s-${++sessionSeq}`;
        set.add(sessionId);
        sessions.set(sessionId, { kind: "tab", tabId, targetId });
        return { sessionId };
      }
      // Non-tab target (e.g. worker / iframe)
      let set = targetSessions.get(targetId);
      if (!set || set.size === 0) {
        try {
          await chrome.debugger.attach({ targetId }, "1.3");
        } catch (e) {
          if (!/already attached/i.test(String(e?.message))) throw e;
        }
        set = new Set();
        targetSessions.set(targetId, set);
      }
      const sessionId = `hb-s-${++sessionSeq}`;
      set.add(sessionId);
      sessions.set(sessionId, { kind: "target", targetId });
      return { sessionId };
    }

    case "Target.detachFromTarget": {
      return detachSession(params.sessionId);
    }

    default:
      throw new Error(JSON.stringify({ code: -32601, message: `'${method}' wasn't found` }));
  }
}

async function detachSession(sid) {
  if (!sid) return {};
  const child = childToRoot.get(sid);
  if (child) {
    childToRoot.delete(sid);
    const root = child.tabId !== undefined ? { tabId: child.tabId } : { targetId: child.targetId };
    await chrome.debugger.sendCommand(root, "Target.detachFromTarget", { sessionId: sid }).catch(() => {});
    return {};
  }
  const entry = sessions.get(sid);
  if (!entry) return {};
  sessions.delete(sid);
  if (entry.kind === "browser") return {};
  if (entry.kind === "tab") {
    const set = tabSessions.get(entry.tabId);
    if (set) {
      set.delete(sid);
      for (const [childSid, info] of childToRoot) {
        if (info.parentSessionId === sid) childToRoot.delete(childSid);
      }
      if (set.size === 0) {
        tabSessions.delete(entry.tabId);
        await chrome.debugger.detach({ tabId: entry.tabId }).catch(() => {});
      }
    }
    return {};
  }
  if (entry.kind === "target") {
    const set = targetSessions.get(entry.targetId);
    if (set) {
      set.delete(sid);
      if (set.size === 0) {
        targetSessions.delete(entry.targetId);
        await chrome.debugger.detach({ targetId: entry.targetId }).catch(() => {});
      }
    }
  }
  return {};
}

async function setTabMotionRate(debuggee, playbackRate) {
  const rate = Number(playbackRate);
  if (!Number.isFinite(rate) || rate < 0) return {};
  const collapse = rate >= 100;
  const expr = `(() => {
    try {
      for (const a of document.getAnimations()) {
        try { a.playbackRate = ${JSON.stringify(rate)}; } catch {}
      }
      const id = "__hb_instant_motion";
      let el = document.getElementById(id);
      if (${collapse}) {
        if (!el) {
          el = document.createElement("style");
          el.id = id;
          el.textContent = "*, *::before, *::after { animation-duration: 0.001ms !important; animation-delay: 0ms !important; transition-duration: 0.001ms !important; transition-delay: 0ms !important; scroll-behavior: auto !important; }";
          (document.head || document.documentElement).appendChild(el);
        }
      } else if (el) {
        el.remove();
      }
    } catch {}
  })()`;
  await chrome.debugger.sendCommand(debuggee, "Runtime.evaluate", { expression: expr, returnByValue: true }).catch(() => {});
  return {};
}

async function handleCdpCommand(msg) {
  const { method, params = {}, sessionId } = msg;
  if (!sessionId || method.startsWith("Browser.")) return handleBrowserCommand(method, params);

  if (method === "Target.detachFromTarget") {
    return detachSession(params.sessionId || sessionId);
  }

  const entry = sessions.get(sessionId);
  if (entry) {
    if (entry.kind === "browser") return handleBrowserCommand(method, params);
    const debuggee = entry.kind === "tab" ? { tabId: entry.tabId } : { targetId: entry.targetId };
    if (method === "Animation.enable") return {};
    if (method === "Animation.setPlaybackRate") return setTabMotionRate(debuggee, params.playbackRate ?? 1);
    return (await chrome.debugger.sendCommand(debuggee, method, params)) ?? {};
  }

  const child = childToRoot.get(sessionId);
  if (child) {
    const debuggee = child.tabId !== undefined
      ? { tabId: child.tabId, sessionId }
      : { targetId: child.targetId, sessionId };
    if (method === "Animation.enable") return {};
    if (method === "Animation.setPlaybackRate") return setTabMotionRate(debuggee, params.playbackRate ?? 1);
    return (await chrome.debugger.sendCommand(debuggee, method, params)) ?? {};
  }

  throw new Error(JSON.stringify({ code: -32001, message: "Session with given id not found." }));
}

// ---------- Event forwarding ----------

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const p = params ?? {};
  if (source.sessionId) {
    if (method === "Target.attachedToTarget" && p.sessionId) {
      childToRoot.set(p.sessionId, { tabId: source.tabId, targetId: source.targetId, parentSessionId: source.sessionId });
    } else if (method === "Target.detachedFromTarget" && p.sessionId) {
      childToRoot.delete(p.sessionId);
    }
    send({ method, params: p, sessionId: source.sessionId });
    return;
  }
  const set = source.tabId !== undefined ? tabSessions.get(source.tabId) : targetSessions.get(source.targetId);
  if (!set || set.size === 0) return;
  if (method === "Target.attachedToTarget" && p.sessionId) {
    childToRoot.set(p.sessionId, { tabId: source.tabId, targetId: source.targetId, parentSessionId: [...set][0] });
  } else if (method === "Target.detachedFromTarget" && p.sessionId) {
    childToRoot.delete(p.sessionId);
  }
  for (const sid of set) {
    send({ method, params: p, sessionId: sid });
  }
});

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId !== undefined) cleanupTabSessions(source.tabId, true);
  else if (source.targetId !== undefined) cleanupTargetSessions(source.targetId, true);
});

chrome.tabs.onCreated.addListener(async (tab) => {
  if (!ws || ws.readyState !== WebSocket.OPEN || !discovering) return;
  const tid = await ensureTargetId(tab.id);
  announceTargetCreated(tab, tid);
});

chrome.tabs.onUpdated.addListener(async (tabId, change, tab) => {
  if (!ws || ws.readyState !== WebSocket.OPEN || !discovering) return;
  if (change.url === undefined && change.title === undefined && change.status !== "complete") return;
  const tid = await ensureTargetId(tabId);
  send({ method: "Target.targetInfoChanged", params: { targetInfo: tabTargetInfo(tab, tid) } });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  const tid = tabToTarget.get(tabId);
  tabToTarget.delete(tabId);
  if (tid) {
    targetToTab.delete(tid);
    announcedTargets.delete(tid);
  }
  cleanupTabSessions(tabId, true);
  if (ws && ws.readyState === WebSocket.OPEN && discovering && tid) {
    send({ method: "Target.targetDestroyed", params: { targetId: tid } });
  }
});

chrome.downloads.onDeterminingFilename?.addListener((item) => {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  announcedDownloads.add(item.id);
  send({
    __hbDownload: "created",
    id: item.id,
    url: item.finalUrl || item.url || "",
    suggestedFilename: item.filename || "download",
  });
});

chrome.downloads.onCreated.addListener((item) => {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (item.filename && !announcedDownloads.has(item.id)) {
    announcedDownloads.add(item.id);
    send({
      __hbDownload: "created",
      id: item.id,
      url: item.finalUrl || item.url || "",
      suggestedFilename: item.filename,
    });
  }
});

chrome.downloads.onChanged.addListener(async (delta) => {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (delta.filename?.current && !announcedDownloads.has(delta.id)) {
    const [d] = await chrome.downloads.search({ id: delta.id });
    if (d) {
      announcedDownloads.add(d.id);
      send({
        __hbDownload: "created",
        id: d.id,
        url: d.finalUrl || d.url || "",
        suggestedFilename: d.filename || "download",
      });
    }
  }
  if (!delta.state || (delta.state.current !== "complete" && delta.state.current !== "interrupted")) return;
  const [d] = await chrome.downloads.search({ id: delta.id });
  if (!d) return;
  if (!announcedDownloads.has(d.id)) {
    announcedDownloads.add(d.id);
    send({
      __hbDownload: "created",
      id: d.id,
      url: d.finalUrl || d.url || "",
      suggestedFilename: d.filename || "download",
    });
  }
  announcedDownloads.delete(d.id);
  send({
    __hbDownload: "done",
    id: d.id,
    state: d.state,
    filename: d.filename || "",
    totalBytes: d.totalBytes ?? 0,
    bytesReceived: d.bytesReceived ?? 0,
  });
});

// ---------- Bridge WebSocket lifecycle ----------

export function connectCdpBridge(url) {
  if (!url) return { connected: false };
  if (ws && wsUrl === url && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return { connected: true };
  }
  const prev = ws;
  ws = null;
  wsUrl = url;
  if (prev) try { prev.close(); } catch {}

  const sock = new WebSocket(url);
  ws = sock;
  sock.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(typeof ev.data === "string" ? ev.data : ""); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.ping) {
      send({ pong: 1 });
      return;
    }
    if (typeof msg.method !== "string") return;
    handleCdpCommand(msg).then(
      (result) => send({ id: msg.id, result: result ?? {} }),
      (err) => send({ id: msg.id, error: toCdpError(err) }),
    );
  };
  sock.onclose = () => {
    if (ws === sock) {
      ws = null;
      detachAll().catch(() => {});
    }
  };
  sock.onerror = () => {};
  return { connected: true };
}
