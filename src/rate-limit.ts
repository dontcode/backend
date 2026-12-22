/**
 * The gateway sends `RateLimit-*` headers on every counted response, per namespace, so callers can
 * slow down before being refused.
 */

/** Just enough of `Headers` to read one field. Kept structural so a stubbed or
 *  polyfilled response can never crash the parse. */
export interface HeaderReader {
    get(name: string): string | null | undefined
}

/**
 * One namespace's budget as of its last response; numbers are absent when the response wasn't
 * counted.
 */
export interface RateLimitStatus {
    /**
     * Budget name (`db/read`, `db/write`, `auth`, …), matching `RateLimit-Scope` and a refusal's
     * `scope`; db reads and writes are separate.
     */
    namespace: string
    /** Requests allowed per window. */
    limit?: number
    /** Requests left in the current window. At `0`, the next call may be refused. */
    remaining?: number
    /** Whole seconds until the window resets. */
    reset?: number
    /** Raw policy string, e.g. `600;w=60`. */
    policy?: string
    /** Seconds to wait before retrying. Set when the request was refused. */
    retryAfter?: number
    /** True when this response *was* the refusal, not a survivor of the budget. */
    exceeded: boolean
}

/** Read-only view of what the client has learned about its budgets. */
export interface RateLimitView {
    /**
     * Latest status for one namespace, or the most recent of any; `undefined` until a counted
     * response arrives.
     */
    status(namespace?: string): RateLimitStatus | undefined
    /** Latest status for every namespace this client has called. */
    all(): RateLimitStatus[]
}

/** Fields of a platform error body that speak to rate limiting. Passed in
 *  rather than imported so this module stays dependency-free. */
export interface RateLimitHints {
    rate_limit?: unknown
    timeleft?: unknown
    code?: unknown
    limit_kind?: unknown
}

/** Codes the platform sends when a plan's quota for its period is used up. */
const QUOTA_CODES: ReadonlySet<string> = new Set(['DB_QUOTA_EXCEEDED', 'PAGE_AI_DAILY_LIMIT'])

/** The periods of a plan's email limits, as notifications-service names them. */
const QUOTA_PERIODS: ReadonlySet<string> = new Set(['daily', 'monthly'])

/**
 * True when a plan's period quota is used up rather than a per-minute limit; retrying never helps.
 */
export function isQuotaRefusal(status: number, hints?: RateLimitHints): boolean {
    if (status < 400 || !hints) return false
    if (typeof hints.code === 'string' && QUOTA_CODES.has(hints.code)) return true
    return typeof hints.limit_kind === 'string' && QUOTA_PERIODS.has(hints.limit_kind)
}

/**
 * Longest first so nested namespaces beat their parent; values must match the gateway's `scope`.
 */
const NESTED_NAMESPACES = ['db/migrate']

/**
 * A fallback guess only (`/db` spends from both `db/read` and `db/write`); prefer the gateway's
 * `RateLimit-Scope`.
 */
export function namespaceFromPath(path: string): string {
    const rest = path.replace(/^\/api\/v1/, '').replace(/^\/+/, '')
    const [head = ''] = rest.split(/[?#]/)
    const segments = head.split('/').filter(Boolean)
    if (segments.length === 0) return 'info'
    for (const nested of NESTED_NAMESPACES) {
        const depth = nested.split('/').length
        if (segments.slice(0, depth).join('/') === nested) return nested
    }
    return segments[0] ?? 'info'
}

function num(raw: string | null | undefined): number | undefined {
    if (raw === null || raw === undefined || raw === '') return undefined
    const value = Number(raw)
    return Number.isFinite(value) ? value : undefined
}

function hint(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Returns `undefined` when the response reports no budget; a refusal always produces a status,
 * headers or not.
 */
export function readRateLimit(
    status: number,
    headers: HeaderReader | undefined,
    path: string,
    hints?: RateLimitHints
): RateLimitStatus | undefined {
    const read = (name: string): string | undefined => {
        try {
            return headers?.get?.(name) ?? undefined
        } catch {
            return undefined
        }
    }

    const scope = read('RateLimit-Scope') || undefined
    const limit = num(read('RateLimit-Limit'))
    const remaining = num(read('RateLimit-Remaining'))
    const reset = num(read('RateLimit-Reset'))
    const policy = read('RateLimit-Policy') || undefined
    const retryAfterHeader = num(read('Retry-After'))
    // A used-up quota is a 429 too, but it is not this budget's refusal: the
    // headers on it still describe the per-minute window, which has room.
    const exceeded =
        !isQuotaRefusal(status, hints) && (status === 429 || hints?.rate_limit === true)

    const counted =
        limit !== undefined ||
        remaining !== undefined ||
        reset !== undefined ||
        policy !== undefined ||
        retryAfterHeader !== undefined
    if (!counted && !exceeded) return undefined

    // On a refusal, fall back through everything that carries a wait: the
    // header, the body's `timeleft`, then the window reset.
    const retryAfter = exceeded
        ? (retryAfterHeader ?? hint(hints?.timeleft) ?? reset)
        : retryAfterHeader

    return {
        // Prefer the gateway's scope: a wrong path guess makes two budgets overwrite each other.
        namespace: scope ?? namespaceFromPath(path),
        ...(limit !== undefined ? { limit } : {}),
        ...(remaining !== undefined ? { remaining } : {}),
        ...(reset !== undefined ? { reset } : {}),
        ...(policy !== undefined ? { policy } : {}),
        ...(retryAfter !== undefined ? { retryAfter } : {}),
        exceeded,
    }
}
