import type { Transport } from './http'
import type {
    OAuthAuthorizeInput,
    OAuthAuthorizeResult,
    OAuthCallbackInput,
    OAuthCallbackResult,
    OAuthProvider,
    OAuthProviderName,
} from './types'

const AUTH_BASE = '/api/v1/auth'

/** Twin of @dontcode/auth src/server/oauth.ts PROVIDER_PRESETS: change both together. */
const PROVIDER_PRESETS: Record<
    Exclude<OAuthProviderName, 'company'>,
    { authorizeUrl: string; scopes: string[]; extraParams?: Record<string, string> }
> = {
    kakao: {
        authorizeUrl: 'https://kauth.kakao.com/oauth/authorize',
        scopes: ['profile_nickname', 'account_email'],
    },
    google: {
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        scopes: ['openid', 'email', 'profile'],
        extraParams: { access_type: 'offline', prompt: 'consent' },
    },
    github: {
        // user:email lets the auth service pick the primary verified address
        // even when the person keeps their public email private.
        authorizeUrl: 'https://github.com/login/oauth/authorize',
        scopes: ['user:email'],
    },
    apple: {
        // Apple sends the name and email only with a form POST to the callback.
        authorizeUrl: 'https://appleid.apple.com/auth/authorize',
        scopes: ['name', 'email'],
        extraParams: { response_mode: 'form_post' },
    },
    microsoft: {
        authorizeUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
        scopes: ['openid', 'profile', 'email'],
        extraParams: { prompt: 'select_account' },
    },
}

/** Signed in to by OpenID Connect: the auth service refuses them without a PKCE verifier. */
const PKCE_PROVIDERS: ReadonlySet<string> = new Set(['microsoft', 'company'])

function presetFor(provider: OAuthProvider) {
    if (provider.name !== 'company') return PROVIDER_PRESETS[provider.name]
    return {
        authorizeUrl: provider.authorizeUrl ?? '',
        scopes: ['openid', 'profile', 'email'],
        extraParams: undefined,
    }
}

function base64Url(bytes: Uint8Array): string {
    let binary = ''
    for (const byte of bytes) binary += String.fromCharCode(byte)
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** How long the provider list is kept per client: the owner's switch lands within it. */
const PROVIDERS_TTL_MS = 60_000

/** A random state: 32 bytes, URL-safe, from the platform's crypto (Node 18+, browsers, edge). */
function randomState(): string {
    const bytes = new Uint8Array(32)
    globalThis.crypto.getRandomValues(bytes)
    return base64Url(bytes)
}

/** The challenge is also the nonce: the auth service checks the id_token against the verifier. */
async function pkceParams(verifier: string): Promise<Record<string, string>> {
    const digest = await globalThis.crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(verifier)
    )
    const challenge = base64Url(new Uint8Array(digest))
    return { code_challenge: challenge, code_challenge_method: 'S256', nonce: challenge }
}

/**
 * Social sign-in with the owner's provider apps: `providers()`, then `authorizeUrl` keeping `state`
 * in a cookie (`serializeOAuthStateCookie`), then check it (`oauthStateMatches`) before `callback`.
 */
export class OAuthApi {
    private cached?: { at: number; providers: OAuthProvider[] }

    constructor(private readonly transport: Transport) {}

    /** The PKCE verifier, made from the state and your API key, so there is nothing more to keep. */
    private verifierFor(state: string): Promise<string> {
        return this.transport.sign(`oauth-verifier:${state}`)
    }

    /** The social sign-ins the owner turned on, with their public client IDs. */
    async providers(): Promise<OAuthProvider[]> {
        if (this.cached && Date.now() - this.cached.at < PROVIDERS_TTL_MS) {
            return this.cached.providers
        }
        const { providers } = await this.transport.get<{ providers?: OAuthProvider[] }>(
            `${AUTH_BASE}/oauth/providers`
        )
        const list = (providers ?? []).filter(
            (p): p is OAuthProvider =>
                !!p &&
                typeof p.clientId === 'string' &&
                (p.name in PROVIDER_PRESETS ||
                    (p.name === 'company' && !!p.authorizeUrl?.startsWith('https://')))
        )
        this.cached = { at: Date.now(), providers: list }
        return list
    }

    /** The provider's authorize URL; throws when the owner has not turned that provider on. */
    async authorizeUrl(input: OAuthAuthorizeInput): Promise<OAuthAuthorizeResult> {
        if (input.provider !== 'company' && !PROVIDER_PRESETS[input.provider])
            throw new Error(`Unknown sign-in provider "${input.provider}"`)
        const provider = (await this.providers()).find((p) => p.name === input.provider)
        if (!provider) {
            throw new Error(
                `${input.provider} sign-in is not turned on for this project (Users > Sign-in settings)`
            )
        }
        const preset = presetFor(provider)
        const state = input.state ?? randomState()
        const url = new URL(preset.authorizeUrl)
        const params = new URLSearchParams({
            client_id: provider.clientId,
            redirect_uri: input.redirectUri,
            response_type: 'code',
            state,
            ...(preset.scopes.length > 0 ? { scope: preset.scopes.join(' ') } : {}),
            ...preset.extraParams,
            ...(PKCE_PROVIDERS.has(input.provider)
                ? await pkceParams(await this.verifierFor(state))
                : {}),
        })
        params.forEach((value, key) => url.searchParams.set(key, value))
        return {
            url: url.toString(),
            state,
            formPost: preset.extraParams?.response_mode === 'form_post',
        }
    }

    /**
     * Finish the sign-in, answering as `login` does (`tokens` or `mfa_required`). Check the state
     * before calling this.
     */
    async callback(input: OAuthCallbackInput): Promise<OAuthCallbackResult> {
        const pkce = PKCE_PROVIDERS.has(input.provider)
        if (pkce && !input.state) {
            throw new Error(`${input.provider} sign-in needs the state you kept: pass \`state\``)
        }
        return this.transport.json<OAuthCallbackResult>(
            `${AUTH_BASE}/oauth/callback`,
            {
                provider: input.provider,
                code: input.code,
                redirect_uri: input.redirectUri,
                ...(input.role ? { role: input.role } : {}),
                ...(input.appleUser ? { user: input.appleUser } : {}),
                ...(pkce && input.state
                    ? { code_verifier: await this.verifierFor(input.state) }
                    : {}),
            },
            { request: input.request }
        )
    }
}
