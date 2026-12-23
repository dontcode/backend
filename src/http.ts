import { DontCodeError, type DontCodeErrorBody } from './errors'
import { readRateLimit, type RateLimitHints, type RateLimitStatus } from './rate-limit'
import { visitorHeaders, type ForVisitor } from './visitor'

/** Default per-request timeout, so a slow gateway cannot hang an auth guard for tens of seconds. */
export const DEFAULT_TIMEOUT_MS = 10_000

export interface TransportConfig {
    /** Project API key. When absent, no Authorization header is sent and the
     *  gateway responds with its own "Missing API key" 401. */
    apiKey?: string
    /**
     * The app's public origin, sent as `X-App-Url` so the project console can mark the deployment
     * live and capture a thumbnail.
     */
    appUrl?: string
    /** Gateway origin, already normalized (no trailing slash). */
    baseUrl: string
    /** Per-request timeout in ms. Defaults to `DEFAULT_TIMEOUT_MS`; `0` (or any
     *  non-positive value) disables it. */
    timeoutMs?: number
    /**
     * Called with the rate-limit status of every counted response, successes included, so an app
     * can ease off early. Throwing here cannot fail the request.
     */
    onRateLimit?: (status: RateLimitStatus) => void
}

export interface RequestOptions extends ForVisitor {
    /** End-user access token, sent as `X-Access-Token` (separate from the
     *  project API key). Required by signed-in auth calls. */
    accessToken?: string
    /** Override the client's timeout for this one call (ms). `0` disables it. */
    timeoutMs?: number
    /** Further headers for this one call (the auth calls' capabilities). */
    headers?: Record<string, string>
}

/** The single place network requests are made: no retries, no caching. */
export class Transport {
    /** Latest status per namespace. Per namespace because that is how the
     *  budgets are cut: `db` having room says nothing about `db/migrate`. */
    private readonly limits = new Map<string, RateLimitStatus>()
    private latest?: RateLimitStatus

    constructor(private readonly config: TransportConfig) {}

    /** Latest status for one namespace, or the most recent from any namespace. */
    rateLimitStatus(namespace?: string): RateLimitStatus | undefined {
        return namespace ? this.limits.get(namespace) : this.latest
    }

    /** Latest status for every namespace this transport has called. */
    rateLimitStatuses(): RateLimitStatus[] {
        return [...this.limits.values()]
    }

    /** HMAC-SHA256 of `value` under the project's API key, base64url. */
    async sign(value: string): Promise<string> {
        if (!this.config.apiKey) throw new Error('This sign-in needs your project API key')
        const encoder = new TextEncoder()
        const key = await globalThis.crypto.subtle.importKey(
            'raw',
            encoder.encode(this.config.apiKey),
            { name: 'HMAC', hash: 'SHA-256' },
            false,
            ['sign']
        )
        const bytes = new Uint8Array(
            await globalThis.crypto.subtle.sign('HMAC', key, encoder.encode(value))
        )
        let binary = ''
        for (const byte of bytes) binary += String.fromCharCode(byte)
        return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    }

    private headers(opts?: RequestOptions): Record<string, string> {
        const headers = visitorHeaders(opts?.request)
        if (this.config.apiKey) headers['Authorization'] = `Bearer ${this.config.apiKey}`
        if (this.config.appUrl) headers['X-App-Url'] = this.config.appUrl
        if (opts?.accessToken) headers['X-Access-Token'] = opts.accessToken
        if (opts?.headers) Object.assign(headers, opts.headers)
        return headers
    }

    private url(path: string): string {
        return `${this.config.baseUrl}${path}`
    }

    private timeout(opts?: RequestOptions): number {
        const value = opts?.timeoutMs ?? this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS
        return value > 0 ? value : 0
    }

    /**
     * A timeout throws 408 `Timeout` and other transport failures 0 `NetworkError`, so a guard can
     * tell "backend down" from 401 "signed out".
     */
    private async send(path: string, init: RequestInit, opts?: RequestOptions): Promise<Response> {
        const timeoutMs = this.timeout(opts)
        const controller = timeoutMs > 0 ? new AbortController() : undefined
        const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined
        try {
            return await fetch(this.url(path), { ...init, signal: controller?.signal })
        } catch (err) {
            if (controller?.signal.aborted) {
                throw new DontCodeError(408, {
                    error: `Request to ${path} timed out after ${timeoutMs}ms`,
                    code: 'Timeout',
                })
            }
            throw new DontCodeError(0, {
                error: err instanceof Error ? err.message : 'Network request failed',
                code: 'NetworkError',
            })
        } finally {
            if (timer) clearTimeout(timer)
        }
    }

    /** GET and parse the JSON response. */
    async get<T>(path: string, opts?: RequestOptions): Promise<T> {
        const res = await this.send(path, { method: 'GET', headers: this.headers(opts) }, opts)
        return this.parse<T>(res, path)
    }

    /** POST a JSON body and parse the JSON response. */
    async json<T>(path: string, body?: unknown, opts?: RequestOptions): Promise<T> {
        const res = await this.send(
            path,
            {
                method: 'POST',
                headers: { ...this.headers(opts), 'Content-Type': 'application/json' },
                body: JSON.stringify(body ?? {}),
            },
            opts
        )
        return this.parse<T>(res, path)
    }

    /** PUT a JSON body and parse the JSON response. */
    async put<T>(path: string, body?: unknown, opts?: RequestOptions): Promise<T> {
        const res = await this.send(
            path,
            {
                method: 'PUT',
                headers: { ...this.headers(opts), 'Content-Type': 'application/json' },
                body: JSON.stringify(body ?? null),
            },
            opts
        )
        return this.parse<T>(res, path)
    }

    /** PATCH a JSON body and parse the JSON response. */
    async patch<T>(path: string, body?: unknown, opts?: RequestOptions): Promise<T> {
        const res = await this.send(
            path,
            {
                method: 'PATCH',
                headers: { ...this.headers(opts), 'Content-Type': 'application/json' },
                body: JSON.stringify(body ?? {}),
            },
            opts
        )
        return this.parse<T>(res, path)
    }

    /** DELETE and parse the JSON response. */
    async del<T>(path: string, opts?: RequestOptions): Promise<T> {
        const res = await this.send(path, { method: 'DELETE', headers: this.headers(opts) }, opts)
        return this.parse<T>(res, path)
    }

    /** PUT a multipart form (file uploads). The runtime sets the boundary. */
    async multipart<T>(path: string, form: FormData, opts?: RequestOptions): Promise<T> {
        const res = await this.send(
            path,
            { method: 'PUT', headers: this.headers(opts), body: form },
            opts
        )
        return this.parse<T>(res, path)
    }

    /**
     * POST and return the response itself once ok, for server-sent events or audio; a failure
     * throws as `json()` would.
     */
    async raw(path: string, body: string | FormData, opts?: RequestOptions): Promise<Response> {
        const headers = this.headers(opts)
        // A FormData body sets its own multipart type, boundary included.
        if (typeof body === 'string') headers['Content-Type'] = 'application/json'
        const res = await this.send(path, { method: 'POST', headers, body }, opts)
        if (!res.ok) return this.parse<never>(res, path)
        const rateLimit = readRateLimit(res.status, res.headers, path, undefined)
        if (rateLimit) this.record(rateLimit)
        return res
    }

    private async parse<T>(res: Response, path: string): Promise<T> {
        const raw = await res.text()
        let data: unknown = null
        if (raw) {
            try {
                data = JSON.parse(raw)
            } catch {
                data = { error: raw }
            }
        }

        // Read the budget before anything can throw, so a refusal and a
        // success record it the same way.
        const hints = (data && typeof data === 'object' ? data : undefined) as
            | RateLimitHints
            | undefined
        const rateLimit = readRateLimit(res.status, res.headers, path, hints)
        if (rateLimit) this.record(rateLimit)

        if (!res.ok) {
            const body: DontCodeErrorBody =
                data && typeof data === 'object'
                    ? (data as DontCodeErrorBody)
                    : { error: res.statusText || 'Request failed' }
            throw new DontCodeError(res.status, body, rateLimit)
        }
        return data as T
    }

    private record(status: RateLimitStatus): void {
        this.limits.set(status.namespace, status)
        this.latest = status
        try {
            this.config.onRateLimit?.(status)
        } catch {
            // An observer is not allowed to break the call it observed.
        }
    }
}
