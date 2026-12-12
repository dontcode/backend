/**
 * Signing in to DontCode from the person's own computer, for `dontcode bring` (the editor's
 * docs/plans/doors-from-the-feature-review.md, decision 8: "signs in through the browser once ...
 * No new kind of key"). It signs in to the AI apps' own address, www.dontcode.co/ai, exactly as
 * Claude Code and Cursor do: it registers itself (RFC 7591, nothing stored on DontCode's side),
 * opens the browser at DontCode's sign-in and consent page, which reads "on your computer", and
 * takes the code back on a loopback address (RFC 8252) with PKCE. The tokens are DontCode's own
 * connector tokens, an hour for each access and 30 days for the refresh, kept in the person's
 * config folder readable by them alone, and listed under Connections in DontCode with the AI apps.
 */
import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const SITE = 'https://www.dontcode.co'
/** What DontCode's consent page and Connections call this command. */
export const CLIENT_NAME = 'dontcode bring'
const CALLBACK_PATH = '/callback'
/** Any port on the person's own computer: DontCode matches a loopback address by its path. */
export const REDIRECT_URI = `http://127.0.0.1${CALLBACK_PATH}`
const SCOPE = 'apps'
/** As long as DontCode keeps a sign-in waiting for the person's yes. */
export const SIGN_IN_MS = 10 * 60 * 1000
/** An access token is renewed this long before it ends. */
const EARLY_MS = 60 * 1000

export type Fetch = typeof fetch

/** A sign-in kept on this computer. */
export interface Kept {
    site: string
    clientId: string
    accessToken: string
    refreshToken: string
    /** When the access token ends, in ms since 1970. */
    expiresAt: number
}

export interface Endpoints {
    issuer: string
    authorization_endpoint: string
    token_endpoint: string
    registration_endpoint: string
    revocation_endpoint?: string
}

/** The folder this computer keeps DontCode's sign-in in. */
export function configDir(
    env: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform,
    home: string = homedir()
): string {
    if (platform === 'win32' && env.APPDATA) return join(env.APPDATA, 'dontcode')
    return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'dontcode')
}

const fileOf = (dir: string) => join(dir, 'sign-in.json')

const isKept = (v: unknown): v is Kept => {
    const k = v as Partial<Kept> | null
    return (
        !!k &&
        typeof k.site === 'string' &&
        typeof k.clientId === 'string' &&
        typeof k.accessToken === 'string' &&
        typeof k.refreshToken === 'string' &&
        typeof k.expiresAt === 'number'
    )
}

/** The sign-in kept here, or null when there is none or it does not read. */
export async function readKept(dir: string): Promise<Kept | null> {
    try {
        const kept: unknown = JSON.parse(await readFile(fileOf(dir), 'utf8'))
        return isKept(kept) ? kept : null
    } catch {
        return null
    }
}

/** Keeps a sign-in, readable by the person alone. */
export async function keep(dir: string, kept: Kept): Promise<void> {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const file = fileOf(dir)
    await writeFile(file, `${JSON.stringify(kept, null, 2)}\n`, { mode: 0o600 })
    // A file kept before is written in place and keeps its old mode: set it again
    await chmod(file, 0o600)
}

export async function forget(dir: string): Promise<void> {
    await rm(fileOf(dir), { force: true })
}

async function json(res: Response): Promise<Record<string, unknown>> {
    try {
        const body: unknown = await res.json()
        return body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
    } catch {
        return {}
    }
}

const text = (v: unknown) => (typeof v === 'string' ? v : '')

/** Where DontCode signs in, as its own metadata says (RFC 8414). */
export async function endpointsOf(site: string, fetchFn: Fetch): Promise<Endpoints> {
    const origin = new URL(site).origin
    const res = await fetchFn(`${origin}/.well-known/oauth-authorization-server`)
    const meta = await json(res)
    const endpoints = {
        issuer: text(meta.issuer),
        authorization_endpoint: text(meta.authorization_endpoint),
        token_endpoint: text(meta.token_endpoint),
        registration_endpoint: text(meta.registration_endpoint),
        revocation_endpoint: text(meta.revocation_endpoint) || undefined,
    }
    const sameSite = (url: string) => {
        try {
            return new URL(url).origin === origin
        } catch {
            return false
        }
    }
    if (
        !res.ok ||
        endpoints.issuer !== origin ||
        ![
            endpoints.authorization_endpoint,
            endpoints.token_endpoint,
            endpoints.registration_endpoint,
        ].every(sameSite)
    ) {
        throw new Error(`DontCode's sign-in could not be reached at ${origin}. Try again.`)
    }
    return endpoints
}

/** This command, registered as DontCode registers an app: the same id every time. */
export async function registerClient(endpoints: Endpoints, fetchFn: Fetch): Promise<string> {
    const res = await fetchFn(endpoints.registration_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            client_name: CLIENT_NAME,
            redirect_uris: [REDIRECT_URI],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
        }),
    })
    const id = text((await json(res)).client_id)
    if (!res.ok || !id) throw new Error('DontCode did not take this computer. Try again.')
    return id
}

const base64url = (bytes: Buffer) => bytes.toString('base64url')

/** A PKCE pair (RFC 7636): the secret kept here, and its S256 hash sent with the sign-in. */
export function pkce(): { verifier: string; challenge: string } {
    const verifier = base64url(randomBytes(32))
    return { verifier, challenge: base64url(createHash('sha256').update(verifier).digest()) }
}

export function authorizeUrl(
    endpoints: Endpoints,
    input: { clientId: string; redirectUri: string; challenge: string; state: string; site: string }
): string {
    const url = new URL(endpoints.authorization_endpoint)
    url.search = new URLSearchParams({
        response_type: 'code',
        client_id: input.clientId,
        redirect_uri: input.redirectUri,
        code_challenge: input.challenge,
        code_challenge_method: 'S256',
        state: input.state,
        scope: SCOPE,
        resource: `${new URL(input.site).origin}/ai`,
    }).toString()
    return url.toString()
}

/** The page the browser shows once it has come back here. */
const page = (title: string, line: string) =>
    `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>` +
    `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">` +
    `<h1 style="font-size:1.25rem">${title}</h1><p>${line}</p></body></html>`

export interface Listening {
    redirectUri: string
    /** The code DontCode sent back, once the person said yes. */
    code: Promise<string>
    close: () => void
}

/**
 * Waits on this computer for the browser to come back from DontCode's sign-in, at a port the
 * system picks. Only the sign-in this command started is taken (its state, and DontCode as the
 * issuer when the answer names one); the person saying no, or ten minutes passing, ends it.
 */
export function listenForCode(
    state: string,
    issuer: string,
    waitMs: number = SIGN_IN_MS
): Promise<Listening> {
    return new Promise((ready, failed) => {
        let settle: { done: (code: string) => void; fail: (e: Error) => void } | null = null
        const code = new Promise<string>((done, fail) => {
            settle = { done, fail }
        })
        // Never an unhandled rejection: the caller awaits it, or has stopped waiting
        code.catch(() => {})
        const server = createServer((req, res) => {
            const url = new URL(req.url ?? '/', 'http://127.0.0.1')
            if (url.pathname !== CALLBACK_PATH) {
                res.writeHead(404).end()
                return
            }
            const answer = (status: number, title: string, line: string) =>
                res
                    .writeHead(status, {
                        'Content-Type': 'text/html; charset=utf-8',
                        'Cache-Control': 'no-store',
                    })
                    .end(page(title, line))
            // Another sign-in's answer is not this one's: keep waiting for ours
            if (url.searchParams.get('state') !== state) {
                answer(
                    400,
                    'Not this sign-in',
                    'Go back to the terminal and run the command again.'
                )
                return
            }
            const iss = url.searchParams.get('iss')
            const error = url.searchParams.get('error')
            const got = url.searchParams.get('code')
            if (iss !== null && iss !== issuer) {
                answer(400, 'Not DontCode', 'This sign-in did not come from DontCode.')
                settle?.fail(new Error('The sign-in did not come from DontCode.'))
            } else if (error || !got) {
                answer(400, 'Not signed in', 'You can close this tab.')
                settle?.fail(
                    new Error(
                        error === 'access_denied'
                            ? 'You said no in the browser, so nothing was sent.'
                            : 'DontCode did not sign you in. Run the command again.'
                    )
                )
            } else {
                answer(
                    200,
                    'Signed in to DontCode',
                    'You can close this tab and go back to the terminal.'
                )
                settle?.done(got)
            }
            stop()
        })
        const timer = setTimeout(() => {
            settle?.fail(
                new Error('No sign-in came back within 10 minutes. Run the command again.')
            )
            stop()
        }, waitMs)
        timer.unref()
        const stop = () => {
            clearTimeout(timer)
            server.close()
        }
        server.on('error', failed)
        server.listen(0, '127.0.0.1', () => {
            const address = server.address()
            const port = typeof address === 'object' && address ? address.port : 0
            ready({ redirectUri: `http://127.0.0.1:${port}${CALLBACK_PATH}`, code, close: stop })
        })
    })
}

async function tokens(
    endpoints: Endpoints,
    form: Record<string, string>,
    fetchFn: Fetch
): Promise<{ accessToken: string; refreshToken: string; expiresAt: number } | null> {
    const res = await fetchFn(endpoints.token_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(form).toString(),
    })
    const body = await json(res)
    const accessToken = text(body.access_token)
    if (!res.ok || !accessToken) return null
    const seconds = typeof body.expires_in === 'number' ? body.expires_in : 3600
    return {
        accessToken,
        refreshToken: text(body.refresh_token) || form.refresh_token || '',
        expiresAt: Date.now() + seconds * 1000,
    }
}

export interface SignInDeps {
    site: string
    dir: string
    fetch: Fetch
    /** Opens an address in the person's browser; the address is said too, for when it cannot. */
    open: (url: string) => void
    say: (line: string) => void
    waitMs?: number
}

/** Signs in through the browser, and keeps it. */
export async function signIn(deps: SignInDeps): Promise<Kept> {
    const endpoints = await endpointsOf(deps.site, deps.fetch)
    const clientId = await registerClient(endpoints, deps.fetch)
    const { verifier, challenge } = pkce()
    const state = base64url(randomBytes(16))
    const listening = await listenForCode(state, endpoints.issuer, deps.waitMs)
    try {
        const url = authorizeUrl(endpoints, {
            clientId,
            redirectUri: listening.redirectUri,
            challenge,
            state,
            site: deps.site,
        })
        deps.say(`Sign in to DontCode in your browser. If it does not open, go to:\n  ${url}`)
        deps.open(url)
        const code = await listening.code
        const got = await tokens(
            endpoints,
            {
                grant_type: 'authorization_code',
                code,
                redirect_uri: listening.redirectUri,
                client_id: clientId,
                code_verifier: verifier,
            },
            deps.fetch
        )
        if (!got) throw new Error('DontCode did not finish the sign-in. Run the command again.')
        const kept: Kept = { site: new URL(deps.site).origin, clientId, ...got }
        await keep(deps.dir, kept)
        return kept
    } finally {
        listening.close()
    }
}

/** A kept sign-in renewed by its refresh token, and kept again; null when DontCode refuses it. */
export async function renew(kept: Kept, deps: SignInDeps): Promise<Kept | null> {
    const endpoints = await endpointsOf(deps.site, deps.fetch)
    const got = await tokens(
        endpoints,
        { grant_type: 'refresh_token', refresh_token: kept.refreshToken, client_id: kept.clientId },
        deps.fetch
    )
    if (!got) return null
    const renewed = { ...kept, ...got }
    await keep(deps.dir, renewed)
    return renewed
}

/**
 * A working sign-in: the one kept here while it lasts, renewed when it has ended, and only when
 * neither works a new one through the browser. `fresh` renews even one that looks current (the
 * server said it had ended).
 */
export async function signedIn(deps: SignInDeps, fresh = false): Promise<Kept> {
    const kept = await readKept(deps.dir)
    const site = new URL(deps.site).origin
    if (kept && kept.site === site) {
        if (!fresh && kept.expiresAt - EARLY_MS > Date.now()) return kept
        const renewed = await renew(kept, deps).catch(() => null)
        if (renewed) return renewed
    }
    return signIn(deps)
}

/** Ends the sign-in kept here: DontCode revokes it, and this computer forgets it. */
export async function signOut(deps: Pick<SignInDeps, 'site' | 'dir' | 'fetch'>): Promise<boolean> {
    const kept = await readKept(deps.dir)
    if (!kept) return false
    try {
        const endpoints = await endpointsOf(kept.site, deps.fetch)
        if (endpoints.revocation_endpoint) {
            for (const token of [kept.refreshToken, kept.accessToken]) {
                await deps.fetch(endpoints.revocation_endpoint, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: new URLSearchParams({ token, client_id: kept.clientId }).toString(),
                })
            }
        }
    } catch {
        // Forgotten here either way; DontCode's Connections can end it too
    }
    await forget(deps.dir)
    return true
}
