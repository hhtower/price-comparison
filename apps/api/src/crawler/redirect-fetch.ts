import { canonicalPlatformHost, PLATFORM_16688_HOSTS } from '../platforms/platform-host.js';

export interface RedirectContext {
  readonly sourceUrl: URL;
  readonly sourceInit: RequestInit;
  readonly redirected: boolean;
}

export type RedirectSend = (url: string, init: RequestInit, context: RedirectContext) => Promise<Response>;

const provenance = new WeakMap<Response, { source: string; target: string }>();
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const hintTtlMs = 5 * 60_000;
const maxHints = 256;

export interface RouteHint {
  url: string;
  expires: number;
  crossedOrigin: boolean;
}

export interface RedirectOriginStore {
  get(origin: string): Promise<string | null>;
  set(origin: string, target: string): Promise<void>;
  delete(origin: string, target: string): Promise<void>;
}

function checkedUrl(input: string | URL, base?: URL): URL {
  const url = new URL(input, base);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.href.includes('#')) {
    throw new Error('Crawler redirects require HTTPS without credentials, a nondefault port or fragment');
  }
  return url;
}

function replayable(body: RequestInit['body']): boolean {
  return body == null || typeof body === 'string' || body instanceof URLSearchParams;
}

function release(response: Response): Promise<void> {
  return response.body?.cancel().catch(() => {}) ?? Promise.resolve();
}

function redirectHeaders(headers: Headers, destination: URL, stripCredentials: boolean): void {
  if (stripCredentials) {
    for (const name of ['authorization', 'cookie', 'proxy-authorization', 'host']) headers.delete(name);
  }
  if (headers.has('origin')) headers.set('origin', destination.origin);
  if (headers.has('referer')) {
    try {
      const referer = new URL(headers.get('referer')!);
      referer.hash = '';
      checkedUrl(referer);
      // Query strings can carry credentials; keep only the public shop path.
      headers.set('referer', `${destination.origin}${referer.pathname}`);
    } catch {
      headers.delete('referer');
    }
  }
}

/** The caller admits only read-only POSTs; send owns per-hop public transport and body limits. */
export function createRedirectFetch(
  send: RedirectSend, hints = new Map<string, RouteHint>(), origins?: RedirectOriginStore,
): (url: string | URL, init?: RequestInit) => Promise<Response> {
  return async (url, init = {}) => {
    const sourceUrl = checkedUrl(url);
    const originalMethod = (init.method ?? 'GET').toUpperCase();
    if (!['GET', 'HEAD', 'POST'].includes(originalMethod)) throw new Error('Unsupported crawler request method');
    if (originalMethod !== 'POST' && init.body != null) throw new Error('GET and HEAD cannot have a request body');

    // Admission waits share this budget; send owns the shorter network timeout.
    const signal = AbortSignal.any([AbortSignal.timeout(5 * 60_000), ...(init.signal ? [init.signal] : [])]);
    signal.throwIfAborted();
    const automatic = init.redirect !== 'manual' && init.redirect !== 'error';
    let activeResponse: Response | undefined;
    let forgetHint = async () => {};
    let onAbort = () => {};
    const interrupted = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        if (activeResponse) void release(activeResponse);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const key = `${originalMethod} ${sourceUrl.href}`;
      const originKey = `origin ${sourceUrl.origin}`;
      const store = automatic && PLATFORM_16688_HOSTS.includes(sourceUrl.hostname) ? origins : undefined;
      const preferred = store ? await Promise.race([store.get(sourceUrl.origin), interrupted]) : undefined;
      signal.throwIfAborted();
      if (preferred) {
        const target = checkedUrl(preferred);
        if (target.origin !== preferred || canonicalPlatformHost(target.hostname) !== canonicalPlatformHost(sourceUrl.hostname)) {
          throw new Error('Invalid persisted platform origin');
        }
      }
      for (const [entry, hint] of hints) if (hint.expires <= Date.now()) hints.delete(entry);
      const hintKey = preferred ? originKey : hints.has(key) ? key : originKey;
      const hint = preferred ? preferred === sourceUrl.origin ? undefined
        : { url: preferred, expires: Infinity, crossedOrigin: true }
        : automatic ? hints.get(hintKey) : undefined;
      forgetHint = async () => {
        if (preferred) await Promise.race([store!.delete(sourceUrl.origin, preferred), interrupted]);
        if (hint && hints.get(hintKey) === hint) hints.delete(hintKey);
      };
      let current = hint ? checkedUrl(hintKey === originKey
        ? `${hint.url}${sourceUrl.pathname}${sourceUrl.search}` : hint.url) : sourceUrl;
      let originMove = !hint || hintKey === originKey;
      let redirected = !!hint;
      let crossedOrigin = hint?.crossedOrigin ?? false;
      let method = originalMethod;
      let body = init.body;
      const headers = new Headers(init.headers);
      if (hint) redirectHeaders(headers, current, crossedOrigin);
      const visited = new Set<string>([`${method} ${current.href}`]);
      let redirects = 0;
      while (true) {
        signal.throwIfAborted();
        const outgoing: RequestInit & { dispatcher?: unknown } = {
          ...init, method, body, headers: new Headers(headers), signal, redirect: 'manual',
        };
        if (redirected) delete outgoing.dispatcher;
        const pending = (async () => send(current.href, outgoing, { sourceUrl, sourceInit: init, redirected }))().then(response => {
          // A transport may settle after cancellation; its response still needs releasing.
          if (signal.aborted) { void release(response); throw signal.reason; }
          return response;
        });
        activeResponse = await Promise.race([pending, interrupted]);
        signal.throwIfAborted();
        if (!redirectStatuses.has(activeResponse.status) || init.redirect === 'manual') {
          const result = activeResponse;
          if (redirected) provenance.set(result, { source: sourceUrl.href, target: current.href });
          if (automatic) {
            if (result.ok && method === originalMethod && originMove && redirected && store) {
              if (redirects > 0) await Promise.race([store.set(sourceUrl.origin, current.origin), interrupted]);
            } else if (!result.ok || method !== originalMethod || current.href === sourceUrl.href && redirected) await forgetHint();
            else if (redirected) {
              await forgetHint();
              const cacheKey = originMove ? originKey : key;
              hints.delete(cacheKey);
              if (hints.size >= maxHints) hints.delete(hints.keys().next().value!);
              hints.set(cacheKey, { url: originMove ? current.origin : current.href,
                expires: hint?.expires ?? Date.now() + hintTtlMs, crossedOrigin });
            }
          }
          signal.throwIfAborted();
          return result;
        }
        const status = activeResponse.status;
        const location = activeResponse.headers.get('location');
        const discarded = activeResponse;
        activeResponse = undefined;
        await Promise.race([release(discarded), interrupted]);
        signal.throwIfAborted();
        if (init.redirect === 'error') throw new Error('Crawler redirect rejected by request policy');
        if (++redirects > 5) throw new Error('Crawler redirect limit exceeded');
        if (!location?.trim()) throw new Error('Crawler redirect is missing Location');
        const next = checkedUrl(location, current);
        // Only known platform aliases can establish an origin-wide move from one endpoint.
        originMove &&= (status === 301 || status === 308) && next.origin !== current.origin
          && canonicalPlatformHost(next.hostname) === canonicalPlatformHost(current.hostname)
          && next.pathname === current.pathname && next.search === current.search;
        if (status === 303 && method !== 'HEAD') {
          method = 'GET';
          body = undefined;
          for (const name of [...headers.keys()]) if (name.startsWith('content-') || name === 'transfer-encoding') headers.delete(name);
        } else if (!replayable(body)) {
          throw new Error('Crawler redirect requires a replayable string or URLSearchParams body');
        }
        const nextRequest = `${method} ${next.href}`;
        if (visited.has(nextRequest)) throw new Error('Crawler redirect loop detected');
        visited.add(nextRequest);
        crossedOrigin ||= current.origin !== next.origin;
        redirectHeaders(headers, next, crossedOrigin);
        current = next;
        redirected = true;
      }
    } catch (error) {
      if (activeResponse) void release(activeResponse);
      if (automatic && !signal.aborted) await forgetHint();
      throw signal.aborted ? signal.reason : error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  };
}

export function isCrawlResponseFor(response: Response, requestedUrl: string | URL): boolean {
  const recorded = provenance.get(response);
  if (recorded) {
    try { return recorded.source === new URL(requestedUrl).href; }
    catch { return false; }
  }
  return !response.url || response.url === String(requestedUrl);
}

export function crawlResponseUrl(response: Response, requestedUrl: string | URL): string {
  if (!isCrawlResponseFor(response, requestedUrl)) throw new Error('Crawler response does not match the requested URL');
  return provenance.get(response)?.target ?? (response.url || String(requestedUrl));
}
