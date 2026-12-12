/**
 * One call to a tool of DontCode's AI apps server (www.dontcode.co/ai), the one Claude, ChatGPT
 * and coding tools call: a JSON-RPC `tools/call` over its stateless Streamable HTTP, answered in
 * JSON. `dontcode bring` calls upload_code, start_app and create_app there, as a coding agent
 * does, with its own sign-in (sign-in.ts).
 */
import type { Fetch } from './sign-in'

/** The tool's answer: its status (ok, queued, waiting, refused, failed), words and fields. */
export interface ToolAnswer {
    status: string
    text: string
    data: Record<string, unknown>
}

/** The sign-in has ended or was taken back: renew it, or sign in again. */
export class SignInEnded extends Error {
    constructor() {
        super('The sign-in to DontCode has ended.')
        this.name = 'SignInEnded'
    }
}

/** Times a busy server is asked again before the command stops. */
const RETRIES = 2
const PROTOCOL_VERSION = '2025-06-18'

let nextId = 0

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

/** A JSON-RPC answer from a body, JSON or one event of an event stream. */
function rpcOf(body: string, type: string): Record<string, unknown> | null {
    const parse = (s: string) => {
        try {
            const v: unknown = JSON.parse(s)
            return v && typeof v === 'object' ? (v as Record<string, unknown>) : null
        } catch {
            return null
        }
    }
    if (!/event-stream/i.test(type)) return parse(body)
    for (const line of body.split('\n')) {
        if (!line.startsWith('data:')) continue
        const event = parse(line.slice(5).trim())
        if (event && ('result' in event || 'error' in event)) return event
    }
    return null
}

export async function callTool(
    input: { site: string; token: string; name: string; args: Record<string, unknown> },
    fetchFn: Fetch,
    waitMs = 2000
): Promise<ToolAnswer> {
    const url = `${new URL(input.site).origin}/ai`
    for (let attempt = 0; ; attempt++) {
        const res = await fetchFn(url, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${input.token}`,
                'Content-Type': 'application/json',
                Accept: 'application/json, text/event-stream',
                'MCP-Protocol-Version': PROTOCOL_VERSION,
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: ++nextId,
                method: 'tools/call',
                params: { name: input.name, arguments: input.args },
            }),
        })
        if (res.status === 401) throw new SignInEnded()
        // A moment when DontCode could not check the sign-in, or was busy: ask again
        if ((res.status === 503 || res.status === 429) && attempt < RETRIES) {
            const after = Number(res.headers.get('retry-after'))
            await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 30) * 1000 : waitMs)
            continue
        }
        const rpc = rpcOf(await res.text(), res.headers.get('content-type') ?? '')
        if (!res.ok || !rpc) {
            throw new Error(`DontCode could not take that just now (${res.status}). Try again.`)
        }
        if (rpc.error) {
            const message = (rpc.error as { message?: unknown }).message
            throw new Error(typeof message === 'string' ? message : 'DontCode refused the call.')
        }
        const result = (rpc.result ?? {}) as {
            content?: { type?: string; text?: string }[]
            structuredContent?: Record<string, unknown>
            isError?: boolean
        }
        const data = result.structuredContent ?? {}
        const words = (result.content ?? [])
            .filter((c) => c.type === 'text' && typeof c.text === 'string')
            .map((c) => c.text)
            .join('\n')
        const status =
            typeof data.status === 'string' ? data.status : result.isError ? 'failed' : 'ok'
        return { status, text: words, data }
    }
}
