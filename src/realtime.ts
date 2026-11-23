import { Transport } from './http'
import type { ConnectionToken, MintConnectionTokenInput, RealtimePresenceMember } from './types'

const REALTIME_PATH = '/api/v1/realtime'

/** A token's life when the caller names none: 10 minutes, renewed by the browser a minute before. */
const DEFAULT_TOKEN_TTL = 600

/**
 * Realtime control plane: a typed proxy over `/api/v1/realtime`. This is the
 * server side: mint connection tokens for browsers, publish messages, and read
 * presence. The WebSocket itself terminates at the realtime service: hand the
 * `{ token, url }` from `mintToken` to a browser and connect to
 * `${url}?token=${token}` (`connectRealtime` from `dontcode/browser` does it).
 * Channels are namespaced to your project by the gateway.
 *
 * Your server decides who the person is and what they may hear and send: the
 * identity comes from their session, never from the request.
 *
 * ```ts
 * // In your token route, after reading the session:
 * const conn = await client.realtime.mintToken({
 *     channels: [`room:${id}`, `user:${session.userId}`],
 *     publish: [`room:${id}`], // they send only in the room; none when left out
 *     identity: session.userId,
 * }) // 10 minutes; connectRealtime renews a minute before
 * // → return conn to the browser
 *
 * // From anywhere on your backend (its messages carry no `from`):
 * await client.realtime.publish(`room:${id}`, { text: 'hello' })
 * ```
 */
export class RealtimeApi {
    constructor(private readonly transport: Transport) {}

    /**
     * Mint a short-lived, channel-scoped connection token for a browser. A
     * malformed request is a 400 DontCodeError whose `body.error` says why:
     * `channels_required`, `invalid_channel`, `too_many_channels` (with
     * `limit`), `invalid_publish`, `publish_not_in_channels` or
     * `invalid_identity`.
     */
    mintToken(input: MintConnectionTokenInput): Promise<ConnectionToken> {
        return this.transport.json<ConnectionToken>(`${REALTIME_PATH}/token`, {
            channels: input.channels,
            // Always named: the service reads a missing `publish` as every channel.
            publish: input.publish ?? [],
            identity: input.identity,
            ttl: input.ttl ?? DEFAULT_TOKEN_TTL,
        })
    }

    /**
     * Publish a message to a channel. Returns how many subscribers it reached.
     * It reaches them with no `from`, so a page tells your server's messages
     * apart from a visitor's.
     */
    async publish(channel: string, payload: unknown): Promise<number> {
        const r = await this.transport.json<{ delivered: number }>(`${REALTIME_PATH}/publish`, {
            channel,
            payload,
        })
        return r.delivered
    }

    /** Who is currently connected to a channel. */
    async presence(channel: string): Promise<RealtimePresenceMember[]> {
        const r = await this.transport.get<{ presence: RealtimePresenceMember[] }>(
            `${REALTIME_PATH}/channels/${encodeURIComponent(channel)}/presence`
        )
        return r.presence ?? []
    }
}

export function createRealtime(transport: Transport): RealtimeApi {
    return new RealtimeApi(transport)
}
