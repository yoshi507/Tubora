/**
 * Platform fetch resolution (original MIT code).
 *
 * Root cause of the desktop "Failed to execute 'fetch' on 'Window':
 * Illegal invocation" outage: bare `fetch` references were stored and
 * later called unbound (`return fetch`, `opts.fetchFn ?? fetch`), so
 * `this` was not the Window. CapacitorHttp masked it on Android because
 * the native adapter never touched the global fetch. Rule from here on:
 * NEVER pass/store a bare `fetch` reference — always go through
 * boundGlobalFetch() / resolvePlatformFetch() / resolveExtractionFetch().
 *
 * On Electron the renderer fetch is also CORS-blocked from youtube.com
 * and most instances (file:// origin), so extraction traffic goes
 * through the main-process bridge (window.tuboraBridge.httpFetch, see
 * electron/main.cjs + bridge.d.ts), which performs the request with
 * net.fetch outside the renderer.
 */

/** Request shape sent over the Electron IPC bridge. Keep in sync with
 *  electron/bridge.d.ts (HttpFetchRequest). */
export interface ElectronHttpFetchRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  /** Text body (JSON / form / plain). Mutually exclusive with bodyBase64. */
  body?: string;
  /** Binary body, base64-encoded. */
  bodyBase64?: string;
  timeoutMs?: number;
}

/** Response shape returned by the Electron IPC bridge. */
export interface ElectronHttpFetchResponse {
  status: number;
  statusText?: string;
  headers: Record<string, string>;
  bodyText?: string;
  /** Present instead of bodyText for binary content types. */
  bodyBase64?: string;
  /** Final URL after redirects. */
  url?: string;
}

/** Structural view of the Electron bridge (injectable for tests). */
export interface ElectronHttpBridge {
  readonly isElectron?: true;
  httpFetch(_request: ElectronHttpFetchRequest): Promise<ElectronHttpFetchResponse>;
}

interface BridgeHolder {
  tuboraBridge?: Partial<ElectronHttpBridge> & Record<string, unknown>;
  window?: { tuboraBridge?: Partial<ElectronHttpBridge> & Record<string, unknown> };
}

/** The Electron bridge when running in the desktop shell, else undefined. */
export function getElectronBridge(): (Partial<ElectronHttpBridge> & Record<string, unknown>) | undefined {
  const g = globalThis as BridgeHolder;
  return g.tuboraBridge ?? g.window?.tuboraBridge;
}

/** Bridge only when it actually implements httpFetch (older shells don't). */
export function getElectronHttpBridge(): ElectronHttpBridge | undefined {
  const bridge = getElectronBridge();
  return bridge && typeof bridge.httpFetch === 'function'
    ? (bridge as ElectronHttpBridge)
    : undefined;
}

export function isElectronPlatform(): boolean {
  return getElectronBridge()?.isElectron === true
    || getElectronHttpBridge() !== undefined;
}

/**
 * The global fetch, wrapped so it is always invoked with globalThis as
 * `this`. Storing/calling the bare reference throws "Illegal invocation"
 * in Chromium/Electron renderers.
 */
export function boundGlobalFetch(
  fetchFn: typeof fetch | undefined = globalThis.fetch,
): typeof fetch {
  if (typeof fetchFn !== 'function') {
    throw new TypeError('fetch is not available in this environment');
  }
  return (input: RequestInfo | URL, init?: RequestInit) =>
    fetchFn.call(globalThis, input, init);
}

/**
 * Structural Request detection. `instanceof Request` is not enough:
 * youtubei.js bundles its own fetch shim whose Request class differs
 * from the global in some runtimes, and an instanceof miss silently
 * downgraded POSTs to GET-with-body ("Request with GET/HEAD method
 * cannot have body", and search/player calls failing on all routes).
 */
export function asRequest(input: unknown): Request | null {
  if (!input || typeof input !== 'object') return null;
  if (typeof Request !== 'undefined' && input instanceof Request) {
    return input;
  }
  const r = input as Record<string, unknown>;
  return typeof r.url === 'string' && typeof r.method === 'string'
    && r.headers !== undefined && typeof r.clone === 'function'
    ? (input as Request) : null;
}

function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  new Headers(headers).forEach((value, key) => { out[key] = value; });
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function bodyToBridgeFields(
  body: BodyInit | null | undefined,
  headers: Record<string, string>,
): Promise<{ body?: string; bodyBase64?: string }> {
  if (body === null || body === undefined) return {};
  if (typeof body === 'string') return { body };
  if (body instanceof URLSearchParams) {
    headers['content-type'] ??= 'application/x-www-form-urlencoded;charset=UTF-8';
    return { body: body.toString() };
  }
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    // Extraction traffic is JSON; serialise fields rather than failing.
    const fields: Record<string, string> = {};
    body.forEach((value, key) => {
      fields[key] = typeof value === 'string' ? value : value.name;
    });
    headers['content-type'] ??= 'application/json';
    return { body: JSON.stringify(fields) };
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    if (body.type) headers['content-type'] ??= body.type;
    return { bodyBase64: bytesToBase64(new Uint8Array(await body.arrayBuffer())) };
  }
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    const bytes = body instanceof ArrayBuffer
      ? new Uint8Array(body)
      : new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    return { bodyBase64: bytesToBase64(bytes) };
  }
  return { body: String(body) };
}

/**
 * A `fetch` implementation backed by the Electron main process.
 * Builds a real `Response` so callers (youtubei.js included) can use
 * text()/json()/arrayBuffer() as usual. Aborts reject promptly even
 * though the main-process request itself runs to its own timeout.
 */
export function createElectronFetch(bridge: ElectronHttpBridge): typeof fetch {
  return async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const request = asRequest(input);
    const url = typeof input === 'string' ? input
      : input instanceof URL ? input.href : input.url;
    const method = (init.method ?? request?.method ?? 'GET').toUpperCase();
    const headers = {
      ...headersToRecord(request?.headers),
      ...headersToRecord(init.headers),
    };
    let body: BodyInit | null | undefined = init.body;
    if ((body === null || body === undefined) && request
      && method !== 'GET' && method !== 'HEAD') {
      body = await request.clone().text().catch(() => undefined);
    }
    const bodyFields = method === 'GET' || method === 'HEAD'
      ? {} : await bodyToBridgeFields(body, headers);
    const signal = init.signal ?? request?.signal;
    if (signal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }
    // Call as a method of the bridge object, never extracted unbound.
    const bridgeRequest = bridge.httpFetch({ url, method, headers, ...bodyFields });
    const result = signal
      ? await Promise.race([
        bridgeRequest,
        new Promise<never>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(
            new DOMException('The operation was aborted.', 'AbortError'),
          ), { once: true });
        }),
      ])
      : await bridgeRequest;
    if (!result || typeof result.status !== 'number' || result.status === 0) {
      throw new TypeError(`Electron request to ${new URL(url).host} failed`);
    }
    const responseHeaders = new Headers();
    for (const [key, value] of Object.entries(result.headers ?? {})) {
      try { responseHeaders.set(key, String(value)); } catch { /* skip bad header */ }
    }
    const nullBody = result.status === 204 || result.status === 205
      || result.status === 304;
    const payload: BodyInit | null = nullBody ? null
      : result.bodyBase64 !== undefined
        ? (base64ToBytes(result.bodyBase64) as BodyInit)
        : (result.bodyText ?? '');
    const response = new Response(payload, {
      status: result.status,
      statusText: result.statusText ?? '',
      headers: responseHeaders,
    });
    // Response.url is read-only and empty for constructed responses; some
    // clients inspect it (redirects), so restore the final URL.
    try {
      Object.defineProperty(response, 'url', { value: result.url || url });
    } catch { /* non-fatal */ }
    return response;
  };
}

/**
 * Fetch for non-extraction callers (search suggestions, SponsorBlock,
 * …): injected wins, then the Electron bridge (CORS-free), then the
 * bound global fetch. Capacitor-native callers keep their own
 * CapacitorHttp path (see extraction's resolveExtractionFetch, which
 * inserts the native adapter between injected and Electron).
 */
export function resolvePlatformFetch(opts: {
  fetchFn?: typeof fetch;
  /** Pass null to disable Electron detection (tests). */
  electronBridge?: ElectronHttpBridge | null;
  globalFetch?: typeof fetch;
} = {}): typeof fetch {
  if (opts.fetchFn) return opts.fetchFn;
  const bridge = opts.electronBridge === undefined
    ? getElectronHttpBridge() : (opts.electronBridge ?? undefined);
  if (bridge) return createElectronFetch(bridge);
  return boundGlobalFetch(opts.globalFetch);
}
