import { RealtimeError, connectRealtime } from '../dist/browser/index.js'
import { DontCodeError, dontcode } from '../dist/index.js'
import { startMockServer } from '../dist/mock/index.js'
import assert from 'node:assert/strict'
import { after, afterEach, before, describe, it } from 'node:test'

/**
 * dontcode/browser's realtime, the twin of @dontcode/realtime's client:
 *
 *   1. It asks for its channels and nothing else: who the person is and how
 *      long the token lives are the server's to decide.
 *   2. It is open once the service says the socket is ready; every message
 *      carries `from` as the service stamped it, none for the server, and a
 *      `from` of another shape is dropped.
 *   3. It renews a minute before the token ends (a fifth of a short token's
 *      life), by the route's or the token's clock, and the new socket is
 *      ready before the old one closes; a close at expiry (4001) renews at
 *      once and is no error.
 *   4. A refusal from the token source (403) stops it for good; other
 *      failures retry with backoff.
 *   5. A publish its token does not grant, and a frame the service refuses,
 *      reach `onError`, never thrown and never sent.
 *
 * Against the mock gateway's real WebSocket where it can be (here `getToken`
 * calls the SDK directly, as a route would), and a scripted socket where the
 * service's timing has to be steered.
 */

let mock
let server

before(async () => {
    mock = await startMockServer({ dataDir: null, quiet: true, port: 0 })
    server = dontcode({ baseUrl: mock.url, apiKey: 'dc_test' })
})

after(async () => {
    await mock.close()
})

const RealWebSocket = globalThis.WebSocket
const realFetch = globalThis.fetch

/** Every connection a test made, closed after it whatever it asserted: no timer outlives a test. */
let made = []
const open = async (options) => {
    const conn = await connectRealtime(options)
    made.push(conn)
    return conn
}

afterEach(() => {
    for (const conn of made) conn.close()
    made = []
    globalThis.WebSocket = RealWebSocket
    globalThis.fetch = realFetch
})

const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms))

/** Wait until `check` holds, or fail after `ms`. */
async function until(check, ms = 3000) {
    const end = Date.now() + ms
    while (!check()) {
        if (Date.now() > end) throw new Error('timed out')
        await settle(10)
    }
}

/**
 * The service's side of one socket, played by the test: it opens on the next
 * tick and says ready right after (unless `ScriptedSocket.autoReady` is null),
 * records what the client sends and whether the client closed it.
 */
class ScriptedSocket {
    static all = []
    static autoReady = {}
    constructor(url) {
        this.url = url
        this.sent = []
        this.closedByClient = false
        this.ended = false
        this.onopen = null
        this.onmessage = null
        this.onerror = null
        this.onclose = null
        ScriptedSocket.all.push(this)
        const auto = ScriptedSocket.autoReady
        setTimeout(() => {
            this.onopen?.()
            if (auto) this.ready(auto)
        }, 0)
    }
    send(data) {
        this.sent.push(JSON.parse(data))
    }
    close() {
        if (this.ended) return
        this.closedByClient = true
        this.end(1005)
    }
    end(code) {
        if (this.ended) return
        this.ended = true
        setTimeout(() => this.onclose?.({ code }), 0)
    }
    frame(frame) {
        if (!this.ended) this.onmessage?.({ data: JSON.stringify(frame) })
    }
    /** The service says the socket is subscribed. */
    ready(over = {}) {
        this.frame({
            type: 'ready',
            channels: ['room:1', 'feed:1'],
            publish: ['room:1'],
            from: 'user-1',
            ...over,
        })
    }
}

function useScriptedSockets(autoReady = {}) {
    ScriptedSocket.all = []
    ScriptedSocket.autoReady = autoReady
    globalThis.WebSocket = ScriptedSocket
}

/** An unsigned token whose claims say it was issued at `iatMs` (the service's clock). */
const tokenIssuedAt = (iatMs) => {
    const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
    return `${part({ alg: 'HS256' })}.${part({ iat: Math.floor(iatMs / 1000) })}.sig`
}

describe('connectRealtime against the mock gateway', () => {
    it('receives what the server publishes on its channels, per channel, with no from', async () => {
        const conn = await open({
            channels: ['room:1', 'room:2'],
            getToken: (request) => server.realtime.mintToken(request),
        })
        try {
            const one = []
            const two = []
            conn.subscribe('room:1', (m) => one.push(m))
            const stop = conn.subscribe('room:2', (m) => two.push(m))

            await server.realtime.publish('room:1', { text: 'hi' })
            stop()
            await server.realtime.publish('room:2', { text: 'unheard' })
            await settle()

            assert.deepEqual(one, [{ channel: 'room:1', payload: { text: 'hi' } }])
            assert.deepEqual(two, [])
        } finally {
            conn.close()
        }
    })

    it('publishes to everyone on the channel, itself included, stamped with who sent it', async () => {
        const a = await open({
            channels: ['chat:9'],
            getToken: (request) =>
                server.realtime.mintToken({ ...request, publish: ['chat:9'], identity: 'user-a' }),
        })
        const b = await open({
            channels: ['chat:9'],
            getToken: (request) => server.realtime.mintToken({ ...request, publish: ['chat:9'] }),
        })
        try {
            const heardByB = []
            const heardByA = []
            b.subscribe('chat:9', (m) => heardByB.push(m))
            a.subscribe('chat:9', (m) => heardByA.push(m))

            a.publish('chat:9', { text: 'from a' })
            await settle(50)
            b.publish('chat:9', { text: 'from b' })
            await settle()

            assert.equal(a.from, 'user-a')
            assert.match(b.from, /^anon:/)
            const fromA = { channel: 'chat:9', payload: { text: 'from a' }, from: 'user-a' }
            const fromB = { channel: 'chat:9', payload: { text: 'from b' }, from: b.from }
            assert.deepEqual(heardByB, [fromA, fromB])
            assert.deepEqual(heardByA, [fromA, fromB])
        } finally {
            a.close()
            b.close()
        }
    })

    it('refuses a publish its token does not grant, hears the service refuse frames, and keeps working', async () => {
        const errors = []
        const listen = await open({
            channels: ['feed:1', 'chat:1'],
            getToken: (request) => server.realtime.mintToken(request),
        })
        const conn = await open({
            channels: ['feed:1', 'chat:1'],
            getToken: (request) => server.realtime.mintToken({ ...request, publish: ['chat:1'] }),
            onError: (error) => errors.push(error),
        })
        try {
            const feed = []
            const chat = []
            listen.subscribe('feed:1', (m) => feed.push(m.payload))
            listen.subscribe('chat:1', (m) => chat.push(m.payload))

            conn.publish('feed:1', { text: 'held here' })
            conn.publish('elsewhere:1', { text: 'not opened for it' })
            conn.ws.send(JSON.stringify({ type: 'publish', channel: 'feed:1', payload: 'past it' }))
            conn.ws.send('not json')
            conn.publish('chat:1', { text: 'still here' })
            await settle()

            assert.ok(errors.every((error) => error instanceof RealtimeError))
            assert.deepEqual(
                errors.map((e) => [e.code, e.channel]),
                [
                    ['publish_not_granted', 'feed:1'],
                    ['publish_not_granted', 'elsewhere:1'],
                    ['publish_not_granted', 'feed:1'],
                    ['invalid_frame', undefined],
                ]
            )
            assert.match(errors[1].message, /was not opened for it/)
            assert.deepEqual(feed, [], 'nothing refused reached anyone')
            assert.deepEqual(chat, [{ text: 'still here' }])
        } finally {
            listen.close()
            conn.close()
        }
    })

    it('asks for a fresh token and reconnects when the socket drops', async () => {
        let minted = 0
        const conn = await open({
            channels: ['room:r'],
            getToken: async (request) => {
                minted++
                return server.realtime.mintToken(request)
            },
        })
        try {
            const heard = []
            conn.subscribe('room:r', (m) => heard.push(m.payload))

            conn.ws.close()
            await settle(900)
            await server.realtime.publish('room:r', { back: true })
            await settle()

            assert.equal(minted, 2)
            assert.deepEqual(heard, [{ back: true }])
        } finally {
            conn.close()
        }
    })

    it('renews a short token before it ends, with someone always on the channel', async () => {
        const closeCodes = []
        globalThis.WebSocket = class extends RealWebSocket {
            constructor(url) {
                super(url)
                this.addEventListener('close', (event) => closeCodes.push(event.code))
            }
        }
        let minted = 0
        const conn = await open({
            channels: ['live:1'],
            getToken: async (request) => {
                minted++
                return server.realtime.mintToken({ ...request, ttl: 3 })
            },
            onError: (error) => assert.fail(error.message),
        })
        try {
            const heard = new Set()
            conn.subscribe('live:1', (m) => heard.add(m.payload.n))

            const present = []
            let n = 0
            const stopAt = Date.now() + 4000
            while (Date.now() < stopAt) {
                await server.realtime.publish('live:1', { n: n++ })
                present.push((await server.realtime.presence('live:1')).length)
                await settle(40)
            }
            await settle()

            assert.ok(minted >= 3, `renewed ${minted - 1} times in 4 s of 3 s tokens`)
            assert.ok(!closeCodes.includes(4001), 'no socket outlived its token')
            assert.ok(Math.min(...present) >= 1, 'someone was always on the channel')
            for (let i = 0; i < n; i++) assert.ok(heard.has(i), `message ${i} was heard`)
        } finally {
            conn.close()
        }
    })
})

describe('connectRealtime against a scripted service', () => {
    it('asks its route for its channels and nothing else', async () => {
        useScriptedSockets()
        const asked = []
        globalThis.fetch = async (url, init) => {
            asked.push({ url, body: JSON.parse(init.body) })
            return new Response(JSON.stringify({ token: 't', url: 'ws://scripted' }))
        }
        const conn = await open({ channels: ['room:1'], identity: 'spoofed' })
        conn.close()
        // The page never says who it is: the route takes that from the session.
        assert.deepEqual(asked, [{ url: '/api/realtime', body: { channels: ['room:1'] } }])
    })

    it('opens once the socket is ready, and knows who it sends as', async () => {
        useScriptedSockets(null)
        let opened = false
        const pending = open({
            channels: ['room:1'],
            getToken: async () => ({ token: 't', url: 'ws://scripted' }),
        }).then((conn) => {
            opened = true
            return conn
        })
        await until(() => ScriptedSocket.all.length === 1, 500)
        await settle(30)
        assert.equal(opened, false, 'not open before the service says ready')
        ScriptedSocket.all[0].ready({ from: 'user-7' })
        const conn = await pending
        assert.equal(conn.from, 'user-7')
        conn.close()
    })

    it('a refusal on the first ask rejects, and nothing retries', async () => {
        useScriptedSockets()
        let asked = 0
        globalThis.fetch = async () => {
            asked++
            return new Response(JSON.stringify({ error: 'Sign in first' }), { status: 401 })
        }
        await assert.rejects(
            () => open({ channels: ['room:1'] }),
            (error) =>
                error instanceof RealtimeError &&
                error.code === 'token_refused' &&
                error.status === 401 &&
                /Sign in first/.test(error.message)
        )
        await settle(700)
        assert.equal(asked, 1)
    })

    it('hands on from, none for the server, and drops a from of any other shape', async () => {
        useScriptedSockets()
        const conn = await open({
            channels: ['room:1'],
            getToken: async () => ({ token: 't', url: 'ws://scripted' }),
        })
        const heard = []
        conn.subscribe('room:1', (m) => heard.push(m))
        const socket = ScriptedSocket.all[0]
        socket.frame({ type: 'message', channel: 'room:1', payload: 1, from: 'user-2' })
        socket.frame({ type: 'message', channel: 'room:1', payload: 2 })
        socket.frame({ type: 'message', channel: 'room:1', payload: 3, from: 42 })
        socket.frame({ type: 'message', channel: 'room:1', payload: 4, from: '' })
        socket.frame({ type: 'message', channel: 'room:1', payload: 5, from: null })
        assert.deepEqual(heard, [
            { channel: 'room:1', payload: 1, from: 'user-2' },
            { channel: 'room:1', payload: 2 },
        ])
        conn.close()
    })

    it('renews ahead of expiresAt, and the new socket is ready before the old one closes', async () => {
        useScriptedSockets(null)
        let minted = 0
        const opening = open({
            channels: ['room:1'],
            getToken: async () => ({ token: `t${++minted}`, url: 'ws://scripted' }),
        })
        await until(() => ScriptedSocket.all.length === 1, 500)
        const first = ScriptedSocket.all[0]
        first.ready({ expiresAt: Date.now() + 3000 })
        const conn = await opening

        // 3 s left, less a second for the clock's grain: renewed at four fifths of 2 s.
        await until(() => ScriptedSocket.all.length === 2, 2000)
        const second = ScriptedSocket.all[1]
        assert.equal(second.url, 'ws://scripted?token=t2')
        await settle(50)
        assert.equal(first.closedByClient, false, 'the old socket waits for the new one')
        second.ready({ expiresAt: Date.now() + 600_000 })
        await until(() => first.closedByClient, 200)
        assert.equal(conn.ws, second)
        conn.close()
    })

    it("renews by the route's clock, not the device's", async () => {
        useScriptedSockets(null)
        const routeNow = Date.now() + 3_600_000 // the device is an hour behind
        globalThis.fetch = async () =>
            new Response(JSON.stringify({ token: 't', url: 'ws://scripted' }), {
                headers: { date: new Date(routeNow).toUTCString() },
            })
        const opening = open({ channels: ['room:1'] })
        await until(() => ScriptedSocket.all.length === 1, 500)
        ScriptedSocket.all[0].ready({ expiresAt: Math.floor(routeNow / 1000) * 1000 + 3000 })
        const conn = await opening
        await until(() => ScriptedSocket.all.length === 2, 2500)
        conn.close()
    })

    it("renews by the token's own clock when getToken hands it over", async () => {
        useScriptedSockets(null)
        const serviceNow = Date.now() - 3_600_000 // the device is an hour ahead
        const opening = open({
            channels: ['room:1'],
            getToken: async () => ({ token: tokenIssuedAt(serviceNow), url: 'ws://scripted' }),
        })
        await until(() => ScriptedSocket.all.length === 1, 500)
        ScriptedSocket.all[0].ready({ expiresAt: Math.floor(serviceNow / 1000) * 1000 + 3000 })
        const conn = await opening
        await settle(700)
        assert.equal(ScriptedSocket.all.length, 1, 'not renewed in a loop')
        await until(() => ScriptedSocket.all.length === 2, 2000)
        conn.close()
    })

    it('a socket the service closed at expiry (4001) renews at once, and is no error', async () => {
        useScriptedSockets()
        const errors = []
        let minted = 0
        const conn = await open({
            channels: ['room:x'],
            getToken: async () => ({ token: `t${++minted}`, url: 'ws://scripted' }),
            onError: (error) => errors.push(error),
        })
        ScriptedSocket.all[0].end(4001)
        await until(() => ScriptedSocket.all.length === 2, 200)
        assert.equal(minted, 2)
        assert.equal(ScriptedSocket.all[1].url, 'ws://scripted?token=t2')
        assert.deepEqual(errors, [])
        conn.close()
    })

    it('stops for good when its route answers 403, and says why once', async () => {
        useScriptedSockets()
        const asked = []
        globalThis.fetch = async (url) => {
            asked.push(url)
            if (asked.length === 1) {
                return new Response(JSON.stringify({ token: 't', url: 'ws://scripted' }))
            }
            return new Response(JSON.stringify({ error: 'Not permitted' }), { status: 403 })
        }
        const errors = []
        const conn = await open({
            channels: ['room:z'],
            onError: (error) => errors.push(error),
        })
        ScriptedSocket.all[0].end(1006)
        await until(() => errors.length === 1, 2000)
        await settle(1200)

        assert.equal(asked.length, 2, 'asked once more, then stopped')
        assert.equal(errors.length, 1)
        assert.equal(errors[0].code, 'token_refused')
        assert.equal(errors[0].status, 403)
        assert.match(errors[0].message, /Not permitted/)
        conn.close()
    })

    it('a 403 at renewal stops it too, and closes the socket it had', async () => {
        useScriptedSockets(null)
        let asked = 0
        const errors = []
        const opening = open({
            channels: ['room:1'],
            getToken: async () => {
                if (++asked > 1) throw new DontCodeError(403, { error: 'Not permitted' })
                return { token: 't', url: 'ws://scripted' }
            },
            onError: (error) => errors.push(error),
        })
        await until(() => ScriptedSocket.all.length === 1, 500)
        ScriptedSocket.all[0].ready({ expiresAt: Date.now() + 2500 })
        await opening
        await until(() => errors.length === 1, 2500)
        assert.equal(errors[0].code, 'token_refused')
        assert.equal(ScriptedSocket.all[0].closedByClient, true)
        await settle(700)
        assert.equal(asked, 2)
    })

    it('retries a 503 from getToken with backoff, then stops at a 403', async () => {
        useScriptedSockets()
        const answers = [
            { token: 't', url: 'ws://scripted' },
            new DontCodeError(503, { error: 'Unavailable' }),
            new DontCodeError(403, { error: 'Not permitted' }),
        ]
        let asked = 0
        const errors = []
        const conn = await open({
            channels: ['room:w'],
            getToken: async () => {
                const answer = answers[asked++]
                if (answer instanceof Error) throw answer
                return answer
            },
            onError: (error) => errors.push(error),
        })
        ScriptedSocket.all[0].end(1006)
        await until(() => errors.length === 1, 4000)

        assert.equal(asked, 3, 'the 503 was asked again, the 403 was not')
        assert.equal(errors[0].code, 'token_refused')
        assert.equal(errors[0].status, 403)
        conn.close()
    })

    it('without onError, a refusal is one console error and never a throw', async () => {
        useScriptedSockets()
        const logged = []
        const realError = console.error
        console.error = (...args) => logged.push(args.join(' '))
        try {
            const conn = await open({
                channels: ['room:1'],
                getToken: async () => ({ token: 't', url: 'ws://scripted' }),
            })
            conn.publish('feed:1', 'nope')
            ScriptedSocket.all[0].frame({ type: 'error', error: 'invalid_frame' })
            assert.equal(logged.length, 2)
            assert.match(logged[0], /publish to "feed:1" was refused/)
            assert.match(logged[1], /could not read a frame/)
            assert.deepEqual(ScriptedSocket.all[0].sent, [])
            conn.close()
        } finally {
            console.error = realError
        }
    })
})
