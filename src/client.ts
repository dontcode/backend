import { AiApi, createAi } from './ai'
import { AuthApi, type BotCheckOption } from './auth'
import { CacheClient, createCache } from './cache'
import { createDb, type DbClient } from './db'
import { Transport } from './http'
import { createNotifications, NotificationsApi } from './notifications'
import { createPayments, PaymentsApi } from './payments'
import type { RateLimitStatus, RateLimitView } from './rate-limit'
import { createRealtime, RealtimeApi } from './realtime'
import type { SessionOptions } from './session'
import { createStorage, type StorageClient } from './storage'

const DEFAULT_BASE_URL = 'https://backend.dontcode.co'

export interface DontCodeClientOptions {
    /** Project API key (`dc_…`). Defaults to `process.env.DONTCODE_API_KEY`. */
    apiKey?: string
    /** Gateway origin. Defaults to `process.env.DONTCODE_API_URL`, then to
     *  `https://backend.dontcode.co`. */
    baseUrl?: string
    /**
     * The app's public URL, so the console can show it live. Defaults to `DONTCODE_APP_URL`, then
     * the host's variable. `''` opts out.
     */
    appUrl?: string
    /** Per-request timeout in ms. Default 10_000; `0` disables it. */
    timeoutMs?: number
    /** Caching + timeout policy for `auth.getSession` / `auth.sessionFromCookies`. */
    session?: SessionOptions
    /**
     * Your forms show the bot check (`true`), MFA too (`{ mfa: true }`). Off by default; only
     * enable once forms draw it.
     */
    botCheck?: BotCheckOption
    /**
     * Called after every counted response, successes too, with the remaining budget. Throwing here
     * cannot fail a request.
     */
    onRateLimit?: (status: RateLimitStatus) => void
}

export interface DontCodeClient {
    /** AI included in the owner's plan up to the app's daily AI limit: chat, vision, images,
     *  speech and agents. Server only. */
    ai: AiApi
    auth: AuthApi
    db: DbClient
    storage: StorageClient
    cache: CacheClient
    realtime: RealtimeApi
    notifications: NotificationsApi
    payments: PaymentsApi
    /** What this client last heard about its rate-limit budgets. Read it to
     *  pace work; `undefined` for a namespace means nothing counted there yet. */
    rateLimit: RateLimitView
}

/** Read an env var without assuming `process` exists (e.g. in the browser). */
function fromEnv(name: string): string | undefined {
    if (typeof process === 'undefined' || !process.env) return undefined
    return process.env[name]
}

/** `DONTCODE_APP_URL` wins, then host env vars; unparseable values are dropped. */
function detectAppUrl(explicit?: string): string | undefined {
    const candidate =
        explicit ??
        fromEnv('DONTCODE_APP_URL') ??
        // Vercel: the production domain, as a bare hostname.
        (fromEnv('VERCEL_PROJECT_PRODUCTION_URL') &&
            `https://${fromEnv('VERCEL_PROJECT_PRODUCTION_URL')}`) ??
        // Netlify's `URL` is trusted only with a Netlify marker; runtime functions get URL,
        // SITE_NAME and SITE_ID but not NETLIFY.
        (fromEnv('NETLIFY') || fromEnv('SITE_NAME') || fromEnv('SITE_ID')
            ? fromEnv('URL')
            : undefined) ??
        // Render: the service's full public URL.
        fromEnv('RENDER_EXTERNAL_URL') ??
        // Railway: the public domain, as a bare hostname.
        (fromEnv('RAILWAY_PUBLIC_DOMAIN') && `https://${fromEnv('RAILWAY_PUBLIC_DOMAIN')}`) ??
        // Fly.io: public apps serve at {app}.fly.dev with TLS by default.
        (fromEnv('FLY_APP_NAME') && `https://${fromEnv('FLY_APP_NAME')}.fly.dev`) ??
        // Koyeb: the service's default public domain, as a bare hostname.
        (fromEnv('KOYEB_PUBLIC_DOMAIN') && `https://${fromEnv('KOYEB_PUBLIC_DOMAIN')}`) ??
        // Cloudflare Pages sets this at build time only; at runtime set DONTCODE_APP_URL.
        fromEnv('CF_PAGES_URL')

    if (!candidate) return undefined
    try {
        const url = new URL(candidate)
        return url.protocol === 'https:' ? url.origin : undefined
    } catch {
        return undefined
    }
}

/**
 * Creates a DontCode backend client; the API key scopes every request to one project.
 *
 * import { dontcode } from 'dontcode'
 * const client = dontcode() // reads DONTCODE_API_KEY
 * await client.auth.signup({ email, password, role: 'editor' })
 */
export function dontcode(options: DontCodeClientOptions = {}): DontCodeClient {
    const apiKey = options.apiKey ?? fromEnv('DONTCODE_API_KEY')
    const baseUrl = (options.baseUrl ?? fromEnv('DONTCODE_API_URL') ?? DEFAULT_BASE_URL).replace(
        /\/+$/,
        ''
    )

    const appUrl = detectAppUrl(options.appUrl)

    const transport = new Transport({
        apiKey,
        appUrl,
        baseUrl,
        timeoutMs: options.timeoutMs,
        onRateLimit: options.onRateLimit,
    })

    return {
        ai: createAi(transport),
        auth: new AuthApi(transport, options.session, options.botCheck),
        db: createDb(transport),
        storage: createStorage(transport),
        cache: createCache(transport),
        realtime: createRealtime(transport),
        notifications: createNotifications(transport),
        payments: createPayments(transport),
        rateLimit: {
            status: (namespace?: string) => transport.rateLimitStatus(namespace),
            all: () => transport.rateLimitStatuses(),
        },
    }
}
