import { Transport } from './http'
import type { ConnectionToken, MintConnectionTokenInput, RealtimePresenceMember } from './types'

const REALTIME_PATH = '/api/v1/realtime'

/** A token's life when the caller names none: 10 minutes, renewed by the browser a minute before. */
const DEFAULT_TOKEN_TTL = 600

/**
 * Server side of realtime; `connectRealtime` from `dontcode/browser` uses the token. Take identity
 * from the session, never the request.
 *
 * ```ts
 * const conn = await client.realtime.mintToken({
 *     channels: [`room:${id}`, `user:${session.userId}`],
 *     publish: [`room:${id}`],
 *     identity: session.userId,
 * })
 * await client.realtime.publish(`room:${id}`, { text: 'hello' })
 * ```
 */
export class RealtimeApi {
    constructor(private readonly transport: Transport) {}

    /**
     * Mint a short-lived, channel-scoped browser token; a malformed request is a 400 whose
     * `body.error` says why.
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
     * Publish to a channel and return how many it reached; delivered with no `from`, marking it as
     * your server's.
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
