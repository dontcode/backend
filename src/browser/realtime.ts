import type { ConnectionToken } from '../types'

/**
 * Realtime in the browser: subscribe and publish over the socket your server
 * opened the door to. The API key never reaches the page: your server mints a
 * channel-scoped token (`client.realtime.mintToken`) for a visitor it has
 * checked, taking who they are from their session, and this:
 *
 *   1. asks your route (or your `getToken`) for a token for its channels;
 *   2. opens a WebSocket with it, ready when the service says which channels
 *      it may publish to, who it sends as and when its token ends;
 *   3. fans messages out per channel, each with `from`, the sender as the
 *      service stamped it (none for your server's own publishes);
 *   4. renews the token a minute before it ends (a fifth of its life for a
 *      token shorter than five minutes), waiting for the new socket to be
 *      ready before closing the old one, and reconnects with backoff when the
 *      socket drops, until your route refuses (403, or any 4xx but 408 and
 *      429). A socket the service closed because its token ended (4001) is a
 *      renewal that came late, never an error.
 *
 * Twin of @dontcode/realtime's client (src/client/realtime-client.ts). Its
 * Backend parts: `getToken` beside `endpoint`, `onError` beside the console,
 * and renewal timed for a token as short as your server mints.
 */

export interface RealtimeMessage<T = unknown> {
    channel: string
    payload: T
    /**
     * Who sent it, as the service stamped it from the sender's own token: the
     * `identity` your server minted it with, or `anon:<connection id>` for a
     * token minted without one. Absent on a message your server published
     * (`client.realtime.publish`). A sender cannot set it, so trust it over
     * any name inside the payload.
     */
    from?: string
}

export type RealtimeHandler<T = unknown> = (message: RealtimeMessage<T>) => void

/**
 * Why `onError` was called:
 *
 * - `publish_not_granted`: this connection may not send on that channel
 *   (your server mints it with the channel in `publish`). Nobody received it.
 * - `invalid_frame`: the service could not read what this connection sent.
 * - `token_refused`: your token route refused (403, or another 4xx but 408
 *   and 429). The connection is closed and will not reconnect.
 */
export type RealtimeErrorCode = 'publish_not_granted' | 'invalid_frame' | 'token_refused'

export class RealtimeError extends Error {
    readonly code: RealtimeErrorCode
    /** The channel a refused publish was for. */
    readonly channel?: string
    /** The status your token route answered, on `token_refused`. */
    readonly status?: number

    constructor(
        code: RealtimeErrorCode,
        message: string,
        details: { channel?: string; status?: number } = {}
    ) {
        super(message)
        this.name = 'RealtimeError'
        this.code = code
        if (details.channel !== undefined) this.channel = details.channel
        if (details.status !== undefined) this.status = details.status
    }
}

export interface ConnectRealtimeOptions {
    /** The channels this page uses: the token is minted for exactly these. */
    channels: string[]
    /**
     * Your route that answers `client.realtime.mintToken(...)` for this visitor:
     * POSTed `{ channels }`, answering `{ token, url }`. It takes who the person
     * is from their session. Default `/api/realtime`. Or pass `getToken` to
     * fetch it your own way.
     */
    endpoint?: string
    /**
     * Fetch the token your own way. Throw an error with `status` 403 (a
     * DontCodeError carries one) to refuse: the connection stops asking.
     */
    getToken?: (request: { channels: string[] }) => Promise<ConnectionToken>
    /**
     * Something was refused once the connection was open: a publish, a frame
     * or a new token (`code` says which). Without it, each is a console error.
     */
    onError?: (error: RealtimeError) => void
}

/** The close code the service gives a socket whose token ended (its grant.ts). */
const CLOSE_TOKEN_EXPIRED = 4001

/** How long before a token ends the connection renews it. */
const RENEW_BEFORE_MS = 60_000

/** A token shorter than this renews at four fifths of its life instead. */
const RENEW_SHARE = 5

/** When the token's end looks past already (a clock far off): try again in this long. */
const RENEW_AT_LEAST_MS = 5_000

/** The soonest a renewal runs, so a short token or an odd clock never renews in a tight loop. */
const RENEW_SOONEST_MS = 1_000

/** The clocks we read (a Date header, a token's iat) count whole seconds: allow for one. */
const CLOCK_GRAIN_MS = 1_000

const BACKOFF_START_MS = 500
const BACKOFF_MAX_MS = 10_000

/** A token, and how far the service's clock is ahead of this device's. */
interface Minted {
    token: string
    url: string
    clockOffset: number
}

/** What the service says when a socket is subscribed. */
interface Ready {
    socket: WebSocket
    publish: ReadonlySet<string>
    from: string | null
    expiresAt: number | null
}

/** A status the token route answers the same however often it is asked. */
const isRefusal = (status: number) =>
    status >= 400 && status < 500 && status !== 408 && status !== 429

function statusOf(error: unknown): number | undefined {
    if (!error || typeof error !== 'object' || !('status' in error)) return undefined
    const { status } = error
    return typeof status === 'number' ? status : undefined
}

/**
 * The service's clock when it signed the token (its `iat`, whole seconds),
 * for a token from `getToken`, which hands over no Date header. Null when the
 * token's claims cannot be read.
 */
function issuedAtMs(token: string): number | null {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    try {
        const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
        const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=')
        const claims: unknown = JSON.parse(atob(padded))
        if (!claims || typeof claims !== 'object') return null
        const { iat } = claims as Record<string, unknown>
        return typeof iat === 'number' && Number.isSafeInteger(iat) && iat > 0 ? iat * 1000 : null
    } catch {
        return null
    }
}

/** A frame from the service as fields, or null for one that is not an object. */
function frameOf(raw: unknown): Record<string, unknown> | null {
    let frame: unknown
    try {
        frame = JSON.parse(String(raw))
    } catch {
        return null
    }
    return frame && typeof frame === 'object' && !Array.isArray(frame)
        ? (frame as Record<string, unknown>)
        : null
}

function readyOf(socket: WebSocket, frame: Record<string, unknown>): Ready {
    const listed: unknown = frame.publish
    const publish: readonly unknown[] = Array.isArray(listed) ? listed : []
    return {
        socket,
        publish: new Set(publish.filter((c): c is string => typeof c === 'string')),
        from: typeof frame.from === 'string' && frame.from ? frame.from : null,
        expiresAt:
            typeof frame.expiresAt === 'number' && Number.isFinite(frame.expiresAt)
                ? frame.expiresAt
                : null,
    }
}

/**
 * How long until a token with `left` ms to live renews: a minute ahead, or a
 * fifth of its life for a short one, never sooner than a second; 5 s when its
 * end already looks past (the close at expiry renews sooner if it is).
 */
function renewalDelay(left: number): number {
    if (left <= 0) return RENEW_AT_LEAST_MS
    return Math.max(left - Math.min(RENEW_BEFORE_MS, left / RENEW_SHARE), RENEW_SOONEST_MS)
}

export class RealtimeConnection {
    private ws: WebSocket | null = null
    private readonly handlers = new Map<string, Set<RealtimeHandler>>()
    private readonly channels: readonly string[]
    private closed = false
    private backoff = BACKOFF_START_MS
    private retryTimer: ReturnType<typeof setTimeout> | null = null
    private renewTimer: ReturnType<typeof setTimeout> | null = null
    /** The socket being opened (the first, a renewal or a reconnect): one at a time. */
    private opening: Promise<void> | null = null
    /** The channels the current socket's token may publish to. */
    private publishable: ReadonlySet<string> = new Set()
    private sender: string | null = null

    constructor(private readonly options: ConnectRealtimeOptions) {
        this.channels = [...options.channels]
    }

    /**
     * Who this connection sends as, as every message it publishes is stamped:
     * the identity your server minted its token with, or `anon:<id>` (a new
     * one each time the connection renews). Compare it with `msg.from` to tell
     * this page's own messages, which come back to it too. Null until open.
     */
    get from(): string | null {
        return this.sender
    }

    /** One token; a refusal throws a `token_refused` RealtimeError, anything else an Error. */
    private async mint(): Promise<Minted> {
        const request = { channels: [...this.channels] }
        if (this.options.getToken) {
            let answer: ConnectionToken
            try {
                answer = await this.options.getToken(request)
            } catch (error) {
                const status = statusOf(error)
                if (status === undefined || !isRefusal(status)) throw error
                const said = error instanceof Error && error.message ? error.message : ''
                throw new RealtimeError(
                    'token_refused',
                    said || `getToken refused a realtime token (${status})`,
                    { status }
                )
            }
            const { token, url } = this.tokenOf(answer)
            const issued = issuedAtMs(token)
            return { token, url, clockOffset: issued === null ? 0 : issued - Date.now() }
        }
        const res = await fetch(this.options.endpoint ?? '/api/realtime', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify(request),
        })
        const json: unknown = await res.json().catch(() => null)
        const fields = json && typeof json === 'object' ? (json as Record<string, unknown>) : {}
        if (!res.ok) {
            const said = typeof fields.error === 'string' && fields.error ? fields.error : ''
            const message = said || `Could not get a realtime token (${res.status})`
            if (isRefusal(res.status)) {
                throw new RealtimeError('token_refused', message, { status: res.status })
            }
            throw new Error(message)
        }
        const { token, url } = this.tokenOf(fields)
        // Your route's clock (its Date header) against this device's, so a
        // device whose clock is off still renews in time.
        const routeNow = Date.parse(res.headers.get('date') ?? '')
        return { token, url, clockOffset: Number.isFinite(routeNow) ? routeNow - Date.now() : 0 }
    }

    private tokenOf(answer: unknown): ConnectionToken {
        const fields =
            answer && typeof answer === 'object' ? (answer as Record<string, unknown>) : {}
        const { token, url } = fields
        if (typeof token !== 'string' || !token || typeof url !== 'string' || !url) {
            throw new Error('The realtime token answer has no token')
        }
        return { token, url }
    }

    /** Open the connection. Resolves once the socket is subscribed. */
    async open(): Promise<void> {
        await this.replaceSocket()
    }

    /** A fresh socket in place of the current one, if any: one attempt at a time. */
    private replaceSocket(): Promise<void> {
        if (!this.opening) {
            this.opening = this.openSocket().finally(() => {
                this.opening = null
            })
        }
        return this.opening
    }

    private async openSocket(): Promise<void> {
        const minted = await this.mint()
        if (this.closed) return
        const ready = await new Promise<Ready>((resolve, reject) => {
            const ws = new WebSocket(`${minted.url}?token=${encodeURIComponent(minted.token)}`)
            let isReady = false
            ws.onmessage = (event) => {
                const frame = frameOf(event.data)
                if (isReady) {
                    if (frame) this.receive(frame)
                } else if (frame?.type === 'ready') {
                    isReady = true
                    resolve(readyOf(ws, frame))
                }
            }
            ws.onerror = () => {
                if (!isReady) reject(new Error('Realtime connection error'))
            }
            ws.onclose = (event) => {
                if (!isReady) reject(new Error('Realtime connection closed'))
                else this.dropped(ws, event.code)
            }
        })
        if (this.closed) {
            ready.socket.close()
            return
        }
        const previous = this.ws
        this.ws = ready.socket
        this.publishable = ready.publish
        this.sender = ready.from
        this.backoff = BACKOFF_START_MS
        if (this.retryTimer) {
            clearTimeout(this.retryTimer)
            this.retryTimer = null
        }
        // The new socket is subscribed before the old one closes: no gap.
        previous?.close()
        this.scheduleRenewal(ready.expiresAt, minted.clockOffset)
    }

    /** A socket closed: the current one means renewing or reconnecting; one replaced, nothing. */
    private dropped(socket: WebSocket, code: number): void {
        if (socket !== this.ws) return
        this.ws = null
        this.clearRenewal()
        // Its token ended before the renewal came through: renew now.
        if (code === CLOSE_TOKEN_EXPIRED) this.renew()
        else this.retry()
    }

    /** Ask again for a socket after the backoff: one that dropped, or a renewal that failed. */
    private retry(): void {
        if (this.closed || this.retryTimer) return
        const delay = this.backoff
        this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX_MS)
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null
            this.renew()
        }, delay)
    }

    private renew(): void {
        if (this.closed) return
        this.replaceSocket().catch((error: unknown) => {
            if (this.closed) return
            if (error instanceof RealtimeError && error.code === 'token_refused') {
                // Your route will answer the same: stop, and say so once.
                this.close()
                this.report(
                    new RealtimeError(
                        'token_refused',
                        `${this.options.getToken ? 'getToken' : (this.options.endpoint ?? '/api/realtime')} refused this connection (${error.message}); it is closed and will not reconnect`,
                        { status: error.status }
                    )
                )
                return
            }
            this.retry()
        })
    }

    /** Renew ahead of the token's end, by the service's clock as best this device can tell it. */
    private scheduleRenewal(expiresAt: number | null, clockOffset: number): void {
        this.clearRenewal()
        if (expiresAt === null) return
        const left = expiresAt - (Date.now() + clockOffset) - CLOCK_GRAIN_MS
        this.renewTimer = setTimeout(() => {
            this.renewTimer = null
            this.renew()
        }, renewalDelay(left))
    }

    private clearRenewal(): void {
        if (this.renewTimer) clearTimeout(this.renewTimer)
        this.renewTimer = null
    }

    private report(error: RealtimeError): void {
        if (!this.options.onError) {
            console.error(`[dontcode] ${error.message}`)
            return
        }
        try {
            this.options.onError(error)
        } catch (thrown) {
            console.error('[dontcode] realtime onError threw', thrown)
        }
    }

    /** A frame on a ready socket: a message for the handlers, or the service refusing a frame. */
    private receive(frame: Record<string, unknown>): void {
        const { type, channel, payload, from, error } = frame
        if (type === 'error') {
            if (error === 'publish_not_granted' && typeof channel === 'string') {
                this.report(
                    new RealtimeError(
                        'publish_not_granted',
                        `publish to "${channel}" was refused: this connection's token does not grant publish there`,
                        { channel }
                    )
                )
            } else {
                this.report(
                    new RealtimeError(
                        'invalid_frame',
                        'the realtime service could not read a frame this page sent'
                    )
                )
            }
            return
        }
        if (type !== 'message' || typeof channel !== 'string') return
        // The service stamps every message a socket sends; one with no `from`
        // is your server's. A `from` of any other shape is not trusted.
        let message: RealtimeMessage
        if (from === undefined) message = { channel, payload }
        else if (typeof from === 'string' && from) message = { channel, payload, from }
        else return
        for (const handler of this.handlers.get(channel) ?? []) handler(message)
    }

    /** Handle a channel's messages. Returns the function that stops. */
    subscribe<T = unknown>(channel: string, handler: RealtimeHandler<T>): () => void {
        let set = this.handlers.get(channel)
        if (!set) {
            set = new Set()
            this.handlers.set(channel, set)
        }
        set.add(handler as RealtimeHandler)
        return () => {
            this.handlers.get(channel)?.delete(handler as RealtimeHandler)
        }
    }

    /**
     * Send to a channel the token grants publish on. Everyone on the channel
     * receives it, this page included, stamped with this connection's `from`.
     * Anywhere else is refused here as `publish_not_granted` (to `onError`, or
     * the console), never thrown and never sent.
     */
    publish(channel: string, payload: unknown): void {
        if (!this.channels.includes(channel) || !this.publishable.has(channel)) {
            this.report(
                new RealtimeError(
                    'publish_not_granted',
                    `publish to "${channel}" was refused: ${
                        this.channels.includes(channel)
                            ? "this connection's token does not grant publish there"
                            : 'this connection was not opened for it; name it in connectRealtime({ channels })'
                    }`,
                    { channel }
                )
            )
            return
        }
        this.ws?.send(JSON.stringify({ type: 'publish', channel, payload }))
    }

    /** Close for good (in a component's cleanup); no reconnect follows. */
    close(): void {
        this.closed = true
        this.clearRenewal()
        if (this.retryTimer) clearTimeout(this.retryTimer)
        this.retryTimer = null
        const ws = this.ws
        this.ws = null
        ws?.close()
    }
}

/** Connect and open in one call. */
export async function connectRealtime(
    options: ConnectRealtimeOptions
): Promise<RealtimeConnection> {
    const connection = new RealtimeConnection(options)
    await connection.open()
    return connection
}
