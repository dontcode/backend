/**
 * Twins, change together: dontcode-backend lib/public-api/visitor.ts, auth-service
 * lib/auth/visitor.ts and @dontcode/auth src/server/visitor-headers.ts. The gateway passes them
 * only with your API key.
 */
export const VISITOR_HEADERS = {
    ip: 'x-dontcode-client-ip',
    agent: 'x-dontcode-client-agent',
    country: 'x-dontcode-client-country',
} as const

/** A longer user agent is cut to this, never dropped. The gateway cuts at the same length. */
export const MAX_AGENT_LENGTH = 512

/** Anything with a `get`: a Fetch `Headers`, or Next's `await headers()`. */
export interface HeaderGetter {
    get(name: string): string | null | undefined
}

/** Node's `req.headers` (Express, Fastify, Koa): lower-cased names. */
export type HeaderRecord = { readonly [name: string]: string | readonly string[] | undefined }

/** The request your server is answering: a Fetch `Request`, Node's `req`, or its headers alone. */
export type VisitorRequest =
    | { readonly headers: HeaderGetter | HeaderRecord }
    | HeaderGetter
    | HeaderRecord

/** What Cloudflare says when it does not know the country. */
const UNKNOWN_COUNTRY = 'XX'

/** Where hosts put the visitor's country: Vercel, Cloudflare, CloudFront. */
const COUNTRY_HEADERS = ['x-vercel-ip-country', 'cf-ipcountry', 'cloudfront-viewer-country']

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/

/** One IP address, no list, port, range or host. `node:net` is not available in
 *  every runtime this package runs in, so IPv6 is checked by the URL parser. */
function isIp(value: string): boolean {
    if (IPV4.test(value)) return true
    if (!value.includes(':') || !/^[0-9a-f:.]+$/i.test(value)) return false
    try {
        new URL(`http://[${value}]`)
        return true
    } catch {
        return false
    }
}

function headerReader(request: VisitorRequest): (name: string) => string | undefined {
    // A request carries its headers; a headers object is read as it is. A
    // visitor's own header named `headers` is a string, so it never counts.
    const nested = (request as { headers?: unknown }).headers
    const source = (
        nested && typeof nested === 'object' && !Array.isArray(nested) ? nested : request
    ) as HeaderGetter | HeaderRecord
    if (typeof source.get === 'function') {
        const getter = source as HeaderGetter
        return (name) => getter.get(name) ?? undefined
    }
    const record = source as HeaderRecord
    return (name) => {
        const value = record[name]
        return typeof value === 'string' ? value : value?.join(', ')
    }
}

/**
 * Headers naming the visitor, or `{}`; never throws. IP from the first `x-forwarded-for` entry or
 * `x-real-ip` (spoofable behind appending proxies, affecting only your app's counters). Incoming
 * `x-dontcode-client-*` headers are never read.
 */
export function visitorHeaders(request: VisitorRequest | null | undefined): Record<string, string> {
    if (!request || typeof request !== 'object') return {}
    try {
        const read = headerReader(request)
        const ip = [read('x-forwarded-for')?.split(',')[0], read('x-real-ip')]
            .map((value) => value?.trim())
            .find((value) => !!value && isIp(value))
        const agent = read('user-agent')?.trim().slice(0, MAX_AGENT_LENGTH)
        const country = COUNTRY_HEADERS.map((name) => read(name)?.trim()).find(
            (value) =>
                !!value && /^[A-Za-z]{2}$/.test(value) && value.toUpperCase() !== UNKNOWN_COUNTRY
        )

        const headers: Record<string, string> = {}
        if (ip) headers[VISITOR_HEADERS.ip] = ip
        if (agent) headers[VISITOR_HEADERS.agent] = agent
        if (country) headers[VISITOR_HEADERS.country] = country.toUpperCase()
        return headers
    } catch {
        return {}
    }
}

/** Mixed into every auth input made for one of your visitors. */
export interface ForVisitor {
    /**
     * The visitor's request, so per-visitor sign-in limits count them rather than your server;
     * without it the per-address limit is skipped.
     */
    request?: VisitorRequest
}
