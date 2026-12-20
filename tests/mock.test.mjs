import { dontcode, isDontCodeError } from '../dist/index.js'
import { startMockServer } from '../dist/mock/index.js'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { after, before, describe, it } from 'node:test'

/**
 * The mock gateway is only useful if the real SDK can drive it unchanged. These
 * tests run the actual `dontcode()` client against an ephemeral mock and assert
 * the full surface — db (incl. the 409 conflict signal), auth (token round-trip
 * through `getSession`), and storage (upload → public URL → download).
 */

let mock
let client

before(async () => {
    mock = await startMockServer({ dataDir: null, quiet: true, port: 0 })
    client = dontcode({ baseUrl: mock.url, apiKey: 'dc_test' })
    await client.db.migrate({
        sql: `CREATE TABLE IF NOT EXISTS maps (
            id serial primary key,
            name text unique,
            owner text
        );`,
    })
})

after(async () => {
    await mock.close()
})

describe('mock gateway — database', () => {
    it('inserts and reads back a row', async () => {
        const { id } = await client.db.maps.insert({ name: 'demo', owner: 'u1' })
        assert.ok(id != null)
        const row = await client.db.maps.findFirst({ where: { id } })
        assert.equal(row.name, 'demo')
    })

    it('signals a unique conflict as a 409 DontCodeError', async () => {
        await assert.rejects(
            () => client.db.maps.insert({ name: 'demo', owner: 'u2' }),
            (err) => isDontCodeError(err) && err.status === 409
        )
    })

    it('honors where operators, count, update, and delete', async () => {
        await client.db.maps.insert({ name: 'Another', owner: 'u1' })
        const found = await client.db.maps.find({
            where: { name: { contains: 'other', mode: 'insensitive' } },
        })
        assert.equal(found.length, 1)
        assert.equal(await client.db.maps.count({ where: { owner: 'u1' } }), 2)
        assert.equal(
            (await client.db.maps.update({ where: { name: 'demo' }, data: { owner: 'u9' } })).count,
            1
        )
        assert.equal((await client.db.maps.delete({ where: { name: 'Another' } })).count, 1)
    })
})

describe('mock gateway — auth', () => {
    it('round-trips signup → login → getSession → me', async () => {
        assert.equal((await client.auth.signup({ email: 'a@b.com', password: 'pw' })).success, true)
        const login = await client.auth.login({ email: 'a@b.com', password: 'pw' })
        assert.ok(login.tokens?.AccessToken)

        const session = await client.auth.getSession({ accessToken: login.tokens.AccessToken })
        assert.equal(session.status, 'active')
        assert.equal(session.user.email, 'a@b.com')

        const me = await client.auth.me({ accessToken: login.tokens.AccessToken })
        assert.equal(me.user.email, 'a@b.com')
    })

    it("refuses a duplicate with the live service's status and code", async () => {
        await client.auth.signup({ email: 'twice@b.com', password: 'pw' })
        await assert.rejects(
            () => client.auth.signup({ email: 'twice@b.com', password: 'pw' }),
            (err) =>
                isDontCodeError(err) && err.status === 400 && err.code === 'EmailExistsException'
        )
    })

    it('refuses a throwaway inbox, with no suggestion', async () => {
        await assert.rejects(
            () => client.auth.signup({ email: 'bot@mailinator.com', password: 'pw' }),
            (err) =>
                isDontCodeError(err) &&
                err.status === 400 &&
                err.code === 'UndeliverableEmailException' &&
                err.didYouMean === undefined
        )
    })

    it('refuses an address that cannot receive mail, and suggests the fix', async () => {
        await assert.rejects(
            () => client.auth.signup({ email: 'jane@naver.con', password: 'pw' }),
            (err) =>
                isDontCodeError(err) &&
                err.code === 'UndeliverableEmailException' &&
                err.didYouMean === 'jane@naver.com'
        )
        // acceptAsTyped never rescues an undeliverable address.
        await assert.rejects(
            () =>
                client.auth.signup({
                    email: 'jane@naver.con',
                    password: 'pw',
                    acceptAsTyped: true,
                }),
            (err) => isDontCodeError(err) && err.code === 'UndeliverableEmailException'
        )
    })

    it('pauses a likely typo, and keeps it when the person confirms', async () => {
        await assert.rejects(
            () => client.auth.signup({ email: 'jane@gmai.com', password: 'pw' }),
            (err) =>
                isDontCodeError(err) &&
                err.status === 422 &&
                err.code === 'EmailTypoSuspected' &&
                err.didYouMean === 'jane@gmail.com'
        )
        const kept = await client.auth.signup({
            email: 'jane@gmai.com',
            password: 'pw',
            acceptAsTyped: true,
        })
        assert.equal(kept.success, true)
    })

    it('deletes an account after the emailed code, and only with the code', async () => {
        await client.auth.signup({ email: 'gone@b.com', password: 'pw' })
        const { tokens } = await client.auth.login({ email: 'gone@b.com', password: 'pw' })
        const accessToken = tokens.AccessToken

        const asked = await client.auth.requestAccountDeletion({ accessToken })
        assert.equal(asked.success, true)
        assert.equal(asked.email, 'gone@b.com')

        await assert.rejects(
            () => client.auth.deleteAccount({ accessToken, code: '000000' }),
            (err) => isDontCodeError(err) && err.status === 400
        )
        assert.equal(
            (await client.auth.deleteAccount({ accessToken, code: '123456' })).success,
            true
        )
        await assert.rejects(
            () => client.auth.login({ email: 'gone@b.com', password: 'pw' }),
            (err) => isDontCodeError(err) && err.status === 401
        )
    })

    it('signing out ends that sign-in, and only that one', async () => {
        await client.auth.signup({ email: 'two@b.com', password: 'pw' })
        const phone = (await client.auth.login({ email: 'two@b.com', password: 'pw' })).tokens
        const laptop = (await client.auth.login({ email: 'two@b.com', password: 'pw' })).tokens

        const out = await client.auth.logout({ accessToken: phone.AccessToken })
        assert.deepEqual(out, { success: true, ended: true })
        assert.equal((await client.auth.me({ accessToken: phone.AccessToken })).user, null)
        assert.equal(
            (await client.auth.me({ accessToken: laptop.AccessToken })).user?.email,
            'two@b.com'
        )
    })

    it('ends nothing for a token from before sign-ins had ids', async () => {
        await client.auth.signup({ email: 'old@b.com', password: 'pw' })
        const { tokens } = await client.auth.login({ email: 'old@b.com', password: 'pw' })
        const [header, payload] = tokens.AccessToken.split('.')
        const { sid: _sid, ...claims } = JSON.parse(Buffer.from(payload, 'base64url').toString())
        const old = `${header}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`

        assert.deepEqual(await client.auth.logout({ accessToken: old }), {
            success: true,
            ended: false,
        })
        assert.equal((await client.auth.me({ accessToken: old })).user?.email, 'old@b.com')
    })

    it('refuses account deletion without a session', async () => {
        await assert.rejects(
            () => client.auth.requestAccountDeletion({ accessToken: 'not.a.token' }),
            (err) => isDontCodeError(err) && err.status === 401
        )
    })

    it('verifies an email only for the account it names', async () => {
        assert.deepEqual(await client.auth.verifyEmail({ email: 'a@b.co', code: '123456' }), {
            success: true,
        })
        for (const email of [undefined, '  ']) {
            await assert.rejects(
                () => client.auth.verifyEmail({ email, code: '123456' }),
                (err) => isDontCodeError(err) && err.status === 400
            )
        }
    })

    it('rejects a wrong password with 401', async () => {
        await assert.rejects(
            () => client.auth.login({ email: 'a@b.com', password: 'nope' }),
            (err) => isDontCodeError(err) && err.status === 401
        )
    })
})

describe('mock gateway — storage', () => {
    it('uploads to the public bucket and serves a working URL', async () => {
        await client.storage.public.upload('img/logo.txt', 'hello-mock', 'text/plain')
        const { url } = await client.storage.public.getUrl('img/logo.txt')
        const served = await fetch(url).then((r) => r.text())
        assert.equal(served, 'hello-mock')
    })

    it('refuses a move onto a file already there until told to replace it or keep both', async () => {
        const files = client.storage.private
        await files.upload('m/a.txt', 'a', 'text/plain')
        await files.upload('m/b.txt', 'b', 'text/plain')
        await assert.rejects(
            () => files.move('m/a.txt', 'm/b.txt'),
            (err) =>
                isDontCodeError(err) &&
                err.status === 409 &&
                err.code === 'NAME_TAKEN' &&
                err.body.path === 'm/b.txt'
        )
        const kept = await files.move('m/a.txt', 'm/b.txt', { onClash: 'keep_both' })
        assert.equal(kept.object.key, 'm/b-2.txt')
        assert.equal(Buffer.from((await files.download('m/b.txt')).body, 'base64').toString(), 'b')
        const replaced = await files.move('m/b-2.txt', 'm/b.txt', { onClash: 'replace' })
        assert.equal(replaced.object.key, 'm/b.txt')
        assert.equal(Buffer.from((await files.download('m/b.txt')).body, 'base64').toString(), 'a')
    })

    it('downloads a private object inline as base64', async () => {
        await client.storage.private.upload('p/secret.txt', 'sekret', 'text/plain')
        const dl = await client.storage.private.download('p/secret.txt')
        assert.equal(Buffer.from(dl.body, 'base64').toString(), 'sekret')
    })
})

describe('mock gateway — auth guard', () => {
    it('returns 401 when no API key is sent', async () => {
        const keyless = dontcode({ baseUrl: mock.url })
        await assert.rejects(
            () => keyless.db.maps.count(),
            (err) => isDontCodeError(err) && err.status === 401
        )
    })
})

describe('mock gateway — cache (kv)', () => {
    it('round-trips a value and misses on an unknown key', async () => {
        assert.equal(await client.cache.get('missing'), null)
        assert.equal(await client.cache.set('k1', { step: 2 }), true)
        assert.deepEqual(await client.cache.get('k1'), { step: 2 })
    })

    it('honors nx (set-if-absent) and del', async () => {
        assert.equal(await client.cache.set('nxkey', 'first', { nx: true }), true)
        assert.equal(await client.cache.set('nxkey', 'second', { nx: true }), false)
        assert.equal(await client.cache.get('nxkey'), 'first')
        assert.equal(await client.cache.del('nxkey'), true)
        assert.equal(await client.cache.del('nxkey'), false)
        assert.equal(await client.cache.get('nxkey'), null)
    })

    it('expires a key after its ttl', async () => {
        await client.cache.set('ttlkey', 'v', { ttl: 1 })
        assert.equal(await client.cache.get('ttlkey'), 'v')
        // ttl is whole seconds; nudge just past it.
        await new Promise((r) => setTimeout(r, 1100))
        assert.equal(await client.cache.get('ttlkey'), null)
    })

    it('supports hashes and sets', async () => {
        assert.equal(await client.cache.hset('h1', { a: 1, b: 'two' }), 2)
        assert.deepEqual(await client.cache.hgetAll('h1'), { a: 1, b: 'two' })
        assert.equal(await client.cache.hgetAll('nope'), null)

        assert.equal(await client.cache.sAdd('s1', 'x', 'y', 'x'), 2)
        assert.deepEqual((await client.cache.sMembers('s1')).sort(), ['x', 'y'])
        assert.deepEqual(await client.cache.sMembers('nope'), [])
        assert.equal(await client.cache.sRem('s1', 'x', 'z'), 1)
        assert.deepEqual(await client.cache.sMembers('s1'), ['y'])
    })
})

describe('mock gateway — realtime', () => {
    // Open a WebSocket with a minted token and collect parsed frames: the
    // `ready` frame apart, the rest (messages and errors) in order.
    const connect = async (token, url) => {
        const ws = new WebSocket(`${url}?token=${encodeURIComponent(token)}`)
        const messages = []
        const closes = []
        let ready = null
        ws.addEventListener('message', (ev) => {
            const frame = JSON.parse(ev.data)
            if (frame.type === 'ready') ready = frame
            else messages.push(frame)
        })
        ws.addEventListener('close', (ev) => closes.push(ev.code))
        await new Promise((resolve, reject) => {
            ws.addEventListener('open', resolve, { once: true })
            ws.addEventListener('error', () => reject(new Error('ws open failed')), { once: true })
        })
        await settle()
        return { ws, messages, closes, ready: () => ready }
    }
    const settle = (ms = 100) => new Promise((r) => setTimeout(r, ms))
    const refusal =
        (code, extra = {}) =>
        (error) =>
            isDontCodeError(error) &&
            error.status === 400 &&
            error.body.error === code &&
            Object.entries(extra).every(([k, v]) => error.body[k] === v)

    it('mints a channel-scoped token pointing at a ws:// url', async () => {
        const conn = await client.realtime.mintToken({ channels: ['game:x'], identity: 'u1' })
        assert.ok(conn.token)
        assert.match(conn.url, /^ws:\/\//)
    })

    it('says what the socket hears, sends, speaks as and until when', async () => {
        const { token, url } = await client.realtime.mintToken({
            channels: ['game:r', 'feed:r'],
            publish: ['game:r'],
            identity: 'u1',
            ttl: 600,
        })
        const { ws, ready } = await connect(token, url)
        const frame = ready()
        assert.deepEqual(frame.channels, ['game:r', 'feed:r'])
        assert.deepEqual(frame.publish, ['game:r'])
        assert.equal(frame.from, 'u1')
        const left = frame.expiresAt - Date.now()
        assert.ok(left > 598_000 && left <= 600_000, `expires in ${left} ms`)
        ws.close()
    })

    // The gateway's own body, as a caller over plain HTTP sends it (no SDK defaults).
    const mintOverHttp = async (body) => {
        const res = await fetch(`${mock.url}/api/v1/realtime/token`, {
            method: 'POST',
            headers: { Authorization: 'Bearer dc_test', 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        })
        assert.equal(res.status, 200)
        return res.json()
    }
    // What a token grants for how long, read from its claims: the mock's
    // token is an unsigned JWT, the live one's shape.
    const lifeOf = ({ token }) => {
        const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
        return claims.exp - claims.iat
    }

    it('holds the ttl to 1-3600 s, floored: 3600 over HTTP when none is given, 600 from the SDK', async () => {
        const lifetime = (ttl) =>
            client.realtime.mintToken({ channels: ['game:t'], ttl }).then(lifeOf)
        assert.equal(await lifetime(86_400), 3600)
        assert.equal(await lifetime(undefined), 600)
        assert.equal(await lifetime(120.9), 120)
        assert.equal(await lifetime(0), 1)
        assert.equal(await lifetime(-5), 1)
        assert.equal(lifeOf(await mintOverHttp({ channels: ['game:t'] })), 3600)
        assert.equal(lifeOf(await mintOverHttp({ channels: ['game:t'], ttl: 'a day' })), 3600)
    })

    it('publishes nowhere from the SDK unless named, everywhere over HTTP when left out, only within channels', async () => {
        const viaSdk = await client.realtime.mintToken({ channels: ['a:1', 'b:1'] })
        const sdk = await connect(viaSdk.token, viaSdk.url)
        assert.deepEqual(sdk.ready().publish, [])
        sdk.ws.close()

        const viaHttp = await mintOverHttp({ channels: ['a:1', 'b:1'] })
        const http = await connect(viaHttp.token, viaHttp.url)
        assert.deepEqual(http.ready().publish, ['a:1', 'b:1'])
        http.ws.close()

        await assert.rejects(
            () => client.realtime.mintToken({ channels: ['a:1'], publish: ['b:1'] }),
            refusal('publish_not_in_channels')
        )
        await assert.rejects(
            () => client.realtime.mintToken({ channels: ['a:1'], publish: 'a:1' }),
            refusal('invalid_publish')
        )
    })

    it('refuses the mints the live service refuses, with its codes', async () => {
        await assert.rejects(
            () => client.realtime.mintToken({ channels: [] }),
            refusal('channels_required')
        )
        await assert.rejects(
            () => client.realtime.mintToken({ channels: ['x'.repeat(257)] }),
            refusal('invalid_channel')
        )
        const many = Array.from({ length: 51 }, (_, i) => `c:${i}`)
        await assert.rejects(
            () => client.realtime.mintToken({ channels: many }),
            refusal('too_many_channels', { limit: 50 })
        )
        await assert.rejects(
            () => client.realtime.mintToken({ channels: ['a:1'], identity: { id: 'u1' } }),
            refusal('invalid_identity')
        )
        await assert.rejects(
            () => client.realtime.mintToken({ channels: ['a:1'], identity: 'u'.repeat(257) }),
            refusal('invalid_identity')
        )
    })

    it('delivers a server-side publish to a subscribed socket only, with no from', async () => {
        const { token, url } = await client.realtime.mintToken({ channels: ['game:a'] })
        const { ws, messages } = await connect(token, url)

        const delivered = await client.realtime.publish('game:a', { event: { id: 7 } })
        const missed = await client.realtime.publish('game:b', { event: { id: 8 } })
        await settle()

        assert.equal(delivered, 1)
        assert.equal(missed, 0)
        assert.deepEqual(messages, [
            { type: 'message', channel: 'game:a', payload: { event: { id: 7 } } },
        ])
        ws.close()
    })

    it('reports presence and fans a client publish out to everyone, the sender included, stamped from', async () => {
        const signedIn = await client.realtime.mintToken({
            channels: ['game:c'],
            publish: ['game:c'],
            identity: 'p1',
        })
        const anonymous = await client.realtime.mintToken({
            channels: ['game:c'],
            publish: ['game:c'],
        })
        const a = await connect(signedIn.token, signedIn.url)
        const b = await connect(anonymous.token, anonymous.url)

        const presence = await client.realtime.presence('game:c')
        assert.equal(presence.length, 2)
        assert.deepEqual(presence.map((m) => m.identity ?? null).sort(), ['p1', null].sort())

        a.ws.send(JSON.stringify({ type: 'publish', channel: 'game:c', payload: { hi: true } }))
        b.ws.send(
            JSON.stringify({ type: 'publish', channel: 'game:c', payload: { yo: 1 }, from: 'p1' })
        )
        await settle()

        const fromA = { type: 'message', channel: 'game:c', payload: { hi: true }, from: 'p1' }
        const anon = b.ready().from
        assert.match(anon, /^anon:/)
        const fromB = { type: 'message', channel: 'game:c', payload: { yo: 1 }, from: anon }
        assert.deepEqual(a.messages, [fromA, fromB])
        assert.deepEqual(b.messages, [fromA, fromB], 'a sender cannot set its own from')
        a.ws.close()
        b.ws.close()
    })

    it('answers a publish it does not grant and an unreadable frame with errors, sent to nobody', async () => {
        const grant = await client.realtime.mintToken({
            channels: ['game:e', 'feed:e'],
            publish: ['game:e'],
        })
        const sender = await connect(grant.token, grant.url)
        const peer = await connect(grant.token, grant.url)

        sender.ws.send(JSON.stringify({ type: 'publish', channel: 'feed:e', payload: 1 }))
        sender.ws.send('not json')
        sender.ws.send(JSON.stringify({ type: 'subscribe', channel: 'game:e' }))
        await settle()

        assert.deepEqual(sender.messages, [
            { type: 'error', error: 'publish_not_granted', channel: 'feed:e' },
            { type: 'error', error: 'invalid_frame' },
            { type: 'error', error: 'invalid_frame' },
        ])
        assert.deepEqual(peer.messages, [])
        sender.ws.close()
        peer.ws.close()
    })

    it('closes the socket with 4001 when its token ends', async () => {
        // 2 s, signed in whole seconds: it ends within 1-2 s.
        const { token, url } = await client.realtime.mintToken({ channels: ['game:z'], ttl: 2 })
        const { closes } = await connect(token, url)
        await new Promise((resolve, reject) => {
            const end = Date.now() + 3000
            const tick = () => {
                if (closes.length) return resolve()
                if (Date.now() > end) return reject(new Error('never closed'))
                setTimeout(tick, 20)
            }
            tick()
        })
        assert.deepEqual(closes, [4001])
        assert.equal(await client.realtime.publish('game:z', {}), 0)
    })

    it('rejects a WebSocket opened with a bad token', async () => {
        const { url } = await client.realtime.mintToken({ channels: ['game:d'] })
        const ws = new WebSocket(`${url}?token=not-a-real-token`)
        const outcome = await new Promise((resolve) => {
            ws.addEventListener('open', () => resolve('open'), { once: true })
            ws.addEventListener('error', () => resolve('error'), { once: true })
            ws.addEventListener('close', () => resolve('close'), { once: true })
        })
        assert.notEqual(outcome, 'open', 'a bad token must not establish a connection')
    })
})

describe('mock gateway — notifications', () => {
    it('accepts an email send and returns a message id', async () => {
        const res = await client.notifications.email.send({
            to: 'user@example.com',
            subject: 'Welcome',
            markdownText: '# Hi',
        })
        assert.equal(res.success, true)
        assert.ok(res.messageId)
    })

    it('accepts an array of recipients', async () => {
        const res = await client.notifications.email.send({
            to: ['a@x.co', 'b@x.co'],
            subject: 'Hello',
            markdownText: 'body',
        })
        assert.equal(res.success, true)
    })

    it('rejects a send with no recipient as a 400', async () => {
        await assert.rejects(
            () => client.notifications.email.send({ to: '', subject: 's', markdownText: 'b' }),
            (err) => isDontCodeError(err) && err.status === 400
        )
    })

    it('404s an unknown channel', async () => {
        const res = await fetch(`${mock.url}/api/v1/notifications/sms`, {
            method: 'POST',
            headers: { Authorization: 'Bearer dc_test', 'Content-Type': 'application/json' },
            body: JSON.stringify({ to: 'x@y.co' }),
        })
        assert.equal(res.status, 404)
    })
})

describe('mock gateway — payments', () => {
    const proPlan = { id: 'pro', name: 'Pro', amount: 9900, interval: 'monthly' }

    it('seeds a catalog and lists plans + plan features', async () => {
        await client.payments.definePlans([
            { plan_id: 'pro', name: 'Pro', amount: 9900, interval: 'monthly' },
            { plan_id: 'legacy', name: 'Legacy', amount: 0, interval: 'monthly', active: false },
        ])
        await client.payments.defineFeatures([{ feature_key: 'export_pdf', name: 'Export PDF' }])
        await client.payments.setPlanFeatures('pro', [{ feature_key: 'export_pdf' }])

        const active = await client.payments.listPlans()
        assert.deepEqual(
            active.map((p) => p.planId),
            ['pro'],
            'inactive plans are hidden by default'
        )
        assert.equal((await client.payments.listPlans({ includeInactive: true })).length, 2)
        assert.equal((await client.payments.listPlanFeatures('pro'))[0].featureKey, 'export_pdf')
    })

    it('verifies a charge, then refunds it idempotently', async () => {
        const receipt = await client.payments.verify({
            paymentId: 'pay_mock_1',
            expectedAmount: 9900,
            currency: 'KRW',
            userId: 'u1',
        })
        assert.equal(receipt.status, 'paid')
        assert.equal(receipt.amount, 9900)

        const first = await client.payments.refund({ paymentId: 'pay_mock_1', reason: 'test' })
        assert.equal(first.status, 'refunded')
        assert.equal(first.refundedAmount, 9900)
        assert.equal(first.alreadyRefunded, false)

        const again = await client.payments.refund({ paymentId: 'pay_mock_1', reason: 'test' })
        assert.equal(again.alreadyRefunded, true)
    })

    it('subscribes a user and resolves entitlement from the catalog', async () => {
        const sub = await client.payments.createSubscription({
            plan: proPlan,
            userId: 'u2',
            method: 'card',
            billingKey: 'bk_test',
        })
        assert.equal(sub.status, 'active')
        assert.equal(sub.billingKey, '', 'the billing key is never read back')

        assert.equal(await client.payments.hasActiveSubscription('u2', 'pro'), true)
        assert.equal(await client.payments.hasFeature('u2', 'export_pdf'), true)
        assert.equal(await client.payments.hasFeature('u2', 'nope'), false)
        assert.deepEqual(
            (await client.payments.listUserFeatures('u2')).map((f) => f.featureKey),
            ['export_pdf']
        )
    })

    it('runs the split reserve → confirm flow', async () => {
        const reserved = await client.payments.reserveSubscription({
            plan: proPlan,
            userId: 'u3',
            method: 'kakaopay',
        })
        assert.ok(reserved.subscriptionId)
        assert.equal(reserved.billingKeyMethod, 'EASY_PAY')
        assert.equal(
            (await client.payments.getSubscriptionById(reserved.subscriptionId))?.status,
            'incomplete',
            'a reserved checkout is incomplete until it is paid'
        )
        assert.equal(
            await client.payments.hasActiveSubscription('u3'),
            false,
            'an incomplete checkout is not yet active'
        )

        const confirmed = await client.payments.confirmSubscription({
            subscriptionId: reserved.subscriptionId,
            billingKey: 'bk_u3',
        })
        assert.equal(confirmed.status, 'active')
        assert.equal(await client.payments.hasActiveSubscription('u3'), true)
    })

    it('grants a comp subscription and soft-cancels it', async () => {
        const granted = await client.payments.grantSubscription({ userId: 'u4', planId: 'pro' })
        assert.equal(granted.status, 'active')
        assert.equal(await client.payments.hasFeature('u4', 'export_pdf'), true)
        assert.equal((await client.payments.listSubscriptions({ userId: 'u4' })).total, 1)

        const cancelled = await client.payments.cancelSubscription(granted)
        assert.equal(cancelled.cancelAtPeriodEnd, true)
        assert.equal(cancelled.status, 'active', 'soft cancel keeps access through the period')
    })
})

describe('mock gateway: the role a visitor asks for at sign-up', () => {
    // On the live gateway a role is given at sign-up only when its Accept
    // sign-ups switch is on (Users > User roles); otherwise the default role.
    it('gives a role only when it is switched on, as a new project starts with none', async () => {
        const open = await startMockServer({
            dataDir: null,
            quiet: true,
            port: 0,
            signupRoles: ['editor'],
        })
        try {
            const c = dontcode({ baseUrl: open.url, apiKey: 'dc_test' })
            for (const [email, role, expected] of [
                ['ed@example.com', 'editor', 'editor'],
                ['own@example.com', 'owner', undefined],
            ]) {
                await c.auth.signup({ email, password: 'pw123456', role })
                const { tokens } = await c.auth.login({ email, password: 'pw123456' })
                const { user } = await c.auth.getSession({ accessToken: tokens.AccessToken })
                assert.equal(user.role, expected)
            }
        } finally {
            await open.close()
        }
    })

    it('gives no role the plan holds, even switched on', async () => {
        const open = await startMockServer({
            dataDir: null,
            quiet: true,
            port: 0,
            signupRoles: ['editor', 'seller'],
            heldRoles: ['seller'],
        })
        try {
            const c = dontcode({ baseUrl: open.url, apiKey: 'dc_test' })
            for (const [email, role, expected] of [
                ['ed@example.com', 'editor', 'editor'],
                ['sel@example.com', 'seller', undefined],
            ]) {
                await c.auth.signup({ email, password: 'pw123456', role })
                const { tokens } = await c.auth.login({ email, password: 'pw123456' })
                const { user } = await c.auth.getSession({ accessToken: tokens.AccessToken })
                assert.equal(user.role, expected)
            }
        } finally {
            await open.close()
        }
    })
})
