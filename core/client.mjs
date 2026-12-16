/**
 * HTTP client for the Albato API, shared by the Builder MCP and the automations MCP.
 *
 * What's here and why:
 *  - API responses are wrapped in {success, data, errors}; the model needs the errors verbatim;
 *  - lists come in pages and are silently cut, so callAll fetches everything;
 *  - no more than MAX_IN_FLIGHT requests in flight per client;
 *  - transient failures (429, plus 5xx for GET, network, timeout) are retried with a pause, up to retries times;
 *  - the request context (workspace, space) is not the core's concern: a subclass overrides
 *    contextFor(req) and returns headers. The core only sets them and doesn't hold a queue
 *    slot while the context is being looked up (the lookup calls the API itself).
 *
 * The API has non-standard verbs (TEST, COPY, RESTORE), so nothing here assumes
 * the standard set.
 */

/** Pages of 50, the upper limit the API accepts. */
export const PER_PAGE = 50;

/** With expand, pages are smaller: the backend assembles relations slowly, small pages go in parallel. */
export const PER_PAGE_EXPANDED = 10;

/** Requests in flight per client. */
const MAX_IN_FLIGHT = 8;

/** Transient responses on which GET is retried (429 is retried for any verb). */
const RETRY_GET_STATUSES = new Set([500, 502, 503, 504]);

/** Never wait longer than this between attempts, even if Retry-After asks for more. */
const RETRY_MAX_WAIT_MS = 30_000;

/** Retry-After: seconds or an HTTP date → ms; missing or garbage → undefined. */
export const parseRetryAfter = (value, now = Date.now()) => {
    if (value === null || value === undefined || value === '') return undefined;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const at = Date.parse(value);
    return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
};

export const readPagination = (headers) => {
    const num = (name) => {
        const value = Number(headers.get(name));
        return Number.isFinite(value) && value > 0 ? value : null;
    };

    return {
        page: num('x-pagination-current-page'),
        pageCount: num('x-pagination-page-count'),
        perPage: num('x-pagination-per-page'),
        total: num('x-pagination-total-count'),
    };
};

/** Flat query: nested objects in PHP notation, filter[title][like]=… */
export const flattenQuery = (query, prefix = '', out = []) => {
    for (const [key, value] of Object.entries(query ?? {}))
    {
        if (value === undefined || value === null) continue;

        const name = prefix ? `${prefix}[${key}]` : key;
        if (Array.isArray(value))
        {
            value.forEach((item, i) => {
                if (item !== null && typeof item === 'object') flattenQuery(item, `${name}[${i}]`, out);
                else out.push([`${name}[]`, String(item)]);
            });
        }
        else if (typeof value === 'object') flattenQuery(value, name, out);
        else out.push([name, String(value)]);
    }

    return out;
};

export class AlbatoClient
{
    constructor({
        baseUrl, token, fetchImpl = globalThis.fetch, timeoutMs = 30_000,
        retries = 3, retryBaseMs = 500, sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
        reloadToken = null,
    })
    {
        /**
         * () => the current token from its source (mcp/.env) or null. Called on a 401: when the token
         * there is no longer the one the request went with, it replaces this.token and the request is
         * repeated once. A 401 means the API didn't run the request, so the repeat is safe for writes.
         */
        this.reloadToken = reloadToken;
        this.retries = retries;
        this.retryBaseMs = retryBaseMs;
        this.sleep = sleep;
        if (!baseUrl) throw new Error('AlbatoClient: baseUrl is required');
        if (!token) throw new Error('AlbatoClient: token is required');

        this.baseUrl = baseUrl.replace(/\/+$/, '');
        this.token = token;
        this.fetchImpl = fetchImpl;
        this.timeoutMs = timeoutMs;
        this.inFlight = 0;
        this.waiting = [];
    }

    /**
     * Request context headers. The core doesn't know the context, so it is {} by default; a subclass
     * picks the workspace/space. req.headers, if set, take precedence.
     */
    // eslint-disable-next-line class-methods-use-this, no-unused-vars
    async contextFor(req)
    {
        return {};
    }

    /** Queue to the API: no more than MAX_IN_FLIGHT requests at once, the rest wait. */
    async slot(run)
    {
        if (this.inFlight >= MAX_IN_FLIGHT) await new Promise((resolve) => this.waiting.push(resolve));
        else this.inFlight += 1;

        try { return await run(); }
        finally
        {
            const next = this.waiting.shift();
            if (next) next();
            else this.inFlight -= 1;
        }
    }

    /** Substitutes :params into the path template. */
    static resolvePath(template, params = {})
    {
        return template.replace(/:(\w+)/g, (_, name) => {
            const value = params[name];
            if (value === undefined || value === null)
            {
                throw new Error(`path parameter :${name} is not set for ${template}`);
            }
            return encodeURIComponent(String(value));
        });
    }

    /**
     * The whole list: the first page, then the rest at once. maxPages is a safety limit;
     * when it's hit, the response has truncated.
     */
    async callAll({ query, maxPages = 40, perPage, ...req })
    {
        const size = perPage ?? (query?.expand ? PER_PAGE_EXPANDED : PER_PAGE);
        const page = (n) => this.call({ ...req, query: { ...query, page: n, 'per-page': size } });

        const first = await page(1);
        if (!first.ok) return first;
        if (!Array.isArray(first.data)) return first;

        const pageCount = first.pagination?.pageCount ?? 1;
        const rest = await Promise.all(Array.from({ length: Math.max(0, Math.min(pageCount, maxPages) - 1) },
            (_, i) => page(i + 2)));

        const failed = rest.find((res) => !res.ok);
        if (failed) return failed;

        return {
            ok: true,
            status: 200,
            data: [first, ...rest].flatMap((res) => (Array.isArray(res.data) ? res.data : [])),
            pagination: { ...first.pagination, page: null },
            ...(pageCount > maxPages ? { truncated: { pageCount, maxPages } } : {}),
        };
    }

    /**
     * The context is chosen before the queue: its lookup calls the API itself and holds no slot.
     * Transient failures are retried (retryDelay); the pause is outside the queue and holds no slot.
     */
    async call(req)
    {
        let context = await this.contextFor(req);
        let full = { ...req, headers: { ...context, ...req.headers } };
        let reloaded = false;

        for (let attempt = 1; ; attempt += 1)
        {
            // The token the request actually goes with: read when it leaves the queue, as send() does.
            let sentWith = this.token;
            const res = await this.slot(() => { sentWith = this.token; return this.send(full); });

            if (res.status === 401 && !reloaded && this.adoptFreshToken(sentWith))
            {
                // The token may belong to another account now: the context is looked up again.
                reloaded = true;
                context = await this.contextFor(req);
                full = { ...req, headers: { ...context, ...req.headers } };
                attempt -= 1;
                continue;
            }

            const wait = this.retryDelay(res, req.verb, attempt);
            if (wait === null) return attempt > 1 ? { ...res, attempts: attempt } : res;
            await this.sleep(wait);
        }
    }

    /**
     * After a 401: is there a token newer than the one the request went with? Compared with sentWith,
     * not this.token: requests running in parallel all get 401 with the old token, and the first one
     * may already have swapped it in; the others must repeat too.
     */
    adoptFreshToken(sentWith)
    {
        if (!this.reloadToken) return false;

        let fresh = null;
        try { fresh = this.reloadToken(); }
        catch { return false; }

        if (!fresh || fresh === sentWith) return false;
        if (fresh !== this.token)
        {
            this.token = fresh;
            this.tokenChanged();
        }
        return true;
    }

    /** The token was replaced: a subclass drops what it cached for the old one. */
    // eslint-disable-next-line class-methods-use-this
    tokenChanged() {}

    /**
     * In how many ms to retry the request, or null to not retry.
     * 429: the request was not accepted, a retry is safe for any verb. Network, timeout and 5xx: only
     * for GET: a write may have reached the backend, and a retry would duplicate it.
     */
    retryDelay(res, verb, attempt)
    {
        if (res.ok || attempt > this.retries) return null;
        const transient = res.status === 429
            || (verb === 'GET' && (res.status === 0 || RETRY_GET_STATUSES.has(res.status)));
        if (!transient) return null;

        if (res.retryAfterMs !== undefined) return Math.min(res.retryAfterMs, RETRY_MAX_WAIT_MS);
        const backoff = this.retryBaseMs * 2 ** (attempt - 1);
        return Math.min(backoff + Math.floor(Math.random() * this.retryBaseMs), RETRY_MAX_WAIT_MS);
    }

    async send({ verb, path, params, body, query, headers = {} })
    {
        const url = new URL(this.baseUrl + AlbatoClient.resolvePath(path, params));
        for (const [k, v] of flattenQuery(query)) url.searchParams.append(k, v);

        const method = verb.includes('/') ? 'PATCH' : verb;

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);

        const clean = Object.fromEntries(Object.entries(headers)
            .filter(([, v]) => v !== undefined && v !== null)
            .map(([k, v]) => [k, String(v)]));

        try
        {
            const res = await this.fetchImpl(url.toString(), {
                method,
                headers: {
                    Authorization: `Bearer ${this.token}`,
                    Accept: 'application/json',
                    ...clean,
                    ...(body ? { 'Content-Type': 'application/json' } : {}),
                },
                ...(body ? { body: JSON.stringify(body) } : {}),
                signal: controller.signal,
            });

            const text = await res.text();
            let parsed = null;
            try { parsed = text ? JSON.parse(text) : null; } catch { /* keep it raw */ }

            if (!res.ok || parsed?.success === false)
            {
                const retryAfterMs = parseRetryAfter(res.headers?.get?.('retry-after'));
                return {
                    ok: false,
                    status: res.status,
                    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
                    errors: normalizeErrors(parsed?.errors ?? parsed?.message ?? text.slice(0, 2000)),
                    raw: parsed ?? text,
                };
            }

            return {
                ok: true,
                status: res.status,
                data: parsed && typeof parsed === 'object' && 'data' in parsed ? parsed.data : parsed,
                pagination: readPagination(res.headers),
            };
        }
        catch (err)
        {
            const reason = err.name === 'AbortError' ? `timeout ${this.timeoutMs} ms` : err.message;
            return { ok: false, status: 0, errors: [`network error: ${reason}`] };
        }
        finally
        {
            clearTimeout(timer);
        }
    }
}

/** API errors come as a string, an array, or an object field → [messages]. Normalize to an array. */
export const normalizeErrors = (errors) => {
    if (errors === null || errors === undefined || errors === '') return ['empty error response'];
    // The backend returns validation errors as [{field, message}] (HTTP 400), exceptions as strings.
    if (Array.isArray(errors))
    {
        return errors.map((e) => (typeof e === 'string' ? e
            : e && typeof e === 'object' && 'message' in e ? (e.field ? `${e.field}: ${e.message}` : String(e.message))
                : JSON.stringify(e)));
    }
    if (typeof errors === 'object')
    {
        return Object.entries(errors).map(([field, msg]) =>
            `${field}: ${Array.isArray(msg) ? msg.join('; ') : typeof msg === 'string' ? msg : JSON.stringify(msg)}`);
    }

    return [String(errors)];
};
