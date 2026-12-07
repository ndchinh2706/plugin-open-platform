/**
 * pcheat Reader — phone-side H5 plugin for MemoMind glasses.
 *
 * Two independent feeds from the pcheat server:
 *   • deck      GET /api/deck/:u + WS `deck` frames  -> the cheat-sheet / #MCQ key
 *   • messages  GET /api/messages/:u + WS `message`  -> the INBOX pane (Telegram relay)
 *
 * The HUD is split: chat pane on top, deck on the bottom. Two render paths:
 *   • text   — three firmware text objects (fast, no math)
 *   • bitmap — the whole frame rasterized on the phone (system font + MathJax
 *              for LaTeX) and pushed as GRAY_4 tiles via display.updateImage
 * `auto` picks bitmap only when the current screen contains math.
 */
import { createGMPlugin } from './vendor/gm-plugin-web-sdk.esm.js';
import {
  buildInboxLines,
  clampWindow,
  deckUrl,
  hasMath,
  messagesUrl,
  normalizeBase,
  normalizeUser,
  paginate,
  parseDeck,
  scrollWindow,
  parseDeckResponse,
  parseMessageFrame,
  parseMessages,
  parseTelegramUpdates,
  normalizeBotToken,
  statusLine,
  telegramUpdatesUrl,
  TEXT_COLS,
  TEXT_ROWS_FULL,
  TEXT_ROWS_SPLIT,
  wsUrl,
} from './pcheat-core.js';
import { renderHud } from './hud-render.js';

const DEFAULT_BASE = 'https://pt.nguyenchinh.dev';
const DEFAULT_USER = 'ndc';
const PREFS_KEY = 'pcheat.prefs';
const POLL_MS = 15_000;
const RECONNECT_MAX_MS = 10_000;
const MAX_MESSAGES = 8;
const CHAT_LINES = 4;

const BOX = {
  chat: { x: 6, y: 6, width: 588, height: 96 },
  deckSplit: { x: 6, y: 110, width: 588, height: 208 },
  deckFull: { x: 6, y: 6, width: 588, height: 312 },
  status: { x: 6, y: 322, width: 588, height: 22 },
};

const element = (selector) => document.querySelector(selector);
const ui = {
  server: element('#server'),
  username: element('#username'),
  apply: element('#apply'),
  refresh: element('#refresh'),
  prev: element('#prev'),
  next: element('#next'),
  split: element('#split'),
  renderMode: element('#render-mode'),
  tgToken: element('#tg-token'),
  tgChat: element('#tg-chat'),
  tgEnabled: element('#tg-enabled'),
  tgChip: element('#tg-chip'),
  dismissSec: element('#dismiss-sec'),
  bridgeChip: element('#bridge-chip'),
  liveChip: element('#live-chip'),
  deck: element('#stat-deck'),
  screen: element('#stat-screen'),
  source: element('#stat-source'),
  hud: element('#hud-preview'),
  hudStatus: element('#hud-status'),
  chat: element('#chat-preview'),
  log: element('#log'),
};

const state = {
  base: DEFAULT_BASE,
  user: DEFAULT_USER,
  deck: [],
  screens: [],
  index: 0,
  messages: [],
  tgMessages: [],
  inboxLines: [],
  inboxStart: 0,
  inboxHasMore: false,
  inboxCutoff: 0,
  lastInboxAt: 0,
  pendingStart: null,
  dismissSec: 20,
  chatLines: [],
  live: false,
  error: '',
  bridgeReady: false,
  split: true,
  renderMode: 'auto',
  tg: { token: '', chat: '', enabled: false, status: 'off' },
};

let gm;
let socket;
let runId = 0;
let retry = 0;
let reconnectTimer;
let pollTimer;
let drawTimer;
let drawPending = false;
let drawSeq = 0;
const logLines = [];

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------
function log(message) {
  logLines.unshift(`${new Date().toLocaleTimeString()} ${message}`);
  logLines.length = Math.min(logLines.length, 40);
  ui.log.textContent = logLines.join('\n');
}

function errorText(error) {
  return error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error);
}

function setChip(node, text, kind) {
  node.textContent = text;
  node.classList.toggle('ok', kind === 'ok');
  node.classList.toggle('bad', kind === 'bad');
}

function statusText() {
  const screen = state.screens[state.index];
  return statusLine({
    index: state.index,
    total: state.screens.length,
    pageIndex: screen ? screen.pageIndex : 0,
    pageCount: Math.max(state.deck.length, 1),
    live: state.live,
    error: state.error,
  });
}

function deckBox() {
  return state.split ? BOX.deckSplit : BOX.deckFull;
}

function phonePreviewText() {
  const screen = state.screens[state.index];
  const chat = state.chatLines.length ? state.chatLines.join('\n') : '(inbox trống)';
  return `${state.split ? `INBOX\n${chat}\n\n` : ''}${screen ? screen.text : '(chưa có deck)'}\n\n${statusText()}`;
}

function renderPhone() {
  ui.hud.textContent = phonePreviewText();
  ui.hudStatus.textContent = statusText();
  ui.chat.textContent = state.chatLines.length ? state.chatLines.join('\n') : '(trống)';
  ui.deck.textContent = `${state.deck.length} pages`;
  ui.screen.textContent = state.screens.length ? `${state.index + 1} / ${state.screens.length}` : '0 / 0';
  ui.source.textContent = state.live ? 'ws' : state.error ? 'rest (retry)' : '—';
  ui.prev.disabled = state.index <= 0;
  ui.next.disabled = state.index >= state.screens.length - 1;
  setChip(ui.liveChip, state.live ? 'Live' : 'Offline', state.live ? 'ok' : 'bad');
}

// ---------------------------------------------------------------------------
// Glasses drawing
// ---------------------------------------------------------------------------
function drawSoon() {
  if (drawPending) return;
  drawPending = true;
  drawTimer = setTimeout(() => { drawPending = false; drawNow(); }, 40);
}

function useBitmap() {
  if (state.renderMode === 'latex') return true;
  if (state.renderMode === 'text') return false;
  const screen = state.screens[state.index];
  return hasMath(screen ? screen.text : '');
}

function drawNow() {
  if (!gm || !state.bridgeReady) return;
  const screen = state.screens[state.index];
  const page = screen && screen.text ? screen.text : 'pcheat\n(chưa có deck)';
  const status = statusText();
  drawSeq += 1;
  const seq = drawSeq;

  if (useBitmap()) { void drawBitmap(page, status, seq); return; }
  drawText(page, status);
}

function drawText(page, status) {
  const chat = state.split
    ? { id: 3, ...BOX.chat, border: 0, radius: 0, text: `INBOX\n${state.chatLines.length ? state.chatLines.join('\n') : '(trống)'}` }
    : null;
  const deck = { id: 1, ...deckBox(), border: 0, radius: 0, text: page };
  const strip = { id: 2, ...BOX.status, border: 0, radius: 0, text: status };
  for (const object of [chat, deck, strip]) {
    if (!object) continue;
    void gm.display.updateText(object).catch((error) => log(`HUD text: ${errorText(error)}`));
  }
}

async function drawBitmap(page, status, seq) {
  let frame;
  try {
    frame = await renderHud({
      page,
      chatLines: state.split ? state.chatLines : [],
      status,
      split: state.split,
    });
  } catch (error) {
    log(`Render: ${errorText(error)}`);
    drawText(page, status);
    return;
  }
  if (seq !== drawSeq) return;
  for (const tile of frame.tiles) {
    if (seq !== drawSeq) return;
    try {
      await gm.display.updateImage({
        x: tile.x,
        y: tile.y,
        width: tile.width,
        height: tile.height,
        stride: tile.stride,
        dataBase64: toBase64(tile.pixels),
      });
    } catch (error) {
      log(`HUD tile ${tile.y}: ${errorText(error)}`);
      break;
    }
  }
}

function toBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function clearPage() {
  try { await gm.display.closePage(); } catch { /* device offline */ }
}

// ---------------------------------------------------------------------------
// Deck + chat state
// ---------------------------------------------------------------------------
function repaginate() {
  state.screens = paginate(state.deck, TEXT_COLS, state.split ? TEXT_ROWS_SPLIT : TEXT_ROWS_FULL);
  state.index = Math.max(0, Math.min(state.index, state.screens.length - 1));
}

function applyDeck(pages, source) {
  state.deck = pages;
  repaginate();
  state.error = '';
  if (source) log(`Deck: ${pages.length} page(s) / ${state.screens.length} screen(s) via ${source}`);
  renderPhone();
  drawSoon();
}

const CHAT_COLS = 66;

/**
 * Merge both feeds, keep the newest messages, wrap them into one line stream,
 * and show a 4-line window that the scroll timer advances. Messages older than
 * the last auto-dismiss are filtered so the REST inbox poll cannot resurrect
 * them.
 */
function rebuildChat() {
  const merged = [...state.messages, ...state.tgMessages]
    .filter((m) => (m.ts ?? 0) > state.inboxCutoff)
    .sort((a, b) => a.ts - b.ts)
    .slice(-MAX_MESSAGES);
  state.inboxLines = buildInboxLines(merged, CHAT_COLS);
  if (state.pendingStart !== null) {
    // Show the first line of the new content, then let the ticker scroll down.
    state.inboxStart = Math.min(state.pendingStart, Math.max(0, state.inboxLines.length - CHAT_LINES));
    state.pendingStart = null;
  }
  const window = clampWindow(state.inboxLines, state.inboxStart, CHAT_LINES);
  state.inboxStart = window.start;
  state.inboxHasMore = window.more;
  state.chatLines = window.lines;
}

function noteInboxActivity() {
  state.lastInboxAt = Date.now();
}

function sameMessages(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].ts !== b[i].ts || a[i].text !== b[i].text) return false;
  }
  return true;
}

function dismissInbox() {
  state.messages = [];
  state.tgMessages = [];
  state.inboxLines = [];
  state.chatLines = [];
  state.inboxStart = 0;
  state.inboxHasMore = false;
  state.inboxCutoff = Date.now();
  renderPhone();
  drawSoon();
  log('INBOX cleared');
}

let inboxTimer;
function startInboxTimer() {
  clearInterval(inboxTimer);
  inboxTimer = setInterval(() => {
    if (state.inboxHasMore) {
      const window = scrollWindow(state.inboxLines, state.inboxStart, CHAT_LINES);
      state.inboxStart = window.start;
      state.inboxHasMore = window.more;
      state.chatLines = window.lines;
      noteInboxActivity();               // reading time counts as activity
      renderPhone();
      drawSoon();
      return;
    }
    if (state.dismissSec > 0 && state.chatLines.length &&
        Date.now() - state.lastInboxAt > state.dismissSec * 1000) {
      dismissInbox();
    }
  }, 2000);
}

function addMessage(message) {
  if (!message || (message.to && message.to !== state.user)) return;
  const key = `${message.ts}|${message.from}|${message.text}`;
  if (state.messages.some((m) => `${m.ts}|${m.from}|${m.text}` === key)) return;
  state.messages = [...state.messages, { from: message.from, text: message.text, ts: message.ts }]
    .sort((a, b) => a.ts - b.ts)
    .slice(-MAX_MESSAGES);
  state.pendingStart = state.inboxLines.length;
  noteInboxActivity();
  rebuildChat();
  renderPhone();
  drawSoon();
}

function setMessages(list) {
  const next = list.slice(-MAX_MESSAGES);
  if (sameMessages(state.messages, next)) return;   // the REST poll must not refresh activity
  state.messages = next;
  state.pendingStart = state.inboxLines.length;
  noteInboxActivity();
  rebuildChat();
  renderPhone();
  drawSoon();
}

function step(delta) {
  if (!state.screens.length) return;
  const next = Math.max(0, Math.min(state.screens.length - 1, state.index + delta));
  if (next === state.index) return;
  state.index = next;
  renderPhone();
  drawSoon();
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------
function safeJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Telegram Bot API long-poll (same approach as the Rokid TelegramGlasses app).
// One consumer per bot: if another client polls the same token, Telegram answers
// 409 and the chip shows "bot bận".
// ---------------------------------------------------------------------------
let tgRun = 0;
let tgAbort;
let tgOffset = 0;

function setTgStatus(text, kind) {
  state.tg.status = text;
  setChip(ui.tgChip, `TG ${text}`, kind);
}

function stopTelegram() {
  tgRun += 1;
  try { tgAbort?.abort(); } catch { /* ignore */ }
  tgAbort = undefined;
}

function startTelegram() {
  stopTelegram();
  tgOffset = 0;
  if (!state.tg.enabled) { setTgStatus('off', null); return; }
  const token = normalizeBotToken(state.tg.token);
  if (!token) { setTgStatus('token?', 'bad'); return; }

  const run = tgRun;
  setTgStatus('wait', null);
  void (async () => {
    while (run === tgRun) {
      const url = telegramUpdatesUrl(token, tgOffset, 20);
      try {
        tgAbort = new AbortController();
        const response = await fetch(url, { cache: 'no-store', signal: tgAbort.signal });
        const body = await response.json().catch(() => null);
        if (run !== tgRun) return;
        if (!body?.ok) {
          const description = String(body?.description ?? `HTTP ${response.status}`);
          setTgStatus(/conflict/i.test(description) ? 'bot bận' : 'lỗi', 'bad');
          log(`Telegram: ${description}`);
          await sleep(5000);
          continue;
        }
        const { messages, nextOffset } = parseTelegramUpdates(body, state.tg.chat);
        if (nextOffset) tgOffset = nextOffset;
        if (messages.length) {
          state.tgMessages = [...state.tgMessages, ...messages].slice(-MAX_MESSAGES);
          state.pendingStart = state.inboxLines.length;
          noteInboxActivity();
          rebuildChat();
          renderPhone();
          drawSoon();
        }
        setTgStatus('on', 'ok');
      } catch {
        if (run !== tgRun) return;
        setTgStatus('lỗi', 'bad');
        await sleep(3000);
      }
    }
  })();
}

async function refreshOnce(user = state.user) {
  if (!state.base || !user) return;
  try {
    const response = await fetch(deckUrl(state.base, user), {
      cache: 'no-store',
      headers: { accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const pages = parseDeckResponse(await response.json());
    if (pages && state.user === user) applyDeck(pages, state.live ? 'rest' : 'rest (socket down)');
  } catch (error) {
    state.error = errorText(error);
    renderPhone();
    log(`REST: ${state.error}`);
  }
  void refreshMessages(user);
}

async function refreshMessages(user = state.user) {
  if (!state.base || !user) return;
  try {
    const response = await fetch(messagesUrl(state.base, user, MAX_MESSAGES), {
      cache: 'no-store',
      headers: { accept: 'application/json' },
    });
    if (!response.ok) return;
    const list = parseMessages(await response.json());
    if (list && state.user === user) setMessages(list);
  } catch { /* inbox is best-effort */ }
}

function stopTimers() {
  clearTimeout(reconnectTimer);
  clearInterval(pollTimer);
  pollTimer = undefined;
}

function closeSocket() {
  if (!socket) return;
  socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
  try { socket.close(1000, 'client'); } catch { /* ignore */ }
  socket = undefined;
}

function connect() {
  stopTimers();
  closeSocket();
  runId += 1;
  const run = runId;
  retry = 0;
  state.live = false;
  state.error = '';
  if (!state.base || !state.user) { renderPhone(); return; }

  const url = wsUrl(state.base, state.user, 'deck,messages');
  log(`WS ${url}`);

  try { socket = new WebSocket(url); } catch (error) { log(`WS: ${errorText(error)}`); scheduleReconnect(); return; }

  socket.onopen = () => {
    if (run !== runId) return;
    retry = 0;
    state.live = true;
    state.error = '';
    renderPhone();
    drawSoon();
    log('WS connected');
  };

  socket.onmessage = (event) => {
    if (run !== runId) return;
    const frame = safeJson(event.data);
    const deck = parseDeck(frame);
    if (deck) {
      if (!deck.username || deck.username === state.user) applyDeck(deck.pages, 'ws');
      return;
    }
    const message = parseMessageFrame(frame);
    if (message) addMessage(message);
  };

  socket.onclose = () => {
    if (run !== runId) return;
    state.live = false;
    renderPhone();
    drawSoon();
    log('WS closed');
    scheduleReconnect();
  };

  socket.onerror = () => { /* onclose follows */ };

  pollTimer = setInterval(() => { if (!state.live) void refreshOnce(); }, POLL_MS);
  void refreshOnce();
}

function scheduleReconnect() {
  if (!state.base || !state.user) return;
  const delay = Math.min(RECONNECT_MAX_MS, 250 * 2 ** retry++) * (0.75 + Math.random() / 2);
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, delay);
}

// ---------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------
function readLocalPrefs() {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY) ?? 'null'); } catch { return null; }
}

function writeLocalPrefs(prefs) {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* ignore */ }
}

async function loadPrefs() {
  let prefs = readLocalPrefs();
  try {
    const stored = await gm.storage.get(PREFS_KEY);
    if (stored && stored.value && typeof stored.value === 'object') prefs = { ...prefs, ...stored.value };
  } catch { /* storage is optional */ }
  if (prefs) {
    state.base = normalizeBase(prefs.base ?? state.base) || DEFAULT_BASE;
    state.user = normalizeUser(prefs.user ?? state.user) || DEFAULT_USER;
    if (typeof prefs.split === 'boolean') state.split = prefs.split;
    if (['auto', 'text', 'latex'].includes(prefs.renderMode)) state.renderMode = prefs.renderMode;
    if (prefs.telegram && typeof prefs.telegram === 'object') {
      state.tg.token = String(prefs.telegram.token ?? '');
      state.tg.chat = String(prefs.telegram.chat ?? '');
      state.tg.enabled = Boolean(prefs.telegram.enabled);
    }
    if (Number.isFinite(prefs.dismissSec)) state.dismissSec = Math.max(0, Math.min(3600, prefs.dismissSec));
  }
  ui.server.value = state.base;
  ui.username.value = state.user;
  ui.split.checked = state.split;
  ui.renderMode.value = state.renderMode;
  ui.tgToken.value = state.tg.token;
  ui.tgChat.value = state.tg.chat;
  ui.tgEnabled.checked = state.tg.enabled;
  ui.dismissSec.value = String(state.dismissSec);
}

async function savePrefs() {
  const prefs = {
    base: state.base,
    user: state.user,
    split: state.split,
    renderMode: state.renderMode,
    dismissSec: state.dismissSec,
    telegram: { token: state.tg.token, chat: state.tg.chat, enabled: state.tg.enabled },
  };
  writeLocalPrefs(prefs);
  try { await gm.storage.set(PREFS_KEY, prefs); } catch { /* storage is optional */ }
}

// ---------------------------------------------------------------------------
// Bridge + device events
// ---------------------------------------------------------------------------
async function subscribeEvents() {
  try {
    await gm.device.subscribeEvents(['button', 'imuGesture', 'connection']);
    log('Device events subscribed');
  } catch (error) {
    log(`Subscribe: ${errorText(error)}`);
  }

  gm.device.onButton((event) => {
    const action = event && event.action;
    if (action === 'single') step(1);
    else if (action === 'double') step(-1);
    else if (action === 'long') void refreshOnce();
  });

  gm.device.onGesture((event) => {
    if (!event || event.active === false) return;
    if (event.gesture === 'right') step(1);
    else if (event.gesture === 'left') step(-1);
    else if (event.gesture === 'nod') void refreshOnce();
  });

  gm.device.onConnection((event) => {
    if (event && event.connected) { renderPhone(); drawSoon(); }
  });
}

function wireLifecycle() {
  try {
    gm.on('runtime.lifecycleChanged', (event) => {
      if (event && event.state === 'running') {
        renderPhone();
        drawSoon();
        if (!state.live) connect();
      }
    });
  } catch { /* older runtimes may not expose this event */ }
}

async function boot() {
  try {
    gm = createGMPlugin();
    await gm.ready();
    state.bridgeReady = true;
    setChip(ui.bridgeChip, 'Bridge ready', 'ok');
    log('Bridge ready');
  } catch (error) {
    setChip(ui.bridgeChip, 'Bridge error', 'bad');
    log(`Bridge: ${errorText(error)}`);
    return;
  }
  await loadPrefs();
  repaginate();
  await subscribeEvents();
  wireLifecycle();
  connect();
  startTelegram();
  startInboxTimer();
}

// ---------------------------------------------------------------------------
// Phone controls
// ---------------------------------------------------------------------------
function applySettings() {
  const base = normalizeBase(ui.server.value) || DEFAULT_BASE;
  const user = normalizeUser(ui.username.value);
  if (!user) { log('Username không hợp lệ'); renderPhone(); return; }
  state.base = base;
  state.user = user;
  state.index = 0;
  ui.server.value = base;
  ui.username.value = user;

  state.tg.token = ui.tgToken.value.trim();
  state.tg.chat = ui.tgChat.value.trim();
  state.tg.enabled = ui.tgEnabled.checked;
  state.dismissSec = Math.max(0, Math.min(3600, Number(ui.dismissSec.value) || 0));

  void savePrefs();
  connect();
  startTelegram();
}

async function applyLayout() {
  state.split = ui.split.checked;
  void savePrefs();
  repaginate();
  renderPhone();
  await clearPage();
  drawSoon();
}

async function applyRenderMode() {
  state.renderMode = ui.renderMode.value;
  void savePrefs();
  renderPhone();
  await clearPage();
  drawSoon();
}

function wireControls() {
  ui.apply.addEventListener('click', applySettings);
  ui.refresh.addEventListener('click', () => { void refreshOnce(); });
  ui.prev.addEventListener('click', () => step(-1));
  ui.next.addEventListener('click', () => step(1));
  ui.split.addEventListener('change', () => void applyLayout());
  ui.renderMode.addEventListener('change', () => void applyRenderMode());
  ui.tgEnabled.addEventListener('change', () => {
    state.tg.enabled = ui.tgEnabled.checked;
    void savePrefs();
    startTelegram();
  });

  for (const input of [ui.server, ui.username]) {
    input.addEventListener('keydown', (event) => { if (event.key === 'Enter') applySettings(); });
  }

  document.addEventListener('keydown', (event) => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;
    if (event.key === 'ArrowRight' || event.key === 'PageDown') { event.preventDefault(); step(1); }
    else if (event.key === 'ArrowLeft' || event.key === 'PageUp') { event.preventDefault(); step(-1); }
    else if (event.key === 'r') void refreshOnce();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { stopTelegram(); return; }
    if (!state.live) connect();
    if (state.tg.enabled) startTelegram();
  });
  window.addEventListener('online', () => { if (!state.live) connect(); });
}

renderPhone();
wireControls();
void boot();
