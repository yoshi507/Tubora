// Tubora desktop shell (Electron main process). Original MIT code.
//
// Responsibilities:
//  - single-instance BrowserWindow loading the built web app (dist/index.html)
//    or a dev server URL from TUBORA_DEV_URL / VITE_DEV_SERVER_URL
//  - a narrow, context-isolated IPC bridge (see preload.cjs / bridge.d.ts)
//  - PO token generation: bgutils-js runs inside a hidden WebContentsView on
//    a youtube.com origin so BotGuard sees a real browser environment
//  - main-process HTTP fetch bridge (net.fetch) so renderer extraction
//    traffic bypasses CORS and never depends on the Window fetch binding
//  - LAN sync relay: HTTP server forwarding exchange payloads to the
//    renderer, which owns the sync protocol/crypto
//  - CORS header injection for media hosts so Shaka segments, caption
//    tracks and streaming downloads can read googlevideo responses
//  - in-app download byte storage under userData/downloads
//  - open-external + save-to-disk download helpers
'use strict';

const {
  app,
  BrowserWindow,
  WebContentsView,
  Menu,
  dialog,
  ipcMain,
  net,
  session,
  shell,
} = require('electron');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Readable } = require('node:stream');

const DEV_URL = process.env.TUBORA_DEV_URL || process.env.VITE_DEV_SERVER_URL || '';
// Public Web Anti-Abuse request key used by YouTube's web client; callers may
// override it per call. It is an identifier, not a credential.
const DEFAULT_REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';
const BOTGUARD_ORIGIN_PAGE = 'https://www.youtube.com/robots.txt';
const PO_TOKEN_TIMEOUT_MS = 45_000;

let mainWindow = null;
let botGuardView = null;
let botGuardReady = null; // Promise<void> once bundle + mint fn are injected
let poTokenQueue = Promise.resolve();

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

function isAllowedNavigation(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'file:') return true;
    if (DEV_URL && parsed.origin === new URL(DEV_URL).origin) return true;
    return false;
  } catch {
    return false;
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 360,
    minHeight: 480,
    show: false,
    backgroundColor: '#0b1020',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
    destroyBotGuardView();
  });

  // The app is a single-page UI: never navigate the shell away from it.
  // Anything else (video pages, channel links, ...) goes to the OS browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedNavigation(url)) {
      event.preventDefault();
      void openExternal(url);
    }
  });

  // Deny device permissions by default; allow only what the UI uses:
  // notifications (new-video alerts), fullscreen (watch page) and
  // clipboard write (copy diagnostics). Camera/mic/geo/etc. stay denied.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(['notifications', 'fullscreen', 'clipboard-sanitized-write'].includes(permission));
  });
  // Desktop pinch/trackpad zoom (menu zoom roles also work); the
  // user-scalable=no viewport meta is a mobile-WebView guard.
  try { mainWindow.webContents.setVisualZoomLevelLimits(1, 3); } catch { /* older Electron */ }

  if (DEV_URL) {
    void mainWindow.loadURL(DEV_URL);
  } else {
    void mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }
}

function installMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' }]),
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------------------------------------------------------------------------
// Media keys
// ---------------------------------------------------------------------------

// Media keys: deliberately NOT globalShortcut — that steals Play/Pause/
// Next/Prev system-wide even while idle and double-toggles against the
// renderer's Media Session handlers (SMTC on Windows, Now Playing on
// macOS, MPRIS on Linux), which only claim keys while actually playing.

// ---------------------------------------------------------------------------
// PO tokens via bgutils-js in a hidden WebContentsView
// ---------------------------------------------------------------------------

function destroyBotGuardView() {
  botGuardReady = null;
  if (botGuardView) {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.contentView.removeChildView(botGuardView);
      }
      botGuardView.webContents.close();
    } catch {
      /* already gone */
    }
    botGuardView = null;
  }
}

function loadBgUtilsBundleSource() {
  // bgutils-js ships a self-contained CJS bundle (no require/process use),
  // which we can evaluate inside the page with a tiny module shim. This
  // keeps BotGuard in a genuine browser global scope instead of Node.
  const bundlePath = require.resolve('bgutils-js');
  return fs.readFileSync(bundlePath, 'utf8');
}

// In-page mint function. Written as a string because it must run in the
// hidden view's renderer, where window.__tuboraBG holds the bgutils exports.
// It mirrors the documented bgutils-js flow (Challenge.create ->
// BotGuardClient snapshot -> GenerateIT -> WebPoMinter) but caches the
// minter so repeat tokens for other identifiers are cheap.
const MINT_FUNCTION_SOURCE = `
window.__tuboraMintPoToken = async (identifier, requestKey) => {
  const lib = window.__tuboraBG;
  const BG = lib && lib.BG;
  if (!BG || !BG.Challenge || !BG.BotGuardClient || !BG.WebPoMinter) {
    throw new Error('bgutils-js exports unavailable in BotGuard view');
  }
  const cache = window.__tuboraPoCache;
  if (cache && cache.requestKey === requestKey && cache.expiresAt > Date.now() + 60000) {
    return { poToken: await cache.minter.mintAsWebsafeString(identifier), expiresAt: cache.expiresAt, kind: 'session' };
  }
  const bgConfig = { fetch: (u, o) => window.fetch(u, o), globalObj: window, identifier, requestKey };
  const challenge = await BG.Challenge.create(bgConfig);
  if (!challenge || !challenge.program || !challenge.globalName) {
    throw new Error('BotGuard challenge response was empty');
  }
  const wrapped = challenge.interpreterJavascript || {};
  const scriptText = wrapped.privateDoNotAccessOrElseSafeScriptWrappedValue;
  const scriptUrl = wrapped.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
  if (!window[challenge.globalName]) {
    let code = scriptText;
    if (!code && scriptUrl) {
      const res = await window.fetch(scriptUrl.startsWith('http') ? scriptUrl : 'https:' + scriptUrl);
      if (!res.ok) throw new Error('Failed to fetch BotGuard interpreter: ' + res.status);
      code = await res.text();
    }
    if (!code) throw new Error('BotGuard challenge carried no interpreter script');
    try {
      const el = document.createElement('script');
      el.textContent = code;
      document.head.appendChild(el);
    } catch (e) { /* fall through to Function eval */ }
    if (!window[challenge.globalName]) {
      // eslint-disable-next-line no-new-func
      new Function(code)();
    }
  }
  if (!window[challenge.globalName]) throw new Error('BotGuard VM did not initialise');
  const botguard = await BG.BotGuardClient.create({
    program: challenge.program,
    globalName: challenge.globalName,
    globalObj: window,
  });
  const webPoSignalOutput = [];
  const botguardResponse = await botguard.snapshot({ webPoSignalOutput });
  const itResponse = await window.fetch(lib.buildURL('GenerateIT'), {
    method: 'POST',
    headers: lib.getHeaders(),
    body: JSON.stringify([requestKey, botguardResponse]),
  });
  if (!itResponse.ok) throw new Error('GenerateIT failed: ' + itResponse.status);
  const [integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken] =
    await itResponse.json();
  const minter = await BG.WebPoMinter.create(
    { integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken },
    webPoSignalOutput,
  );
  const ttlMs = Math.max(60, Math.floor((estimatedTtlSecs || 3600) * 0.8)) * 1000;
  const expiresAt = Date.now() + ttlMs;
  window.__tuboraPoCache = { minter, requestKey, expiresAt };
  return { poToken: await minter.mintAsWebsafeString(identifier), expiresAt, kind: 'session' };
};
`;

async function ensureBotGuardView() {
  if (botGuardView && !botGuardView.webContents.isDestroyed() && botGuardReady) {
    await botGuardReady;
    return botGuardView;
  }
  destroyBotGuardView();

  const view = new WebContentsView({
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Ephemeral partition: no persisted YouTube cookies/storage.
      partition: 'tubora-botguard',
    },
  });
  botGuardView = view;
  // Attach at 1x1 so the page is technically rendered/visible to BotGuard's
  // environment checks without covering the app UI.
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, width: 1, height: 1 });
  }
  view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  view.webContents.on('will-navigate', (event, url) => {
    if (url !== BOTGUARD_ORIGIN_PAGE && !url.startsWith('about:')) event.preventDefault();
  });

  botGuardReady = (async () => {
    await view.webContents.loadURL(BOTGUARD_ORIGIN_PAGE);
    const bundle = loadBgUtilsBundleSource();
    await view.webContents.executeJavaScript(
      `(function () { const module = { exports: {} }; const exports = module.exports;\n${bundle}\n;window.__tuboraBG = module.exports; })();`,
      true,
    );
    await view.webContents.executeJavaScript(MINT_FUNCTION_SOURCE, true);
  })();
  try {
    await botGuardReady;
  } catch (err) {
    destroyBotGuardView();
    throw err;
  }
  return view;
}

function coldStartFallback(identifier, cause) {
  // Last resort: a cold-start token minted in the main process. It only
  // works while stream protection status is low, but it is better than
  // failing playback outright. Guarded because the export shape may change.
  try {
    const lib = require('bgutils-js');
    const generate = lib?.BG?.PoToken?.generateColdStartToken;
    if (typeof generate === 'function' && identifier.length <= 118) {
      return { poToken: generate(identifier), expiresAt: Date.now() + 60_000, kind: 'cold-start' };
    }
  } catch {
    /* fall through to throwing the original error */
  }
  throw cause instanceof Error ? cause : new Error(String(cause));
}

async function generatePoToken(identifier, requestKey) {
  if (typeof identifier !== 'string' || identifier.length === 0 || identifier.length > 512) {
    throw new Error('generatePoToken: identifier must be a non-empty string (<= 512 chars)');
  }
  const key = typeof requestKey === 'string' && requestKey ? requestKey : DEFAULT_REQUEST_KEY;
  // Serialize: the hidden view holds one cached minter and one VM.
  const run = poTokenQueue.then(async () => {
    try {
      const view = await ensureBotGuardView();
      const result = await Promise.race([
        view.webContents.executeJavaScript(
          `window.__tuboraMintPoToken(${JSON.stringify(identifier)}, ${JSON.stringify(key)})`,
          true,
        ),
        new Promise((_resolve, reject) =>
          setTimeout(() => reject(new Error('PO token generation timed out')), PO_TOKEN_TIMEOUT_MS),
        ),
      ]);
      if (!result || typeof result.poToken !== 'string' || !result.poToken) {
        throw new Error('PO token generation returned no token');
      }
      return result;
    } catch (err) {
      // A wedged VM/view should not poison later attempts.
      destroyBotGuardView();
      return coldStartFallback(identifier, err);
    }
  });
  poTokenQueue = run.catch(() => undefined);
  return run;
}

// ---------------------------------------------------------------------------
// External links + downloads
// ---------------------------------------------------------------------------

async function openExternal(url) {
  if (typeof url !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!['https:', 'http:', 'mailto:'].includes(parsed.protocol)) return false;
  await shell.openExternal(parsed.toString());
  return true;
}

function sanitizeFilename(name) {
  const base = path.basename(String(name || 'download')).replace(/[^\w.\- ]+/g, '_').trim();
  return base && base !== '.' && base !== '..' ? base : 'download';
}

async function downloadFile(sender, { url, filename } = {}) {
  const parsed = new URL(String(url || ''));
  if (!['https:', 'http:'].includes(parsed.protocol)) {
    throw new Error('downloadFile: only http(s) URLs are supported');
  }
  const win = BrowserWindow.fromWebContents(sender) || mainWindow;
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    defaultPath: path.join(app.getPath('downloads'), sanitizeFilename(filename)),
  });
  if (canceled || !filePath) return { canceled: true };

  const response = await net.fetch(parsed.toString());
  if (!response.ok || !response.body) {
    throw new Error(`downloadFile: request failed with ${response.status}`);
  }
  const total = Number(response.headers.get('content-length')) || 0;
  let received = 0;
  const source = Readable.fromWeb(response.body);
  source.on('data', (chunk) => {
    received += chunk.length;
    if (!sender.isDestroyed()) {
      sender.send('tubora:download-progress', { url: parsed.toString(), received, total });
    }
  });
  await pipeline(source, fs.createWriteStream(filePath));
  return { canceled: false, path: filePath, bytes: received };
}

// ---------------------------------------------------------------------------
// Main-process HTTP fetch bridge (tubora:http-fetch)
// ---------------------------------------------------------------------------
//
// The renderer runs from file://, so its fetch is CORS-blocked from
// youtube.com / most instances — and a bare unbound `fetch` reference
// throws "Illegal invocation" in Chromium. Extraction therefore routes
// through here: net.fetch in the main process, no CORS, real headers.
// Bodies are buffered, so this is for API/text traffic, not media
// streaming (Shaka/downloads stream in the renderer; see CORS below).

const HTTP_FETCH_MAX_BYTES = 32 * 1024 * 1024;
const HTTP_FETCH_DEFAULT_TIMEOUT_MS = 30_000;
const HTTP_FETCH_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
// Headers Chromium manages itself; passing them through can error or lie.
const HTTP_FETCH_STRIP_HEADERS = new Set(['host', 'content-length', 'connection']);

function isTextContentType(contentType) {
  const ct = String(contentType || '').toLowerCase();
  if (!ct) return true;
  return ct.startsWith('text/')
    || ct.includes('json') || ct.includes('xml') || ct.includes('javascript')
    || ct.includes('x-www-form-urlencoded') || ct.includes('mpegurl')
    || ct.includes('dash+xml') || ct.includes('vtt');
}

async function httpFetch(request) {
  if (!request || typeof request !== 'object') {
    throw new Error('httpFetch: request object required');
  }
  let parsed;
  try {
    parsed = new URL(String(request.url || ''));
  } catch {
    throw new Error('httpFetch: invalid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('httpFetch: only http(s) URLs are supported');
  }
  const method = String(request.method || 'GET').toUpperCase();
  if (!HTTP_FETCH_METHODS.includes(method)) {
    throw new Error(`httpFetch: unsupported method ${method}`);
  }
  const headers = {};
  if (request.headers && typeof request.headers === 'object') {
    for (const [key, value] of Object.entries(request.headers)) {
      if (typeof value !== 'string') continue;
      if (HTTP_FETCH_STRIP_HEADERS.has(key.toLowerCase())) continue;
      if (Object.keys(headers).length >= 64) break;
      headers[key] = value.slice(0, 8192);
    }
  }
  // googlevideo stream URLs are client-bound; default to the iOS UA
  // when the caller did not supply one (Shaka segment loads via bridge).
  if (parsed.hostname.endsWith('googlevideo.com')
    && !Object.keys(headers).some((k) => k.toLowerCase() === 'user-agent')) {
    headers['User-Agent'] =
      'com.google.ios.youtube/19.45.4 (iPhone16,2; U; CPU iOS 18_1_0 like Mac OS X;)';
  }
  let body;
  if (method !== 'GET' && method !== 'HEAD') {
    if (typeof request.bodyBase64 === 'string' && request.bodyBase64) {
      body = Buffer.from(request.bodyBase64, 'base64');
      if (body.length > HTTP_FETCH_MAX_BYTES) {
        throw new Error('httpFetch: request body too large');
      }
    } else if (typeof request.body === 'string' && request.body) {
      body = request.body;
    }
  }
  const timeoutMs = Math.min(120_000, Math.max(1_000,
    Number(request.timeoutMs) || HTTP_FETCH_DEFAULT_TIMEOUT_MS));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await net.fetch(parsed.toString(), {
      method, headers, body, signal: controller.signal, redirect: 'follow',
    });
    const declared = Number(response.headers.get('content-length')) || 0;
    if (declared > HTTP_FETCH_MAX_BYTES) {
      throw new Error(`httpFetch: response too large (${declared} bytes)`);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > HTTP_FETCH_MAX_BYTES) {
      throw new Error(`httpFetch: response too large (${buffer.length} bytes)`);
    }
    const responseHeaders = {};
    response.headers.forEach((value, key) => { responseHeaders[key] = value; });
    if (typeof response.headers.getSetCookie === 'function') {
      const cookies = response.headers.getSetCookie();
      if (cookies.length) responseHeaders['set-cookie'] = cookies.join(', ');
    }
    const result = {
      status: response.status,
      statusText: response.statusText || '',
      headers: responseHeaders,
      url: response.url || parsed.toString(),
    };
    if (isTextContentType(response.headers.get('content-type'))) {
      result.bodyText = buffer.toString('utf8');
    } else {
      result.bodyBase64 = buffer.toString('base64');
    }
    return result;
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(`httpFetch: timed out after ${timeoutMs}ms (${parsed.host})`, { cause: err });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// CORS header injection for media/caption hosts
// ---------------------------------------------------------------------------
//
// Shaka segment loads, <track> captions and streaming download fetches
// run in the renderer and need CORS-readable googlevideo responses
// (googlevideo sends no Access-Control-Allow-Origin). Injecting the
// headers in the default session — scoped to media hosts only, never
// the BotGuard partition — keeps streaming/range behaviour intact
// instead of buffering media through the IPC bridge. The renderer is
// first-party local code; its bridge already grants equivalent reach.

const CORS_INJECT_URLS = [
  '*://*.googlevideo.com/*',
  '*://*.youtube.com/*',
  '*://*.youtube-nocookie.com/*',
  '*://*.ytimg.com/*',
  '*://*.odycdn.com/*',
  '*://sponsor.ajay.app/*',
];

// Stream URLs are bound to the client that minted them (mostly the iOS
// client); googlevideo can 403 them under a desktop Chrome UA, and a
// plain media-element src load cannot set headers from the renderer.
// Present the iOS client UA for googlevideo media hosts in the default
// session (the BotGuard partition is separate and unaffected).
const IOS_STREAM_USER_AGENT =
  'com.google.ios.youtube/19.45.4 (iPhone16,2; U; CPU iOS 18_1_0 like Mac OS X;)';

function installCorsInjection() {
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ['*://*.googlevideo.com/*'] },
    (details, callback) => {
      const headers = { ...(details.requestHeaders || {}) };
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'user-agent') delete headers[key];
      }
      headers['User-Agent'] = IOS_STREAM_USER_AGENT;
      callback({ requestHeaders: headers });
    },
  );
  session.defaultSession.webRequest.onHeadersReceived(
    { urls: CORS_INJECT_URLS },
    (details, callback) => {
      const headers = { ...(details.responseHeaders || {}) };
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase().startsWith('access-control-')) delete headers[key];
      }
      headers['Access-Control-Allow-Origin'] = ['*'];
      headers['Access-Control-Allow-Methods'] = ['GET, HEAD, POST, OPTIONS'];
      headers['Access-Control-Allow-Headers'] = ['*'];
      headers['Access-Control-Expose-Headers'] = [
        'Content-Length, Content-Range, Accept-Ranges, Content-Type',
      ];
      callback({ responseHeaders: headers });
    },
  );
}

// ---------------------------------------------------------------------------
// LAN sync relay (tubora:sync-*)
// ---------------------------------------------------------------------------
//
// The renderer owns the sync protocol/crypto; the main process only
// listens on the LAN and relays opaque exchange bodies:
//   GET  /tubora-sync/info     -> { app: 'tubora', version }
//   POST /tubora-sync/exchange -> body forwarded to the renderer via
//        'tubora:sync-request' { id, body }; the renderer's
//        syncRespond(id, status, body) becomes the HTTP response
//        (30s timeout -> 504). Started lazily by syncServerStart(),
//        idempotent, stays up for the app's lifetime.

const SYNC_PORT = 47821;
const SYNC_MAX_BODY_BYTES = 5 * 1024 * 1024;
const SYNC_RESPONSE_TIMEOUT_MS = 30_000;

let syncServer = null;
let syncServerPort = null;
const syncPending = new Map(); // id -> { resolve, timer }

function syncEndpoints(port) {
  const found = [];
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.family === 'IPv4' && !address.internal) found.push(address.address);
    }
  }
  // Prefer RFC1918 LAN addresses (192.168/10/172.16-31) over VPN/virtual
  // interfaces so the pairing code's first endpoint is reachable.
  const rank = (ip) => ip.startsWith('192.168.') ? 0
    : ip.startsWith('10.') ? 1
    : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3;
  found.sort((a, b) => rank(a) - rank(b));
  const endpoints = found.map((ip) => `http://${ip}:${port}`);
  return endpoints.length ? endpoints : [`http://127.0.0.1:${port}`];
}

function sendSyncJson(res, status, payload) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': '*',
    // Chrome Private Network Access preflight (web client on a public
    // origin POSTing to the LAN sync server).
    'access-control-allow-private-network': 'true',
  });
  res.end(body);
}

function handleSyncRequest(req, res) {
  let pathname = '';
  try { pathname = new URL(req.url || '/', 'http://localhost').pathname; } catch { /* 404 below */ }
  if (req.method === 'OPTIONS') {
    sendSyncJson(res, 204, '');
    return;
  }
  if (req.method === 'GET' && pathname === '/tubora-sync/info') {
    sendSyncJson(res, 200, { app: 'tubora', version: app.getVersion() });
    return;
  }
  if (req.method !== 'POST' || pathname !== '/tubora-sync/exchange') {
    sendSyncJson(res, 404, { error: 'not found' });
    return;
  }
  const chunks = [];
  let received = 0;
  let tooLarge = false;
  req.on('data', (chunk) => {
    received += chunk.length;
    if (received > SYNC_MAX_BODY_BYTES) {
      tooLarge = true;
      chunks.length = 0;
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (tooLarge) {
      sendSyncJson(res, 413, { error: 'exchange body too large' });
      return;
    }
    if (!mainWindow || mainWindow.isDestroyed()) {
      sendSyncJson(res, 503, { error: 'app window unavailable' });
      return;
    }
    const body = Buffer.concat(chunks).toString('utf8');
    const id = randomUUID();
    const timer = setTimeout(() => {
      syncPending.delete(id);
      sendSyncJson(res, 504, { error: 'sync response timed out' });
    }, SYNC_RESPONSE_TIMEOUT_MS);
    syncPending.set(id, {
      timer,
      resolve: (status, responseBody) => {
        clearTimeout(timer);
        const code = Number.isInteger(status) && status >= 100 && status <= 599
          ? status : 200;
        sendSyncJson(res, code, typeof responseBody === 'string' ? responseBody : '');
      },
    });
    mainWindow.webContents.send('tubora:sync-request', { id, body });
  });
  req.on('error', () => {
    try { sendSyncJson(res, 400, { error: 'request error' }); } catch { /* gone */ }
  });
}

function listenSyncServer(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => { server.removeListener('listening', onListening); reject(err); };
    const onListening = () => { server.removeListener('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '0.0.0.0');
  });
}

async function startSyncServer() {
  if (syncServer && syncServerPort) {
    return { port: syncServerPort, endpoints: syncEndpoints(syncServerPort) };
  }
  const server = http.createServer(handleSyncRequest);
  try {
    await listenSyncServer(server, SYNC_PORT);
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      // Another Tubora (or anything) holds the well-known port: take an
      // ephemeral one and report it; endpoints carry the real port.
      await listenSyncServer(server, 0);
    } else {
      throw err;
    }
  }
  syncServer = server;
  syncServerPort = server.address().port;
  server.on('error', (err) => console.error('[tubora] sync server error', err));
  return { port: syncServerPort, endpoints: syncEndpoints(syncServerPort) };
}

function syncRespond(id, status, body) {
  const pending = syncPending.get(String(id));
  if (!pending) return false;
  syncPending.delete(String(id));
  if (typeof body === 'string' && body.length > SYNC_MAX_BODY_BYTES) {
    pending.resolve(500, JSON.stringify({ error: 'sync response too large' }));
    return true;
  }
  pending.resolve(status, body);
  return true;
}


// ---------------------------------------------------------------------------
// In-app download byte storage (userData/downloads)
// ---------------------------------------------------------------------------
// Renderer contract: window.tuboraBridge.downloads (see preload.cjs /
// src/core/downloads/storage.ts). Chunks cross IPC as base64; writes must
// be sequential (offset === current size, or 0 to truncate/restart).

function downloadsDir() {
  return path.join(app.getPath('userData'), 'downloads');
}
function downloadFilePath(id) {
  const safe = String(id).replace(/[^A-Za-z0-9._-]/g, '_');
  if (!safe || safe === '.' || safe === '..') throw new Error('invalid download id');
  return path.join(downloadsDir(), safe);
}
async function downloadsWriteChunk(id, base64Chunk, offset) {
  const file = downloadFilePath(id);
  const bytes = Buffer.from(String(base64Chunk || ''), 'base64');
  const at = Number(offset);
  if (!Number.isInteger(at) || at < 0) throw new Error('invalid write offset');
  await fs.promises.mkdir(downloadsDir(), { recursive: true });
  if (at === 0) { await fs.promises.writeFile(file, bytes); return; }
  let size = 0;
  try { size = (await fs.promises.stat(file)).size; } catch { size = 0; }
  if (size !== at) throw new Error(`Non-sequential write for ${id}: offset ${at} != size ${size}`);
  await fs.promises.appendFile(file, bytes);
}
async function downloadsRead(id) {
  try {
    return (await fs.promises.readFile(downloadFilePath(id))).toString('base64');
  } catch { return null; }
}
async function downloadsDelete(id) {
  try { await fs.promises.unlink(downloadFilePath(id)); } catch { /* already gone */ }
}
async function downloadsList() {
  try { return await fs.promises.readdir(downloadsDir()); } catch { return []; }
}
async function downloadsFileUrl(id) {
  const file = downloadFilePath(id);
  try { await fs.promises.access(file); } catch { return null; }
  return require('node:url').pathToFileURL(file).href;
}

// ---------------------------------------------------------------------------
// IPC + lifecycle
// ---------------------------------------------------------------------------

function registerIpc() {
  ipcMain.handle('tubora:generate-po-token', (_event, identifier, requestKey) =>
    generatePoToken(identifier, requestKey),
  );
  ipcMain.handle('tubora:http-fetch', (_event, request) => httpFetch(request));
  ipcMain.handle('tubora:sync-server-start', () => startSyncServer());
  ipcMain.handle('tubora:sync-respond', (_event, id, status, body) =>
    syncRespond(id, status, body));
  ipcMain.handle('tubora:open-external', (_event, url) => openExternal(url));
  ipcMain.handle('tubora:download-file', (event, args) => downloadFile(event.sender, args));
  ipcMain.handle('tubora:downloads-write-chunk', (_e, id, base64, offset) =>
    downloadsWriteChunk(id, base64, offset));
  ipcMain.handle('tubora:downloads-read', (_e, id) => downloadsRead(id));
  ipcMain.handle('tubora:downloads-delete', (_e, id) => downloadsDelete(id));
  ipcMain.handle('tubora:downloads-list', () => downloadsList());
  ipcMain.handle('tubora:downloads-file-url', (_e, id) => downloadsFileUrl(id));
  ipcMain.handle('tubora:app-info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    electron: process.versions.electron,
    packaged: app.isPackaged,
  }));
}

// Windows toast identity/grouping for notifications.
if (process.platform === 'win32') app.setAppUserModelId('io.tubora.app');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    installMenu();
    installCorsInjection();
    registerIpc();
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('will-quit', () => {
    if (syncServer) syncServer.close();
  });
}
