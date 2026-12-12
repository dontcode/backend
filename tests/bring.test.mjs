import {
    CLIENT_NAME,
    REDIRECT_URI,
    SignInEnded,
    aboutFolder,
    bring,
    bringArgs,
    callTool,
    configDir,
    crc32,
    endpointsOf,
    forget,
    keep,
    leftWords,
    listFolder,
    listenForCode,
    pkce,
    readKept,
    readmeLine,
    signIn,
    signOut,
    signedIn,
    zipFiles,
    putFile,
} from '../dist/cli/parts.js'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    statSync,
    symlinkSync,
    truncateSync,
    writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, describe, it } from 'node:test'
import { inflateRawSync } from 'node:zlib'

/**
 * `dontcode bring` (the editor's docs/plans/doors-from-the-feature-review.md, C1 and decision 8):
 * a folder brought to DontCode and rebuilt as a new app, as a coding agent brings one through the
 * AI apps server. Signed in through the browser once, as Claude Code is (registered, PKCE, a code
 * back on this computer, kept for the person alone); the folder zipped as upload_code asks (git's
 * files, no dependencies, nothing hidden, no secrets file or link); sent to the private address;
 * then start_app and create_app, or the draft opened for its designs (Elijah's picks, 2026-12-12).
 * All against a DontCode stood up here.
 */

const temp = (name) => mkdtempSync(join(tmpdir(), `bring-${name}-`))
const write = (dir, path, content) => {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), content)
}

/** A DontCode on this computer: sign-in, the AI apps server's tools, and the upload address. */
async function fakeDontCode() {
    const seen = { registered: [], authorized: [], tokens: [], revoked: [], calls: [], puts: [] }
    const state = { challenge: '', refreshOk: true, issued: 0, iss: null, tools: {} }
    let origin = ''
    const server = createServer(async (req, res) => {
        const url = new URL(req.url, origin)
        const chunks = []
        for await (const c of req) chunks.push(c)
        const body = Buffer.concat(chunks)
        const json = (status, obj, headers = {}) => {
            res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
            res.end(JSON.stringify(obj))
        }
        const form = () => Object.fromEntries(new URLSearchParams(body.toString()))
        switch (url.pathname) {
            case '/.well-known/oauth-authorization-server':
                return json(200, {
                    issuer: origin,
                    authorization_endpoint: `${origin}/api/oauth/authorize`,
                    token_endpoint: `${origin}/api/oauth/token`,
                    registration_endpoint: `${origin}/api/oauth/register`,
                    revocation_endpoint: `${origin}/api/oauth/revoke`,
                })
            case '/api/oauth/register':
                seen.registered.push(JSON.parse(body.toString()))
                return json(201, { client_id: 'dcc_v1.cli' })
            case '/api/oauth/authorize': {
                const q = Object.fromEntries(url.searchParams)
                seen.authorized.push(q)
                state.challenge = q.code_challenge
                const back = new URL(q.redirect_uri)
                back.searchParams.set('code', 'the-code')
                back.searchParams.set('state', q.state)
                back.searchParams.set('iss', state.iss ?? origin)
                res.writeHead(302, { Location: back.toString() })
                return res.end()
            }
            case '/api/oauth/token': {
                const f = form()
                seen.tokens.push(f)
                if (f.grant_type === 'authorization_code') {
                    const proved =
                        createHash('sha256').update(f.code_verifier).digest('base64url') ===
                        state.challenge
                    if (!proved || f.code !== 'the-code')
                        return json(400, { error: 'invalid_grant' })
                } else if (!state.refreshOk) return json(400, { error: 'invalid_grant' })
                state.issued++
                return json(200, {
                    access_token: `dca_${state.issued}`,
                    refresh_token: `dcr_${state.issued}`,
                    expires_in: 3600,
                    token_type: 'Bearer',
                })
            }
            case '/api/oauth/revoke':
                seen.revoked.push(form())
                return json(200, {})
            case '/ai': {
                const rpc = JSON.parse(body.toString())
                const call = {
                    auth: req.headers.authorization,
                    name: rpc.params.name,
                    args: rpc.params.arguments,
                }
                seen.calls.push(call)
                const tool = state.tools[call.name]
                const out = tool ? await tool(call.args, call) : { http: 404 }
                if (out.http) return json(out.http, {}, out.headers ?? {})
                return json(200, {
                    jsonrpc: '2.0',
                    id: rpc.id,
                    result: {
                        content: [{ type: 'text', text: out.text ?? '' }],
                        structuredContent: out.data,
                    },
                })
            }
            default:
                if (url.pathname.startsWith('/put/') && req.method === 'PUT') {
                    seen.puts.push({ headers: req.headers, bytes: body })
                    res.writeHead(200)
                    return res.end()
                }
                res.writeHead(404)
                return res.end()
        }
    })
    await new Promise((done) => server.listen(0, '127.0.0.1', done))
    origin = `http://127.0.0.1:${server.address().port}`
    return { origin, seen, state, close: () => server.close() }
}

/** The person's browser: it loads the address, following DontCode's way back to this computer. */
const browser = (opened) => (url) => {
    opened.push(url)
    if (url.includes('/api/oauth/authorize')) fetch(url).catch(() => {})
}

let dc
let config
let opened
let lines
const deps = () => ({
    site: dc.origin,
    dir: config,
    fetch,
    open: browser(opened),
    say: (line) => lines.push(line),
    put: putFile,
})

before(async () => {
    dc = await fakeDontCode()
})
after(() => dc.close())
beforeEach(() => {
    config = join(temp('config'), 'dontcode')
    opened = []
    lines = []
    Object.assign(dc.seen, {
        registered: [],
        authorized: [],
        tokens: [],
        revoked: [],
        calls: [],
        puts: [],
    })
    Object.assign(dc.state, { refreshOk: true, iss: null, tools: {}, issued: 0 })
})

describe('the sign-in, kept on this computer', () => {
    it("is kept in the person's config folder, readable by them alone", async () => {
        assert.equal(configDir({ XDG_CONFIG_HOME: '/x' }, 'linux', '/h'), '/x/dontcode')
        assert.equal(configDir({}, 'darwin', '/h'), '/h/.config/dontcode')
        assert.equal(configDir({ APPDATA: 'C:\\A' }, 'win32', '/h'), join('C:\\A', 'dontcode'))
        const kept = {
            site: 'https://x',
            clientId: 'c',
            accessToken: 'a',
            refreshToken: 'r',
            expiresAt: 1,
        }
        await keep(config, kept)
        assert.deepEqual(await readKept(config), kept)
        assert.equal(statSync(join(config, 'sign-in.json')).mode & 0o777, 0o600)
        assert.equal(statSync(config).mode & 0o777, 0o700)
        writeFileSync(join(config, 'sign-in.json'), '{"site": 1}')
        assert.equal(await readKept(config), null)
        await forget(config)
        assert.equal(await readKept(config), null)
    })

    it("proves itself with PKCE's S256", () => {
        const { verifier, challenge } = pkce()
        assert.match(verifier, /^[A-Za-z0-9_-]{43}$/)
        assert.equal(challenge, createHash('sha256').update(verifier).digest('base64url'))
        assert.notEqual(pkce().verifier, verifier)
    })

    it('signs in through the browser as the AI apps do, back on this computer', async () => {
        const kept = await signIn(deps())
        assert.deepEqual(dc.seen.registered, [
            {
                client_name: CLIENT_NAME,
                redirect_uris: [REDIRECT_URI],
                grant_types: ['authorization_code', 'refresh_token'],
                response_types: ['code'],
                token_endpoint_auth_method: 'none',
            },
        ])
        const [asked] = dc.seen.authorized
        assert.equal(asked.response_type, 'code')
        assert.equal(asked.client_id, 'dcc_v1.cli')
        assert.equal(asked.code_challenge_method, 'S256')
        assert.equal(asked.scope, 'apps')
        assert.equal(asked.resource, `${dc.origin}/ai`)
        assert.match(asked.redirect_uri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/)
        const [exchanged] = dc.seen.tokens
        assert.equal(exchanged.grant_type, 'authorization_code')
        assert.equal(exchanged.redirect_uri, asked.redirect_uri)
        assert.equal(exchanged.client_id, 'dcc_v1.cli')
        assert.equal(kept.accessToken, 'dca_1')
        assert.equal(kept.site, dc.origin)
        assert.deepEqual(await readKept(config), kept)
        assert.ok(lines[0].includes(opened[0]))
    })

    it('takes only its own sign-in back, from DontCode, and ends on a no or after its wait', async () => {
        const back = (redirect, params) =>
            fetch(`${redirect}?${new URLSearchParams(params)}`).then((r) => r.status)

        const mine = await listenForCode('s1', dc.origin)
        assert.equal(await back(mine.redirectUri, { state: 'other', code: 'x' }), 400)
        assert.equal(await back(mine.redirectUri, { state: 's1', code: 'c1', iss: dc.origin }), 200)
        assert.equal(await mine.code, 'c1')

        const denied = await listenForCode('s2', dc.origin)
        await back(denied.redirectUri, { state: 's2', error: 'access_denied' })
        await assert.rejects(denied.code, /You said no in the browser/)

        const forged = await listenForCode('s3', dc.origin)
        await back(forged.redirectUri, { state: 's3', code: 'c', iss: 'https://evil.example' })
        await assert.rejects(forged.code, /did not come from DontCode/)

        const slow = await listenForCode('s4', dc.origin, 50)
        await assert.rejects(slow.code, /within 10 minutes/)
    })

    it("refuses a sign-in that does not come back from DontCode's own address", async () => {
        dc.state.iss = 'https://evil.example'
        await assert.rejects(signIn(deps()), /did not come from DontCode/)
        assert.equal(dc.seen.tokens.length, 0)
        assert.equal(await readKept(config), null)
    })

    it('keeps using a current sign-in, renews an ended one, and signs in again only when it must', async () => {
        const kept = await signIn(deps())
        dc.seen.tokens = []
        assert.deepEqual(await signedIn(deps()), kept)
        assert.equal(dc.seen.tokens.length, 0)

        await keep(config, { ...kept, expiresAt: Date.now() - 1 })
        const renewed = await signedIn(deps())
        assert.deepEqual(dc.seen.tokens, [
            {
                grant_type: 'refresh_token',
                refresh_token: kept.refreshToken,
                client_id: 'dcc_v1.cli',
            },
        ])
        assert.notEqual(renewed.accessToken, kept.accessToken)
        assert.deepEqual(await readKept(config), renewed)

        dc.state.refreshOk = false
        opened.length = 0
        const again = await signedIn(deps(), true)
        assert.equal(opened.length, 1)
        assert.notEqual(again.accessToken, renewed.accessToken)

        await keep(config, { ...again, site: 'https://elsewhere.example' })
        opened.length = 0
        await signedIn(deps())
        assert.equal(opened.length, 1)
    })

    it('signs out: DontCode revokes both tokens, and this computer forgets them', async () => {
        assert.equal(await signOut(deps()), false)
        const kept = await signIn(deps())
        assert.equal(await signOut(deps()), true)
        assert.deepEqual(dc.seen.revoked, [
            { token: kept.refreshToken, client_id: 'dcc_v1.cli' },
            { token: kept.accessToken, client_id: 'dcc_v1.cli' },
        ])
        assert.equal(await readKept(config), null)
    })

    it("signs in nowhere but the site's own endpoints", async () => {
        const elsewhere = async () =>
            new Response(
                JSON.stringify({
                    issuer: dc.origin,
                    authorization_endpoint: 'https://evil.example/authorize',
                    token_endpoint: `${dc.origin}/t`,
                    registration_endpoint: `${dc.origin}/r`,
                })
            )
        await assert.rejects(endpointsOf(dc.origin, elsewhere), /could not be reached/)
    })
})

describe("a call to DontCode's AI apps server", () => {
    it('is a tools/call with the sign-in, read back as its status, words and fields', async () => {
        dc.state.tools.list_apps = () => ({ text: 'No apps.', data: { status: 'ok', apps: [] } })
        const got = await callTool(
            { site: dc.origin, token: 'dca_x', name: 'list_apps', args: {} },
            fetch
        )
        assert.deepEqual(got, { status: 'ok', text: 'No apps.', data: { status: 'ok', apps: [] } })
        assert.deepEqual(dc.seen.calls, [{ auth: 'Bearer dca_x', name: 'list_apps', args: {} }])
    })

    it('says the sign-in ended on a 401, and asks a busy server again', async () => {
        dc.state.tools.a = () => ({ http: 401 })
        await assert.rejects(
            callTool({ site: dc.origin, token: 't', name: 'a', args: {} }, fetch),
            SignInEnded
        )
        let busy = 1
        dc.state.tools.b = () => (busy-- > 0 ? { http: 503 } : { data: { status: 'ok' } })
        const got = await callTool({ site: dc.origin, token: 't', name: 'b', args: {} }, fetch, 10)
        assert.equal(got.status, 'ok')
        dc.state.tools.c = () => ({ http: 503 })
        await assert.rejects(
            callTool({ site: dc.origin, token: 't', name: 'c', args: {} }, fetch, 10),
            /could not take that just now \(503\)/
        )
    })

    it('reads an answer sent as an event stream', async () => {
        const stream = async () =>
            new Response(
                'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"hi"}],"structuredContent":{"status":"ok"}}}\n\n',
                { headers: { 'content-type': 'text/event-stream' } }
            )
        const got = await callTool({ site: dc.origin, token: 't', name: 'x', args: {} }, stream)
        assert.deepEqual(got, { status: 'ok', text: 'hi', data: { status: 'ok' } })
    })
})

/** A zip's files by name, read from its own table of contents. */
function readZip(buf) {
    const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
    const count = buf.readUInt16LE(end + 10)
    let at = buf.readUInt32LE(end + 16)
    const files = {}
    for (let i = 0; i < count; i++) {
        assert.equal(buf.readUInt32LE(at), 0x02014b50)
        const flags = buf.readUInt16LE(at + 8)
        const method = buf.readUInt16LE(at + 10)
        const crc = buf.readUInt32LE(at + 16)
        const packed = buf.readUInt32LE(at + 20)
        const size = buf.readUInt32LE(at + 24)
        const nameLength = buf.readUInt16LE(at + 28)
        const offset = buf.readUInt32LE(at + 42)
        const name = buf.subarray(at + 46, at + 46 + nameLength).toString('utf8')
        const start = offset + 30 + buf.readUInt16LE(offset + 26) + buf.readUInt16LE(offset + 28)
        const data = buf.subarray(start, start + packed)
        const bytes = method === 8 ? inflateRawSync(data) : Buffer.from(data)
        assert.equal(bytes.length, size)
        assert.equal(crc32(bytes), crc)
        files[name] = { bytes, method, flags }
        at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32)
    }
    return files
}

const hasUnzip = spawnSync('unzip', ['-v']).status === 0

describe('the folder, zipped as upload_code asks', () => {
    it('leaves out dependencies, hidden files, secrets files, links and what never comes in', async () => {
        const dir = temp('plain')
        write(dir, 'index.html', '<h1>Shop</h1>')
        write(dir, 'src/app.js', 'export {}')
        write(dir, 'node_modules/x/index.js', 'x')
        write(dir, 'app/__pycache__/a.pyc', 'x')
        write(dir, '.next/cache/a', 'x')
        write(dir, '.env', 'API_KEY=1')
        write(dir, 'config/.env.local', 'API_KEY=1')
        write(dir, 'certs/server.pem', 'x')
        write(dir, 'deploy/id_ed25519', 'x')
        write(dir, 'gcp/service-account-prod.json', '{}')
        write(dir, '.github/workflows/ci.yml', 'x')
        symlinkSync('/etc/hosts', join(dir, 'hosts'))
        write(dir, 'video/huge.mov', '')
        truncateSync(join(dir, 'video/huge.mov'), 501 * 1024 * 1024)
        const listing = await listFolder(dir, () => null)
        assert.equal(listing.git, false)
        assert.deepEqual(listing.files, ['index.html', 'src/app.js'])
        assert.deepEqual(listing.secrets, [
            '.env',
            'certs/server.pem',
            'config/.env.local',
            'deploy/id_ed25519',
            'gcp/service-account-prod.json',
        ])
        assert.deepEqual(listing.links, ['hosts'])
        assert.deepEqual(listing.big, ['video/huge.mov'])
        assert.deepEqual(leftWords(listing), [
            'Never sent, as secrets files: .env, certs/server.pem, config/.env.local and 2 more.',
            'Left out, over the 500 MB one app brings: video/huge.mov.',
            'Left out, as links: hosts.',
        ])
    })

    it(
        'in a git repository, sends what git keeps: .gitignore decides',
        { skip: spawnSync('git', ['--version']).status !== 0 },
        async () => {
            const dir = temp('git')
            const git = (...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
            git('init', '-q')
            write(dir, '.gitignore', 'dist/\nnotes.txt\n')
            write(dir, 'index.html', 'x')
            write(dir, 'dist/bundle.js', 'x')
            write(dir, 'notes.txt', 'x')
            write(dir, 'new-page.html', 'x')
            write(dir, '.env', 'x')
            git('add', 'index.html', '.gitignore')
            const listing = await listFolder(dir)
            assert.equal(listing.git, true)
            assert.deepEqual(listing.files, ['index.html', 'new-page.html'])
            assert.deepEqual(listing.secrets, ['.env'])
        }
    )

    it('zips each file whole: text deflated, photos and large files stored, names in UTF-8', async () => {
        const dir = temp('zip')
        const big = Buffer.alloc(17 * 1024 * 1024)
        for (let i = 0; i < big.length; i += 4096) big[i] = i % 251
        write(dir, 'index.html', '<p>안녕하세요</p>'.repeat(50))
        write(dir, 'img/hero.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]))
        write(dir, '메뉴/가격.md', '# 가격')
        write(dir, 'data/big.bin', big)
        write(dir, 'empty.txt', '')
        const files = ['data/big.bin', 'empty.txt', 'img/hero.png', 'index.html', '메뉴/가격.md']
        const packed = await zipFiles(dir, files)
        const bytes = readFileSync(packed.path)
        assert.equal(packed.size, bytes.length)
        assert.equal(packed.count, 5)
        assert.deepEqual(packed.over, [])
        assert.equal(statSync(packed.path).mode & 0o777, 0o600)
        const zip = readZip(bytes)
        assert.deepEqual(Object.keys(zip), files)
        assert.equal(zip['index.html'].method, 8)
        assert.equal(zip['index.html'].bytes.toString(), '<p>안녕하세요</p>'.repeat(50))
        assert.equal(zip['img/hero.png'].method, 0)
        assert.equal(zip['data/big.bin'].method, 0)
        assert.ok(zip['data/big.bin'].bytes.equals(big))
        assert.equal(zip['메뉴/가격.md'].bytes.toString(), '# 가격')
        assert.ok(Object.values(zip).every((f) => f.flags & 0x0800))
        if (hasUnzip) assert.equal(spawnSync('unzip', ['-tq', packed.path]).status, 0)
    })

    it('keeps the checksum zips keep', () => {
        assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926)
        assert.equal(crc32(Buffer.from('6789'), crc32(Buffer.from('12345'))), 0xcbf43926)
    })
})

describe('what the app is, from its folder', () => {
    it("is package.json's description, then pyproject's, then the README's, then the folder's name", async () => {
        const dir = temp('about')
        assert.equal(await aboutFolder(dir, 'shop'), 'Rebuild shop on DontCode as it is.')
        write(
            dir,
            'README.md',
            '# Salon\n\n[![ci](x)](y)\n\nBookings for my **salon**, see [the site](https://x).\n\nMore.'
        )
        assert.equal(await aboutFolder(dir, 'shop'), 'Salon: Bookings for my salon, see the site.')
        write(dir, 'pyproject.toml', '[project]\nname = "x"\ndescription = "A booking API"\n')
        assert.equal(await aboutFolder(dir, 'shop'), 'A booking API')
        write(dir, 'package.json', JSON.stringify({ description: '꽃집 예약 사이트' }))
        assert.equal(await aboutFolder(dir, 'shop'), '꽃집 예약 사이트')
    })

    it("reads a README's words past its code, pictures and tables", () => {
        assert.equal(
            readmeLine('```sh\nnpm i\n```\n<img src=x>\n| a | b |\n\nJust words.'),
            'Just words.'
        )
        assert.equal(readmeLine('---\ntitle: x\n---\n# Only a title\n'), 'Only a title')
    })
})

describe('`dontcode bring`', () => {
    function app(dir) {
        write(dir, 'index.html', '<h1>Bakery</h1>')
        write(dir, 'package.json', JSON.stringify({ description: 'A bakery site' }))
        write(dir, '.env', 'STRIPE_KEY=sk_live_x')
    }
    function tools({ ownLook = true, keys = [] } = {}) {
        dc.state.tools.upload_code = (args) => ({
            data: {
                status: 'ok',
                upload_id: 'up-1',
                upload_url: `${dc.origin}/put/up-1?X-Amz-Signature=s`,
                size_bytes: args.size_bytes,
            },
        })
        dc.state.tools.start_app = () => ({
            data: {
                status: 'ok',
                draft_id: 'd-1',
                url: `${dc.origin}/en/new/d-1`,
                designs: ownLook ? null : { state: 'writing', links: [] },
                ...(ownLook ? { site: { state: 'done' } } : {}),
                codebase: { files: 2, photos: 0, ownLook, left: [], keys },
            },
        })
        dc.state.tools.create_app = () => ({
            data: {
                status: 'ok',
                app_id: 'a-1',
                name: 'Bakery',
                editorUrl: `${dc.origin}/en/project/a-1`,
            },
        })
    }
    const zipsLeft = () => readdirSync(tmpdir()).filter((f) => f.startsWith('dontcode-bring-'))

    it('sends the folder, starts the app from it and makes it, printing its link', async () => {
        const dir = join(temp('bring'), 'bakery')
        app(dir)
        tools()
        const before = zipsLeft()
        assert.equal(await bring(dir, {}, deps()), 0)
        const [upload, start, make] = dc.seen.calls
        assert.equal(upload.name, 'upload_code')
        assert.equal(upload.auth, 'Bearer dca_1')
        assert.deepEqual(Object.keys(upload.args), ['size_bytes', 'name'])
        assert.equal(upload.args.name, 'bakery')
        const [put] = dc.seen.puts
        assert.equal(put.bytes.length, upload.args.size_bytes)
        assert.equal(put.headers['content-length'], String(upload.args.size_bytes))
        assert.equal(put.headers['content-type'], undefined)
        assert.deepEqual(Object.keys(readZip(put.bytes)), ['index.html', 'package.json'])
        assert.deepEqual(start, {
            auth: 'Bearer dca_1',
            name: 'start_app',
            args: { idea: 'A bakery site', code_upload: 'up-1' },
        })
        assert.deepEqual(make.args, { draft_id: 'd-1' })
        assert.match(lines.join('\n'), /Sending bakery to DontCode: 2 files, 1 KB\./)
        assert.match(lines.join('\n'), /Never sent, as secrets files: \.env\./)
        assert.ok(lines.at(-1).includes('Bakery is made on DontCode'))
        assert.ok(lines.at(-1).endsWith(`${dc.origin}/en/project/a-1`))
        assert.deepEqual(zipsLeft(), before)
        assert.equal(opened.filter((u) => u.includes('/new/')).length, 0)
    })

    it('opens the draft for its designs when the code brings no pages of its own', async () => {
        const dir = join(temp('bring'), 'api')
        write(dir, 'main.py', 'print(1)')
        tools({ ownLook: false })
        assert.equal(await bring(dir, { about: 'A booking API' }, deps()), 0)
        assert.deepEqual(
            dc.seen.calls.map((c) => c.name),
            ['upload_code', 'start_app']
        )
        assert.equal(dc.seen.calls[1].args.idea, 'A booking API')
        assert.ok(opened.includes(`${dc.origin}/en/new/d-1`))
        assert.match(lines.at(-1), /Pick one in your browser and press Create/)
    })

    it('says where keys were blanked, and stops with DontCode’s own words', async () => {
        const dir = join(temp('bring'), 'bakery')
        app(dir)
        tools({ keys: ['config.js'] })
        dc.state.tools.create_app = () => ({
            text: 'No builds left today.',
            data: { status: 'refused', code: 'day_used', message: 'No builds left today.' },
        })
        assert.equal(await bring(dir, {}, deps()), 1)
        assert.ok(
            lines.some((l) => l.startsWith('Keys or passwords written into config.js were blanked'))
        )
        assert.equal(lines.at(-1), 'No builds left today.')
    })

    it('renews a sign-in that ended, once, and goes on', async () => {
        const dir = join(temp('bring'), 'bakery')
        app(dir)
        tools()
        await signIn(deps())
        const upload = dc.state.tools.upload_code
        let first = true
        dc.state.tools.upload_code = (args, call) =>
            call.auth === 'Bearer dca_1' && first ? ((first = false), { http: 401 }) : upload(args)
        assert.equal(await bring(dir, {}, deps()), 0)
        assert.deepEqual(
            dc.seen.calls.map((c) => [c.name, c.auth]),
            [
                ['upload_code', 'Bearer dca_1'],
                ['upload_code', 'Bearer dca_2'],
                ['start_app', 'Bearer dca_2'],
                ['create_app', 'Bearer dca_2'],
            ]
        )
    })

    it('signs in to nothing for a folder with nothing to send', async () => {
        const dir = temp('empty')
        write(dir, '.env', 'x')
        assert.equal(await bring(dir, {}, deps()), 1)
        assert.equal(dc.seen.registered.length, 0)
        assert.match(lines[0], /There is nothing in .* to send/)
    })

    it('takes one folder and what it is, nothing else', () => {
        assert.deepEqual(bringArgs([]), { folder: '.' })
        assert.deepEqual(bringArgs(['site', '--about', 'A shop']), {
            folder: 'site',
            about: 'A shop',
        })
        assert.deepEqual(bringArgs(['--about=A shop']), { folder: '.', about: 'A shop' })
        assert.equal(bringArgs(['--about']), 'Say what the app is after --about.')
        assert.equal(bringArgs(['a', 'b']), 'Bring one folder at a time.')
        assert.equal(bringArgs(['--yes']), 'dontcode bring does not take --yes.')
    })
})
