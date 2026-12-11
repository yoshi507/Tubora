// Tubora desktop shell (Electron main process). Original MIT code.
//
// Responsibilities:
//  - single-instance BrowserWindow loading the built web app (dist/index.html)
//    or a dev server URL from TUBORA_DEV_URL / VITE_DEV_SERVER_URL
//  - a narrow, context-isolated IPC bridge (see preload.cjs / bridge.d.ts)
//  - PO token generation: bgutils-js runs inside a hidden WebContentsView on
//    a youtube.com origin so BotGuard sees a real browser environment
//  - global media keys forwarded to the renderer
//  - open-external + save-to-disk download helpers
'use strict';

const {
  app,
  BrowserWindow,
  WebContentsView,
  Menu,
  dialog,
  globalShortcut,
  ipcMain,
  net,
  session,
  shell,
} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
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

  // Deny device permissions by default; Tubora needs none of them.
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));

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

function registerMediaKeys() {
  const bindings = {
    MediaPlayPause: 'play-pause',
    MediaNextTrack: 'next',
    MediaPreviousTrack: 'previous',
    MediaStop: 'stop',
  };
  for (const [accelerator, action] of Object.entries(bindings)) {
    try {
      // Registration can fail if another app owns the key; that is fine, the
      // renderer still has the Media Session API as a fallback.
      globalShortcut.register(accelerator, () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('tubora:media-key', action);
        }
      });
    } catch {
      /* non-fatal */
    }
  }
}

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
// IPC + lifecycle
// ---------------------------------------------------------------------------

function registerIpc() {
  ipcMain.handle('tubora:generate-po-token', (_event, identifier, requestKey) =>
    generatePoToken(identifier, requestKey),
  );
  ipcMain.handle('tubora:open-external', (_event, url) => openExternal(url));
  ipcMain.handle('tubora:download-file', (event, args) => downloadFile(event.sender, args));
  ipcMain.handle('tubora:app-info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    electron: process.versions.electron,
    packaged: app.isPackaged,
  }));
}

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
    registerIpc();
    createWindow();
    registerMediaKeys();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('will-quit', () => globalShortcut.unregisterAll());
}
