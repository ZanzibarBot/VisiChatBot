// ==UserScript==
// @name         VisiChatBot
// @namespace    visichatbot
// @version      0.3.0
// @description  Timegrabber AU2
// @author       Zanzibar
// @match        https://www.netstationen.dk/visi/client.asp*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  "use strict";

  if (window.__visiWsInspectorLoaded) return;
  window.__visiWsInspectorLoaded = true;

  const NativeWebSocket = window.WebSocket;
  if (!NativeWebSocket) return;
  const CHAT_FN_KEY = ["on", "Chat", "Type"].join("");

  const state = {
    socket: null,
    identity: null,
    autochat: {
      minSec: 900,
      maxSec: 1000,
      message: "",
      running: false,
      timerId: null,
      nextDelayMs: null,
    },
    logLines: [],
    nextId: 1,
    ui: null,
    renderQueued: false,
  };

  function nowStamp() {
    return new Date().toLocaleTimeString();
  }

  function stateName(readyState) {
    switch (readyState) {
      case 0:
        return "CONNECTING";
      case 1:
        return "OPEN";
      case 2:
        return "CLOSING";
      case 3:
        return "CLOSED";
      default:
        return String(readyState);
    }
  }

  function normalizeProtocols(protocols) {
    if (protocols == null) return undefined;
    if (Array.isArray(protocols)) return protocols.slice();
    return protocols;
  }

  function describeProtocols(protocols) {
    if (protocols == null) return "";
    if (Array.isArray(protocols)) return protocols.join(", ");
    return String(protocols);
  }

  function summarizeData(data) {
    if (typeof data === "string") {
      const compact = data.replace(/\s+/g, " ").slice(0, 180);
      return { kind: "text", size: data.length, preview: compact };
    }
    if (data instanceof ArrayBuffer) {
      return { kind: "arraybuffer", size: data.byteLength, preview: "ArrayBuffer(" + data.byteLength + ")" };
    }
    if (typeof Blob !== "undefined" && data instanceof Blob) {
      return { kind: "blob", size: data.size, preview: "Blob(" + data.size + ")" };
    }
    if (ArrayBuffer.isView(data)) {
      const ctor = data.constructor && data.constructor.name ? data.constructor.name : "TypedArray";
      return { kind: ctor, size: data.byteLength, preview: ctor + "(" + data.byteLength + ")" };
    }
    return { kind: typeof data, size: 0, preview: String(data) };
  }

  function addLog(line) {
    state.logLines.push("[" + nowStamp() + "] " + line);
    if (state.logLines.length > 400) {
      state.logLines.splice(0, state.logLines.length - 400);
    }
    queueRender();
  }

  function randomDelay(minMs, maxMs) {
    const min = Math.floor(minMs);
    const max = Math.floor(maxMs);
    if (max <= min) return min;
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }

  function stopAutochat(reason) {
    if (state.autochat.timerId) {
      clearTimeout(state.autochat.timerId);
      state.autochat.timerId = null;
    }
    state.autochat.nextDelayMs = null;
    if (state.autochat.running) {
      state.autochat.running = false;
      addLog("autochat stopped" + (reason ? " (" + reason + ")" : ""));
    } else {
      queueRender();
    }
  }

  function getChatSender() {
    const fn = window[CHAT_FN_KEY];
    return typeof fn === "function" ? fn : null;
  }

  function callChatSender(message) {
    const fn = getChatSender();
    if (!fn) return false;
    fn.call(window, message);
    return true;
  }

  function sendAutochatMessage() {
    const message = state.autochat.message;
    if (!message) {
      stopAutochat("message is empty");
      return false;
    }
    if (!getChatSender()) {
      stopAutochat("not found");
      return false;
    }
    try {
      callChatSender(message);
      return true;
    } catch (err) {
      stopAutochat("failed");
      addLog("autochat failed: " + (err && err.message ? err.message : err));
      return false;
    }
  }

  function scheduleNextAutochat() {
    if (!state.autochat.running) return;
    const minSec = Number(state.autochat.minSec);
    const maxSec = Number(state.autochat.maxSec);
    if (!Number.isFinite(minSec) || !Number.isFinite(maxSec) || minSec < 0 || maxSec < 0) {
      stopAutochat("invalid interval");
      return;
    }

    const minMs = Math.round(Math.min(minSec, maxSec) * 1000);
    const maxMs = Math.round(Math.max(minSec, maxSec) * 1000);
    const delay = randomDelay(minMs, maxMs);
    state.autochat.nextDelayMs = delay;
    state.autochat.timerId = setTimeout(function () {
      state.autochat.timerId = null;
      state.autochat.nextDelayMs = null;
      if (!state.autochat.running) return;
      if (sendAutochatMessage()) {
        scheduleNextAutochat();
      }
    }, delay);
    queueRender();
  }

  function startAutochat() {
    if (state.autochat.running) return;
    if (!String(state.autochat.message || "").trim()) {
      addLog("autochat not started: message is empty");
      return;
    }
    if (!getChatSender()) {
      addLog("autochat not started: not found");
      return;
    }

    state.autochat.running = true;
    addLog("autochat started range=" + state.autochat.minSec + "-" + state.autochat.maxSec + "s");
    scheduleNextAutochat();
  }

  function sendOneNow() {
    if (!String(state.autochat.message || "").trim()) {
      addLog("send one failed: message is empty");
      return;
    }
    if (!getChatSender()) {
      addLog("send one failed: not found");
      return;
    }
    sendAutochatMessage();
  }

  function parseLoginIdentity(text) {
    if (typeof text !== "string") return null;
    const match = text.match(/^(\d+),(\d+),([^,]+),([^,]+),/);
    if (!match) return null;

    const sessionId = match[1];
    const userId = match[2];
    const actorField = match[3];
    const username = match[4];

    if (actorField.indexOf("ServerVisiPlayer") === -1) return null;
    if (!sessionId || !userId || !username) return null;

    return {
      sessionId: sessionId,
      userId: userId,
      username: username,
    };
  }

  function parseHourPacket(text) {
    if (typeof text !== "string") return null;
    if (text.substr(0, 7) !== "3,hour,") return null;
    const params = text.substr(7).split(":");
    const hour = params[0];
    const token = params[1];
    if (!hour || !token) return null;
    return { hour: hour, token: token };
  }

  function updateSocket(patch) {
    if (!state.socket) return;
    Object.assign(state.socket, patch);
    queueRender();
  }

  function trackPageSocket(ws, meta) {
    const entry = {
      id: "ws-" + state.nextId++,
      ws: ws,
      url: String(meta.url || ""),
      protocols: normalizeProtocols(meta.protocols),
      createdAt: Date.now(),
      status: stateName(ws.readyState),
      lastEvent: "created",
    };

    if (state.socket && state.socket.ws !== ws) {
      stopAutochat("socket replaced");
      addLog("page socket replaced (" + state.socket.id + " -> " + entry.id + ")");
    }

    state.socket = entry;
    addLog("page " + entry.id + " created -> " + entry.url);

    const originalSend = ws.send;
    if (typeof originalSend === "function") {
      ws.send = function (data) {
        const info = summarizeData(data);
        addLog("page " + entry.id + " send " + info.kind + (info.size ? " (" + info.size + ") " : " ") + info.preview);
        return originalSend.call(this, data);
      };
    }

    ws.addEventListener("open", function () {
      updateSocket({ status: "OPEN", lastEvent: "open" });
      addLog("page " + entry.id + " open");
    });

    ws.addEventListener("message", function (event) {
      const info = summarizeData(event.data);
      updateSocket({ lastEvent: "message", status: stateName(ws.readyState) });
      addLog("page " + entry.id + " recv " + info.kind + (info.size ? " (" + info.size + ") " : " ") + info.preview);

      if (typeof event.data === "string") {
        const hourPacket = parseHourPacket(event.data);
        if (hourPacket) {
          setTimeout(function () {
            try {
              const hourReply = "3,time," + hourPacket.token;
              WebSocket.prototype.send.call(entry.ws, hourReply);
              WebSocket.prototype.send.call(entry.ws, hourReply);
            } catch (err) {
              addLog("hour reply send failed: " + (err && err.message ? err.message : err));
            }
          }, 100);
        }

        const identity = parseLoginIdentity(event.data);
        if (
          identity &&
          (!state.identity ||
            state.identity.sessionId !== identity.sessionId ||
            state.identity.userId !== identity.userId ||
            state.identity.username !== identity.username)
        ) {
          state.identity = identity;
          addLog("identity found session=" + identity.sessionId + " user=" + identity.userId + " name=" + identity.username);
          queueRender();
        }
      }
    });

    ws.addEventListener("error", function () {
      updateSocket({ lastEvent: "error", status: stateName(ws.readyState) });
      addLog("page " + entry.id + " error");
    });

    ws.addEventListener("close", function (event) {
      updateSocket({ status: "CLOSED", lastEvent: "close" });
      if (state.socket && state.socket.ws === ws) {
        stopAutochat("socket closed");
      }
      addLog("page " + entry.id + " close code=" + event.code + " clean=" + event.wasClean);
    });

    queueRender();
  }

  class HookedWebSocket extends NativeWebSocket {
    constructor(url, protocols) {
      if (arguments.length > 1) {
        super(url, protocols);
      } else {
        super(url);
      }
      trackPageSocket(this, { url: url, protocols: protocols });
    }
  }

  try {
    Object.defineProperty(HookedWebSocket, "name", { value: "WebSocket" });
  } catch (_err) {
    // Non-critical.
  }

  window.WebSocket = HookedWebSocket;
  addLog("WebSocket hook installed (passive)");

  function ensureUi() {
    if (state.ui && document.contains(state.ui.panel)) return;
    if (!document.documentElement) return;

    const panel = document.createElement("div");
    panel.id = "visi-ws-panel";
    panel.innerHTML = [
      '<div class="visi-ws-header">',
      '  <strong>VisiChatBot</strong>',
      '  <div class="visi-ws-header-actions">',
      '    <button type="button" data-action="clear-log">Clear log</button>',
      '    <button type="button" data-action="toggle">_</button>',
      "  </div>",
      "</div>",
      '<div class="visi-ws-body">',
      '  <details class="visi-ws-dropdown">',
      '    <summary class="visi-ws-section-title">Socket</summary>',
      '    <div class="visi-ws-socket" data-role="socket"></div>',
      "  </details>",
      '  <div class="visi-ws-section-title">Au2</div>',
      '  <div class="visi-ws-autochat">',
      '    <div class="visi-ws-autochat-grid">',
      '      <label>From sec<input type="number" min="0" step="0.1" data-action="autochat-min"></label>',
      '      <label>To sec<input type="number" min="0" step="0.1" data-action="autochat-max"></label>',
      '    </div>',
      '    <label class="visi-ws-autochat-message">Message<input type="text" data-action="autochat-message" placeholder="chat message"></label>',
      '    <div class="visi-ws-autochat-actions">',
      '      <button type="button" data-action="autochat-start">Start</button>',
      '      <button type="button" data-action="autochat-stop">Stop</button>',
      '      <button type="button" data-action="autochat-send-one">Send</button>',
      '      <span class="visi-ws-autochat-status" data-role="autochat-status"></span>',
      "    </div>",
      "  </div>",
      '  <details class="visi-ws-log-wrap">',
      '    <summary class="visi-ws-section-title">Log</summary>',
      '    <pre class="visi-ws-log" data-role="log"></pre>',
      "  </details>",
      "</div>",
    ].join("");

    const style = document.createElement("style");
    style.textContent = [
      "#visi-ws-panel {",
      "  position: fixed;",
      "  top: 6px;",
      "  right: 6px;",
      "  width: min(320px, calc(100vw - 12px));",
      "  max-width: calc(100vw - 12px);",
      "  max-height: calc(100vh - 12px);",
      "  z-index: 2147483647;",
      "  background: rgba(14, 18, 24, 0.96);",
      "  color: #e7ecf3;",
      "  border: 1px solid #41526a;",
      "  border-radius: 10px;",
      "  box-shadow: 0 12px 28px rgba(0,0,0,0.45);",
      "  font: 12px/1.35 Consolas, \"Courier New\", monospace;",
      "  overflow: hidden;",
      "}",
      "#visi-ws-panel * { box-sizing: border-box; }",
      "#visi-ws-panel button {",
      "  background: #203044;",
      "  color: #f2f7ff;",
      "  border: 1px solid #4d6480;",
      "  border-radius: 6px;",
      "  padding: 4px 8px;",
      "  cursor: pointer;",
      "  font: inherit;",
      "}",
      "#visi-ws-panel button:hover { background: #2a3f5a; }",
      ".visi-ws-header {",
      "  display: flex;",
      "  justify-content: space-between;",
      "  align-items: center;",
      "  gap: 6px;",
      "  padding: 7px 8px;",
      "  background: linear-gradient(180deg, #253547, #1a2532);",
      "  border-bottom: 1px solid #38495d;",
      "}",
      ".visi-ws-header strong { font-size: 13px; letter-spacing: 0.2px; }",
      ".visi-ws-header-actions { display: flex; gap: 6px; }",
      ".visi-ws-body { padding: 6px; display: grid; gap: 6px; }",
      ".visi-ws-section-title {",
      "  font-weight: 700;",
      "  color: #b9ccdf;",
      "  text-transform: uppercase;",
      "  letter-spacing: 0.6px;",
      "  font-size: 11px;",
      "}",
      ".visi-ws-socket {",
      "  border: 1px solid #33485f;",
      "  border-radius: 8px;",
      "  background: rgba(11, 16, 22, 0.8);",
      "  padding: 6px;",
      "  white-space: normal;",
      "  word-break: break-all;",
      "  user-select: text;",
      "  -webkit-user-select: text;",
      "}",
      ".visi-ws-socket .line1 {",
      "  display: flex;",
      "  justify-content: space-between;",
      "  gap: 6px;",
      "  margin-bottom: 2px;",
      "}",
      ".visi-ws-socket .label { font-weight: 700; }",
      ".visi-ws-socket .status { color: #a6c4e4; }",
      ".visi-ws-socket .url { color: #d3deeb; margin-top: 4px; }",
      ".visi-ws-socket .meta { color: #9db1c6; margin-top: 4px; }",
      ".visi-ws-socket .identity { color: #cfe4ff; margin-top: 4px; }",
      ".visi-ws-autochat {",
      "  border: 1px solid #33485f;",
      "  border-radius: 8px;",
      "  background: rgba(11, 16, 22, 0.8);",
      "  padding: 6px;",
      "  display: grid;",
      "  gap: 6px;",
      "}",
      ".visi-ws-autochat-grid {",
      "  display: grid;",
      "  grid-template-columns: 1fr 1fr;",
      "  gap: 6px;",
      "}",
      ".visi-ws-autochat label {",
      "  display: grid;",
      "  gap: 4px;",
      "  color: #c9d7e6;",
      "}",
      ".visi-ws-autochat input {",
      "  width: 100%;",
      "  background: #0f1720;",
      "  color: #eef4fb;",
      "  border: 1px solid #3f556e;",
      "  border-radius: 6px;",
      "  padding: 5px 7px;",
      "  font: inherit;",
      "}",
      ".visi-ws-autochat-message {",
      "  grid-column: 1 / -1;",
      "}",
      ".visi-ws-autochat-actions {",
      "  display: flex;",
      "  align-items: center;",
      "  gap: 6px;",
      "  flex-wrap: wrap;",
      "}",
      ".visi-ws-autochat-status { color: #b9ccdf; }",
      ".visi-ws-dropdown, .visi-ws-log-wrap { display: grid; gap: 6px; }",
      ".visi-ws-dropdown > summary, .visi-ws-log-wrap > summary { cursor: pointer; list-style: none; }",
      ".visi-ws-dropdown > summary::-webkit-details-marker, .visi-ws-log-wrap > summary::-webkit-details-marker { display: none; }",
      ".visi-ws-dropdown > summary::after, .visi-ws-log-wrap > summary::after { content: ' [+]'; color: #8ea3b8; }",
      ".visi-ws-dropdown[open] > summary::after, .visi-ws-log-wrap[open] > summary::after { content: ' [-]'; }",
      ".visi-ws-log {",
      "  margin: 0;",
      "  min-height: 100px;",
      "  max-height: 180px;",
      "  overflow: auto;",
      "  padding: 8px;",
      "  border: 1px solid #33485f;",
      "  border-radius: 8px;",
      "  background: rgba(11, 16, 22, 0.85);",
      "  white-space: pre-wrap;",
      "  word-break: break-word;",
      "  user-select: text;",
      "  -webkit-user-select: text;",
      "  cursor: text;",
      "}",
      "#visi-ws-panel.is-collapsed .visi-ws-body { display: none; }",
    ].join("\n");

    panel.addEventListener("click", function (event) {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const action = target.getAttribute("data-action");
      if (action === "toggle") {
        panel.classList.toggle("is-collapsed");
        return;
      }
      if (action === "clear-log") {
        state.logLines = [];
        queueRender();
        return;
      }
      if (action === "autochat-start") {
        startAutochat();
        return;
      }
      if (action === "autochat-stop") {
        stopAutochat("manual");
        return;
      }
      if (action === "autochat-send-one") {
        sendOneNow();
        return;
      }
    });

    panel.addEventListener("input", function (event) {
      const target = event.target;
      if (!(target instanceof HTMLInputElement)) return;
      const action = target.getAttribute("data-action");
      if (action === "autochat-min") {
        state.autochat.minSec = target.value === "" ? "" : Number(target.value);
        if (state.autochat.running) {
          addLog("autochat min updated to " + target.value + "s (applies next send)");
        }
        queueRender();
        return;
      }
      if (action === "autochat-max") {
        state.autochat.maxSec = target.value === "" ? "" : Number(target.value);
        if (state.autochat.running) {
          addLog("autochat max updated to " + target.value + "s (applies next send)");
        }
        queueRender();
        return;
      }
      if (action === "autochat-message") {
        state.autochat.message = target.value;
        queueRender();
      }
    });

    document.documentElement.appendChild(style);
    document.documentElement.appendChild(panel);
    state.ui = {
      panel: panel,
      socket: panel.querySelector('[data-role="socket"]'),
      log: panel.querySelector('[data-role="log"]'),
      autochatMin: panel.querySelector('input[data-action="autochat-min"]'),
      autochatMax: panel.querySelector('input[data-action="autochat-max"]'),
      autochatMessage: panel.querySelector('input[data-action="autochat-message"]'),
      autochatStatus: panel.querySelector('[data-role="autochat-status"]'),
    };

    if (state.ui.autochatMin) state.ui.autochatMin.value = String(state.autochat.minSec);
    if (state.ui.autochatMax) state.ui.autochatMax.value = String(state.autochat.maxSec);
    if (state.ui.autochatMessage) state.ui.autochatMessage.value = state.autochat.message;

    queueRender();
  }

  function queueRender() {
    if (state.renderQueued) return;
    state.renderQueued = true;
    setTimeout(function () {
      state.renderQueued = false;
      ensureUi();
      render();
    }, 0);
  }

  function render() {
    if (!state.ui) return;

    if (state.ui.socket) {
      if (!state.socket) {
        state.ui.socket.innerHTML = '<div class="meta">Waiting for WebSocket activity...</div>';
      } else {
        const protocols = describeProtocols(state.socket.protocols);
        const meta = [
          "id=" + state.socket.id,
          "last=" + state.socket.lastEvent,
          protocols ? "proto=" + protocols : "",
        ].filter(Boolean).join(" | ");
        const identityText = state.identity
          ? "session=" + state.identity.sessionId + " | user=" + state.identity.userId
          : "Identity: waiting...";

        state.ui.socket.innerHTML = [
          '<div class="line1">',
          '  <span class="label">page</span>',
          '  <span class="status">' + escapeHtml(state.socket.status) + "</span>",
          "</div>",
          '<div class="url">' + escapeHtml(state.socket.url) + "</div>",
          '<div class="meta">' + escapeHtml(meta) + "</div>",
          '<div class="identity">' + escapeHtml(identityText) + "</div>",
        ].join("");
      }
    }

    if (state.ui.log) {
      state.ui.log.textContent = state.logLines.join("\n");
    }

    if (state.ui.autochatStatus) {
      if (state.autochat.running) {
        const waitText = state.autochat.nextDelayMs != null ? " next " + (state.autochat.nextDelayMs / 1000).toFixed(2) + "s" : "";
        state.ui.autochatStatus.textContent = "Running" + waitText;
      } else {
        state.ui.autochatStatus.textContent = "Stopped";
      }
    }
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", ensureUi, { once: true });
  } else {
    ensureUi();
  }

  setInterval(function () {
    ensureUi();
  }, 2000);
})();
