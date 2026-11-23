/**
 * Realtime pub/sub for the mock gateway.
 *
 * Production terminates WebSockets at a dedicated realtime service; the SDK's
 * `RealtimeApi` only ever talks to its HTTP control plane (mint token, publish,
 * presence) and hands the browser a `{ token, url }` to connect with. To make
 * `client.realtime` work end to end offline, the mock has to be BOTH halves:
 * the control plane AND the socket the browser connects to. So this module
 *
 *   - mints channel-scoped tokens by the live service's rules (workflows
 *     workers/realtime/src/grant.ts): 1-50 channels of 1-256 characters,
 *     `publish` a subset of them (every channel when left out), an identity
 *     of at most 256 characters, a ttl floored and held to 1-3600 s. The
 *     token is an unsigned JWT (there is no secret to keep) whose claims carry
 *     the grant with `iat` and `exp`, as the live one does;
 *   - upgrades WebSocket connections on the mock's own HTTP port, answers
 *     `{ type:'ready', channels, publish, from, expiresAt }`, and closes the
 *     socket with 4001 when its token ends;
 *   - fans a publish out to every socket on the channel, the sender included:
 *     from the HTTP endpoint with no `from`, from a socket's `publish` frame
 *     only to a channel its token grants publish on, stamped `from` (its
 *     identity, else `anon:<connection id>`). Anything else is answered
 *     `{ type:'error', error:'publish_not_granted', channel }` or
 *     `{ type:'error', error:'invalid_frame' }` and reaches nobody.
 *
 * The WebSocket framing (RFC 6455) is hand-rolled to keep the mock free of a
 * runtime dependency, mirroring how PGlite is the only (optional) one. It
 * handles what a browser actually sends: masked text frames (with 16/64-bit
 * extended lengths), fragmentation, ping/pong, and close. It is a DEV tool:
 * no per-message-deflate, no backpressure handling, no publish rate limit.
 */
import { createHash, randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** The live service's token rules (grant.ts). */
const TTL_MIN_SECONDS = 1
const TTL_MAX_SECONDS = 3600
const TTL_DEFAULT_SECONDS = 3600
const MAX_CHANNEL_LENGTH = 256
const MAX_IDENTITY_LENGTH = 256
/** A plan's default channels per token (the live service's plan-limits.ts). */
const MAX_CHANNELS_PER_TOKEN = 50
/** Close code a socket gets when its token ends. */
const CLOSE_TOKEN_EXPIRED = 4001

/** Opcodes we care about (RFC 6455 §5.2). */
const OP_CONTINUATION = 0x0
const OP_TEXT = 0x1
const OP_BINARY = 0x2
const OP_CLOSE = 0x8
const OP_PING = 0x9
const OP_PONG = 0xa

interface TokenGrant {
    channels: string[]
    publish: string[]
    identity?: string
    /** Issued at and expires at, seconds since the epoch. */
    iat: number
    exp: number
}

interface Connection {
    id: string
    socket: Duplex
    channels: Set<string>
    publish: Set<string>
    identity?: string
    /** What every message this socket sends is stamped with. */
    from: string
    exp: number
    expiry: ReturnType<typeof setTimeout> | null
    /** The mock has sent its close frame; nothing more is relayed. */
    closing: boolean
    /** Buffer of bytes received but not yet forming a complete frame. */
    pending: Buffer
    /** Accumulated payload of a fragmented message, and its leading opcode. */
    fragments: Buffer[]
    fragmentOpcode: number
}

/** Why a mint was refused: the live service's 400 codes. */
export type MockMintRefusal =
    | 'channels_required'
    | 'invalid_channel'
    | 'too_many_channels'
    | 'invalid_publish'
    | 'publish_not_in_channels'
    | 'invalid_identity'

export type MockMint =
    | { ok: true; token: string; url: string }
    | { ok: false; error: MockMintRefusal; limit?: number }

export interface MockRealtime {
    /** Mint a `{ token, url }` for a browser (the `/api/v1/realtime/token` body), or say why not. */
    mintToken(input: Record<string, unknown>): MockMint
    /** Server-side publish (the `/api/v1/realtime/publish` body). Returns delivered count. */
    publish(channel: string, payload: unknown): number
    /** Presence for a channel (the `/channels/:channel/presence` response). */
    presence(channel: string): Array<{ id: string; identity?: string }>
    /** Handle an HTTP `upgrade` event for a WebSocket connection. */
    handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void
    /** Drop every connection (server shutdown). */
    close(): void
}

const isChannel = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= MAX_CHANNEL_LENGTH

const isIdentity = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= MAX_IDENTITY_LENGTH

const isWholeSeconds = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0

/** A mint's lifetime: a number floored and held to 1-3600 s, anything else the default. */
function clampTtl(ttl: unknown): number {
    if (typeof ttl !== 'number' || !Number.isFinite(ttl)) return TTL_DEFAULT_SECONDS
    return Math.min(TTL_MAX_SECONDS, Math.max(TTL_MIN_SECONDS, Math.floor(ttl)))
}

type MintRead =
    | { ok: true; channels: string[]; publish: string[]; identity?: string; ttl: number }
    | { ok: false; error: MockMintRefusal; limit?: number }

/** POST /api/realtime/token's body, read as the live service reads it (grant.ts readMintRequest). */
function readMintRequest(body: Record<string, unknown>): MintRead {
    if (!Array.isArray(body.channels) || body.channels.length === 0) {
        return { ok: false, error: 'channels_required' }
    }
    const asked: unknown[] = body.channels
    if (!asked.every(isChannel)) return { ok: false, error: 'invalid_channel' }
    const channels = [...new Set(asked.filter(isChannel))]
    if (channels.length > MAX_CHANNELS_PER_TOKEN) {
        return { ok: false, error: 'too_many_channels', limit: MAX_CHANNELS_PER_TOKEN }
    }

    let publish = channels
    if (body.publish !== undefined) {
        if (!Array.isArray(body.publish)) return { ok: false, error: 'invalid_publish' }
        const sends: unknown[] = body.publish
        if (!sends.every(isChannel)) return { ok: false, error: 'invalid_publish' }
        const subscribed = new Set(channels)
        const named = [...new Set(sends.filter(isChannel))]
        if (!named.every((channel) => subscribed.has(channel))) {
            return { ok: false, error: 'publish_not_in_channels' }
        }
        publish = named
    }

    let identity: string | undefined
    const raw = body.identity
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        identity = String(raw)
    } else if (typeof raw === 'string' && raw !== '') {
        if (!isIdentity(raw)) return { ok: false, error: 'invalid_identity' }
        identity = raw
    } else if (raw !== undefined && raw !== null && raw !== '') {
        return { ok: false, error: 'invalid_identity' }
    }

    return { ok: true, channels, publish, identity, ttl: clampTtl(body.ttl) }
}

const base64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

/** An unsecured JWT (RFC 7519 §6): the live token's shape, with nothing to sign it. */
function encodeToken(grant: TokenGrant): string {
    return `${base64url({ alg: 'none', typ: 'JWT' })}.${base64url(grant)}.`
}

/** The grant a token carries, or null: not one the mock minted, stretched, or ended. */
function decodeToken(token: string, nowMs: number): TokenGrant | null {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    let claims: unknown
    try {
        claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    } catch {
        return null
    }
    if (!claims || typeof claims !== 'object' || Array.isArray(claims)) return null
    const { channels, publish, identity, iat, exp } = claims as Record<string, unknown>
    if (!isWholeSeconds(iat) || !isWholeSeconds(exp)) return null
    if (exp <= iat || exp - iat > TTL_MAX_SECONDS || exp * 1000 <= nowMs) return null
    if (!Array.isArray(channels) || !Array.isArray(publish)) return null
    const heard: unknown[] = channels
    const sent: unknown[] = publish
    if (heard.length === 0 || heard.length > MAX_CHANNELS_PER_TOKEN) return null
    if (!heard.every(isChannel) || !sent.every(isChannel)) return null
    const subscribed = new Set(heard)
    if (!sent.every((channel) => subscribed.has(channel))) return null
    if (identity !== undefined && !isIdentity(identity)) return null
    return {
        channels: heard.filter(isChannel),
        publish: sent.filter(isChannel),
        identity: isIdentity(identity) ? identity : undefined,
        iat,
        exp,
    }
}

/**
 * Build the realtime engine. `wsUrl()` returns the base WebSocket URL to embed
 * in minted tokens — read lazily because the mock may bind port 0 and only
 * learn its real port after it starts listening.
 */
export function createMockRealtime(opts: { wsUrl: () => string; quiet?: boolean }): MockRealtime {
    const connections = new Set<Connection>()

    function mintToken(input: Record<string, unknown>): MockMint {
        const read = readMintRequest(input)
        if (!read.ok) {
            return read.limit === undefined
                ? { ok: false, error: read.error }
                : { ok: false, error: read.error, limit: read.limit }
        }
        const iat = Math.floor(Date.now() / 1000)
        const grant: TokenGrant = {
            channels: read.channels,
            publish: read.publish,
            identity: read.identity,
            iat,
            exp: iat + read.ttl,
        }
        return { ok: true, token: encodeToken(grant), url: opts.wsUrl() }
    }

    /** Fan out to every socket on the channel, the sender included (as the live hub does). */
    function publish(channel: string, payload: unknown, from?: string): number {
        const frame = encodeText(
            JSON.stringify(
                from === undefined
                    ? { type: 'message', channel, payload }
                    : { type: 'message', channel, payload, from }
            )
        )
        let delivered = 0
        for (const conn of connections) {
            if (!conn.channels.has(channel)) continue
            if (writeFrame(conn, frame)) delivered++
        }
        return delivered
    }

    function presence(channel: string) {
        const members: Array<{ id: string; identity?: string }> = []
        for (const conn of connections) {
            if (conn.channels.has(channel)) members.push({ id: conn.id, identity: conn.identity })
        }
        return members
    }

    function writeFrame(conn: Connection, frame: Buffer): boolean {
        try {
            conn.socket.write(frame)
            return true
        } catch {
            drop(conn)
            return false
        }
    }

    function sendJson(conn: Connection, value: unknown): void {
        writeFrame(conn, encodeText(JSON.stringify(value)))
    }

    function forget(conn: Connection): void {
        connections.delete(conn)
        if (conn.expiry) clearTimeout(conn.expiry)
        conn.expiry = null
    }

    function drop(conn: Connection): void {
        forget(conn)
        conn.socket.destroy()
    }

    /** Close the socket with a status the browser reads as `CloseEvent.code`. */
    function closeWith(conn: Connection, code: number, reason: string): void {
        if (conn.closing) return
        conn.closing = true
        forget(conn)
        const payload = Buffer.alloc(2 + Buffer.byteLength(reason))
        payload.writeUInt16BE(code, 0)
        payload.write(reason, 2)
        try {
            conn.socket.write(encodeControl(OP_CLOSE, payload))
            conn.socket.end()
        } catch {
            conn.socket.destroy()
        }
    }

    function handleUpgrade(req: IncomingMessage, socket: Duplex, _head: Buffer): void {
        const key = req.headers['sec-websocket-key']
        const url = new URL(req.url ?? '/', 'http://localhost')
        const token = url.searchParams.get('token')
        const grant = token ? decodeToken(token, Date.now()) : null

        if (typeof key !== 'string' || !grant) {
            // A bad/expired token gets a plain 401 and the socket closed — the
            // client's `open()` rejects.
            socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
            socket.destroy()
            return
        }

        const accept = createHash('sha1')
            .update(key + WS_GUID)
            .digest('base64')
        socket.write(
            'HTTP/1.1 101 Switching Protocols\r\n' +
                'Upgrade: websocket\r\n' +
                'Connection: Upgrade\r\n' +
                `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
        )

        const id = randomUUID()
        const conn: Connection = {
            id,
            socket,
            channels: new Set(grant.channels),
            publish: new Set(grant.publish),
            identity: grant.identity,
            from: grant.identity ?? `anon:${id}`,
            exp: grant.exp,
            expiry: null,
            closing: false,
            pending: Buffer.alloc(0),
            fragments: [],
            fragmentOpcode: OP_TEXT,
        }
        connections.add(conn)
        // The token's end is the socket's.
        conn.expiry = setTimeout(
            () => closeWith(conn, CLOSE_TOKEN_EXPIRED, 'token expired'),
            Math.max(0, grant.exp * 1000 - Date.now())
        )
        if (!opts.quiet) {
            console.log(`[dontcode-mock] ws connect ${conn.id} → [${grant.channels.join(', ')}]`)
        }

        socket.on('data', (chunk: Buffer) => onData(conn, chunk))
        socket.on('close', () => forget(conn))
        socket.on('error', () => drop(conn))

        sendJson(conn, {
            type: 'ready',
            channels: grant.channels,
            publish: grant.publish,
            from: conn.from,
            expiresAt: grant.exp * 1000,
        })
    }

    function onData(conn: Connection, chunk: Buffer): void {
        conn.pending = conn.pending.length ? Buffer.concat([conn.pending, chunk]) : chunk
        for (;;) {
            const frame = readFrame(conn.pending)
            if (!frame) break
            conn.pending = frame.rest
            handleFrame(conn, frame.fin, frame.opcode, frame.payload)
        }
    }

    function handleFrame(conn: Connection, fin: boolean, opcode: number, payload: Buffer): void {
        switch (opcode) {
            case OP_PING:
                writeFrame(conn, encodeControl(OP_PONG, payload))
                return
            case OP_PONG:
                return
            case OP_CLOSE:
                // The browser's answer to our close, or its own close: echo it once.
                if (!conn.closing) writeFrame(conn, encodeControl(OP_CLOSE, Buffer.alloc(0)))
                drop(conn)
                return
            case OP_TEXT:
            case OP_BINARY:
                conn.fragments = [payload]
                conn.fragmentOpcode = opcode
                break
            case OP_CONTINUATION:
                conn.fragments.push(payload)
                break
            default:
                return
        }
        if (!fin) return
        const message = Buffer.concat(conn.fragments)
        conn.fragments = []
        onMessage(conn, message.toString('utf8'))
    }

    /** The only client→server verb is `publish`, to a channel the token grants it on. */
    function onMessage(conn: Connection, raw: string): void {
        if (conn.closing) return
        if (conn.exp * 1000 <= Date.now()) {
            closeWith(conn, CLOSE_TOKEN_EXPIRED, 'token expired')
            return
        }
        let frame: unknown
        try {
            frame = JSON.parse(raw)
        } catch {
            sendJson(conn, { type: 'error', error: 'invalid_frame' })
            return
        }
        if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
            sendJson(conn, { type: 'error', error: 'invalid_frame' })
            return
        }
        const { type, channel, payload } = frame as Record<string, unknown>
        if (type !== 'publish' || !isChannel(channel)) {
            sendJson(conn, { type: 'error', error: 'invalid_frame' })
            return
        }
        if (!conn.publish.has(channel)) {
            sendJson(conn, { type: 'error', error: 'publish_not_granted', channel })
            return
        }
        publish(channel, payload, conn.from)
    }

    function close(): void {
        for (const conn of connections) {
            if (conn.expiry) clearTimeout(conn.expiry)
            conn.socket.destroy()
        }
        connections.clear()
    }

    return {
        mintToken,
        publish: (channel, payload) => publish(channel, payload),
        presence,
        handleUpgrade,
        close,
    }
}

// ── RFC 6455 framing ────────────────────────────────────────────────────────

interface ParsedFrame {
    fin: boolean
    opcode: number
    payload: Buffer
    /** Bytes after this frame — carried into the next parse. */
    rest: Buffer
}

/**
 * Parse one frame from the front of `buffer`, or null if it isn't complete yet.
 * Browser→server frames are always masked; we unmask in place.
 */
function readFrame(buffer: Buffer): ParsedFrame | null {
    if (buffer.length < 2) return null
    const b0 = buffer[0]
    const b1 = buffer[1]
    const fin = (b0 & 0x80) !== 0
    const opcode = b0 & 0x0f
    const masked = (b1 & 0x80) !== 0
    let len = b1 & 0x7f
    let offset = 2

    if (len === 126) {
        if (buffer.length < offset + 2) return null
        len = buffer.readUInt16BE(offset)
        offset += 2
    } else if (len === 127) {
        if (buffer.length < offset + 8) return null
        len = Number(buffer.readBigUInt64BE(offset))
        offset += 8
    }

    let mask: Buffer | null = null
    if (masked) {
        if (buffer.length < offset + 4) return null
        mask = buffer.subarray(offset, offset + 4)
        offset += 4
    }

    if (buffer.length < offset + len) return null
    let payload = buffer.subarray(offset, offset + len)
    if (mask) {
        const out = Buffer.allocUnsafe(len)
        for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3]
        payload = out
    }
    return { fin, opcode, payload, rest: buffer.subarray(offset + len) }
}

/** Encode a server→client text frame (unmasked, as the spec requires). */
function encodeText(data: string): Buffer {
    const payload = Buffer.from(data, 'utf8')
    const len = payload.length
    let header: Buffer
    if (len < 126) {
        header = Buffer.from([0x80 | OP_TEXT, len])
    } else if (len < 0x10000) {
        header = Buffer.allocUnsafe(4)
        header[0] = 0x80 | OP_TEXT
        header[1] = 126
        header.writeUInt16BE(len, 2)
    } else {
        header = Buffer.allocUnsafe(10)
        header[0] = 0x80 | OP_TEXT
        header[1] = 127
        header.writeBigUInt64BE(BigInt(len), 2)
    }
    return Buffer.concat([header, payload])
}

/** Encode a control frame (close/ping/pong) — payload is always tiny (<126). */
function encodeControl(opcode: number, payload: Buffer): Buffer {
    return Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload])
}
