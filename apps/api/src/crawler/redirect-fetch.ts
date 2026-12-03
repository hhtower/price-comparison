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

interface RouteHint {
  url: string;
  expires: number;
  crossedOrigin: boolean;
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
export function createRedirectFetch(send: RedirectSend): (url: string | URL, init?: RequestInit) => Promise<Response> {
  const hints = new Map<string, RouteHint>();
  return async (url, init = {}) => {
    const sourceUrl = checkedUrl(url);
    const originalMethod = (init.method ?? 'GET').toUpperCase();
    if (!['GET', 'HEAD', 'POST'].includes(originalMethod)) throw new Error('Unsupported crawler request method');
    if (originalMethod !== 'POST' && init.body != null) throw new Error('GET and HEAD cannot have a request body');

    // Admission waits share this budget; send owns the shorter network timeout.
    const signal = AbortSignal.any([AbortSignal.timeout(5 * 60_000), ...(init.signal ? [init.signal] : [])]);
    signal.throwIfAborted();
    const automatic = init.redirect !== 'manual' && init.redirect !== 'error';
    const key = `${originalMethod} ${sourceUrl.href}`;
    for (const [entry, hint] of hints) if (hint.expires <= Date.now()) hints.delete(entry);
    const hint = automatic ? hints.get(key) : undefined;
    let current = hint ? checkedUrl(hint.url) : sourceUrl;
    let redirected = !!hint;
    let crossedOrigin = hint?.crossedOrigin ?? false;
    let method = originalMethod;
    let body = init.body;
    const headers = new Headers(init.headers);
    if (hint) redirectHeaders(headers, current, crossedOrigin);
    const visited = new Set<string>([`${method} ${current.href}`]);
    let redirects = 0;
    let activeResponse: Response | undefined;
    let onAbort = () => {};
    const interrupted = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        if (activeResponse) void release(activeResponse);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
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
            if (!result.ok || method !== originalMethod || current.href === sourceUrl.href) hints.delete(key);
            else if (redirected) {
              hints.delete(key);
              if (hints.size >= maxHints) hints.delete(hints.keys().next().value!);
              hints.set(key, { url: current.href, expires: hint?.expires ?? Date.now() + hintTtlMs, crossedOrigin });
            }
          }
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
      if (automatic) hints.delete(key);
      if (activeResponse) void release(activeResponse);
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
