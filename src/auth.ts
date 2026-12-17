import { readSessionToken } from './cookies'
import { Transport } from './http'
import { OAuthApi } from './oauth'
import {
    SessionVerifier,
    decodeAccessToken,
    type DecodedSession,
    type GetSessionInput,
    type SessionOptions,
    type SessionResult,
} from './session'
import type {
    AccountDeletionRequestResult,
    BotCheckConfig,
    DeleteAccountInput,
    ForgotPasswordInput,
    LoginInput,
    LoginResult,
    LogoutResult,
    MeResult,
    MfaChallengeInput,
    MfaDisableInput,
    MfaEnrollConfirmInput,
    MfaEnrollResult,
    ResetPasswordInput,
    SignupFormConfig,
    SignupInput,
    SignupResult,
    SimpleResult,
    VerifyEmailInput,
} from './types'
import type { ForVisitor } from './visitor'

const AUTH_BASE = '/api/v1/auth'

/**
 * Which of your forms show the bot check. The platform asks for a check only
 * from an app that says it can show one, so leave it off until your forms
 * draw the widget (`renderBotCheck` from `dontcode/browser`) and send its
 * token: an app that announces it and never draws one locks people out.
 *
 *   true            sign-in, sign-up and password reset show it
 *   { mfa: true }   ...and the MFA challenge form too
 */
export type BotCheckOption = boolean | { mfa?: boolean }

/** The header the auth service reads (twin of auth-service lib/auth/client-capabilities.ts). */
const CAPABILITY_HEADER = 'X-DontCode-Auth-Capabilities'

function capabilityHeaders(botCheck: BotCheckOption | undefined, mfaForm: boolean) {
    if (!botCheck) return undefined
    const mfa = typeof botCheck === 'object' && botCheck.mfa === true
    if (mfaForm) return mfa ? { [CAPABILITY_HEADER]: 'mfa-captcha' } : undefined
    return { [CAPABILITY_HEADER]: mfa ? 'captcha,mfa-captcha' : 'captcha' }
}

/** Shape of `GET /api/v1/info`: validates the credential and reports what it
 *  can do. A project API key is the one credential, with full access, so it
 *  names no role or person. */
export interface InfoResult {
    project: { id: string; name: string | null }
    credential: {
        type: 'api_key'
        role: null
        user_id: null
    }
    capabilities: Record<string, boolean>
}

/**
 * MFA is per-user and opt-in. `enroll`/`enrollConfirm`/`disable` act as the
 * signed-in user, so they need the end-user access token. `challenge` does
 * not; it completes a login that returned `mfa_required`, exchanging the
 * short-lived challenge token for real session tokens.
 */
export class MfaApi {
    constructor(
        private readonly transport: Transport,
        private readonly botCheck?: BotCheckOption
    ) {}

    /** Complete an MFA login. Pass the `challenge_token` from `login`, plus
     *  either the authenticator `code` or a `recoveryCode`. */
    challenge(input: MfaChallengeInput): Promise<LoginResult> {
        return this.transport.json<LoginResult>(
            `${AUTH_BASE}/mfa/challenge`,
            {
                challenge_token: input.challengeToken,
                code: input.code,
                recovery_code: input.recoveryCode,
                ...(input.captchaToken ? { captcha_token: input.captchaToken } : {}),
            },
            { request: input.request, headers: capabilityHeaders(this.botCheck, true) }
        )
    }

    /** Begin enrollment. Render the returned `otpauth_url` as a QR code.
     *  Enrollment stays pending until `enrollConfirm`. */
    enroll(input: { accessToken: string } & ForVisitor): Promise<MfaEnrollResult> {
        return this.transport.json<MfaEnrollResult>(
            `${AUTH_BASE}/mfa/enroll`,
            {},
            { accessToken: input.accessToken, request: input.request }
        )
    }

    /** Confirm enrollment with the first authenticator code. The returned
     *  `recovery_codes` are shown once and never again. */
    enrollConfirm(input: MfaEnrollConfirmInput): Promise<SimpleResult> {
        return this.transport.json<SimpleResult>(
            `${AUTH_BASE}/mfa/enroll/confirm`,
            { code: input.code },
            { accessToken: input.accessToken, request: input.request }
        )
    }

    /** Turn MFA off. Proves possession of the second factor via `code` or
     *  `recoveryCode`. */
    disable(input: MfaDisableInput): Promise<SimpleResult> {
        return this.transport.json<SimpleResult>(
            `${AUTH_BASE}/mfa/disable`,
            { code: input.code, recovery_code: input.recoveryCode },
            { accessToken: input.accessToken, request: input.request }
        )
    }
}

/**
 * Fronts DontCode Auth with the same shapes as the gateway. Two behaviours are
 * project settings (not API flags) and your code must handle both states:
 * email verification (signup may not return tokens) and MFA (login may be two
 * steps). Branch on the resolved value; never assume one round-trip.
 *
 * Pass `request` (the request your server is answering) on every call made
 * for a visitor, so the platform's per-visitor sign-in limits count that
 * visitor rather than your server (see `visitorHeaders`).
 */
export class AuthApi {
    readonly mfa: MfaApi
    /** Social sign-in: Kakao, Google, GitHub and Apple, as the owner turned them on. */
    readonly oauth: OAuthApi
    private readonly sessions: SessionVerifier

    constructor(
        private readonly transport: Transport,
        sessionOptions?: SessionOptions,
        private readonly botCheck?: BotCheckOption
    ) {
        this.mfa = new MfaApi(transport, botCheck)
        this.oauth = new OAuthApi(transport)
        this.sessions = new SessionVerifier(this, sessionOptions)
    }

    /** The options a form's call carries: its visitor, and what your forms can show. */
    private formCall(input: ForVisitor) {
        return { request: input.request, headers: capabilityHeaders(this.botCheck, false) }
    }

    /**
     * What the browser needs to draw the bot check, and which forms it covers
     * while the owner's Bot Protection is on. Draw it on those forms, and on
     * any form whose call failed with `err.captchaRequired` (the platform can
     * ask for one on its own while an app is under attack).
     */
    captchaConfig(): Promise<BotCheckConfig> {
        return this.transport.get<BotCheckConfig>(`${AUTH_BASE}/captcha/config`)
    }

    /** What your sign-up form shows beyond its fields: the promotional consent line. */
    signupForm(): Promise<SignupFormConfig> {
        return this.transport.get<SignupFormConfig>(`${AUTH_BASE}/signup/form`)
    }

    /** Create an account. If the project requires email verification the
     *  response has `verification_required: true` and NO tokens; collect a
     *  code and call `verifyEmail`, then `login`.
     *
     *  The platform checks the address first. One that cannot receive mail or
     *  is a throwaway inbox fails with 400 `UndeliverableEmailException`; a
     *  likely typo of a working domain (gmai.com) pauses with 422
     *  `EmailTypoSuspected`. Both may carry `err.didYouMean`: offer it, and to
     *  keep a paused address as typed, call again with `acceptAsTyped: true`. */
    signup(input: SignupInput): Promise<SignupResult> {
        return this.transport.json<SignupResult>(
            `${AUTH_BASE}/signup`,
            {
                email: input.email,
                password: input.password,
                name: input.name,
                role: input.role,
                ...(input.acceptAsTyped === true ? { accept_as_typed: true } : {}),
                ...(input.promotionsOptIn === true ? { promotions_opt_in: true } : {}),
                ...(input.captchaToken ? { captcha_token: input.captchaToken } : {}),
            },
            this.formCall(input)
        )
    }

    /** Authenticate. Branch on `mfa_required`: when true you hold only a
     *  challenge (finish via `mfa.challenge`); otherwise `tokens` is your
     *  session. A 403 `EmailNotVerified` means the email step isn't done. */
    login(input: LoginInput): Promise<LoginResult> {
        return this.transport.json<LoginResult>(
            `${AUTH_BASE}/login`,
            {
                email: input.email,
                password: input.password,
                ...(input.captchaToken ? { captcha_token: input.captchaToken } : {}),
            },
            this.formCall(input)
        )
    }

    /** Validate the API key and report the project and which capabilities the
     *  key grants (all of them). */
    info(): Promise<InfoResult> {
        return this.transport.get<InfoResult>('/api/v1/info')
    }

    /** Resolve the signed-in user from their access token, or `{ user: null }`.
     *  This is a network round-trip; for a per-navigation guard prefer
     *  `getSession`, which can answer offline and caches verified results. */
    me(input: { accessToken: string; timeoutMs?: number } & ForVisitor): Promise<MeResult> {
        return this.transport.json<MeResult>(
            `${AUTH_BASE}/me`,
            {},
            { accessToken: input.accessToken, timeoutMs: input.timeoutMs, request: input.request }
        )
    }

    /**
     * Sign the person out: the platform ends this one sign-in, so a copy of the
     * token stops working too, and their other devices stay signed in. Clear
     * your own cookie whatever this answers: a 503 means the sign-in could not
     * be ended right now, and the token then lasts until it expires. This
     * client's `getSession` forgets the token either way.
     */
    async logout(input: { accessToken: string } & ForVisitor): Promise<LogoutResult> {
        try {
            return await this.transport.json<LogoutResult>(
                `${AUTH_BASE}/logout`,
                {},
                { accessToken: input.accessToken, request: input.request }
            )
        } finally {
            this.sessions.forget(input.accessToken)
        }
    }

    /**
     * Resolve an access token into a session for a route guard, the one call
     * that replaces "hit `me` on every navigation". Two modes:
     *
     *   - `'optimistic'` (default): decode the token locally and trust its
     *     claims. Zero network, zero stall. The right default for gating page
     *     loads. It does NOT verify the signature and will not notice a
     *     server-side revocation until the token's own `exp`.
     *   - `'verified'`: confirm against the gateway's `me`, cached for a short
     *     TTL with a hard timeout. Use it before sensitive actions. On a
     *     timeout/outage it returns `status: 'unavailable'` with the optimistic
     *     user, so you choose whether to fail open rather than the SDK guessing.
     *
     * See the BYOC docs ("Sessions") for the full reasoning and best practices.
     */
    getSession(input: GetSessionInput): Promise<SessionResult> {
        return this.sessions.getSession(input)
    }

    /** Read the access token from a `Cookie` request header and resolve it, in
     *  one call. `name` defaults to `dc_access_token`. Returns the anonymous
     *  session when no cookie is present. */
    sessionFromCookies(
        cookieHeader: string | null | undefined,
        options: { mode?: GetSessionInput['mode']; cookieName?: string } & ForVisitor = {}
    ): Promise<SessionResult> {
        const token = readSessionToken(cookieHeader, options.cookieName)
        if (!token) return Promise.resolve({ status: 'anonymous', user: null, verified: false })
        return this.sessions.getSession({
            accessToken: token,
            mode: options.mode,
            request: options.request,
        })
    }

    /** Decode an access token's claims locally without a network call or any
     *  signature check. Convenience re-export of `decodeAccessToken`. */
    decodeToken(token: string): DecodedSession | null {
        return decodeAccessToken(token)
    }

    /** Confirm the 6-digit code emailed at signup. */
    verifyEmail(input: VerifyEmailInput): Promise<SimpleResult> {
        return this.transport.json<SimpleResult>(
            `${AUTH_BASE}/verify-email`,
            { code: input.code, email: input.email },
            { request: input.request }
        )
    }

    forgotPassword(input: ForgotPasswordInput): Promise<SimpleResult> {
        return this.transport.json<SimpleResult>(
            `${AUTH_BASE}/forgot-password`,
            {
                email: input.email,
                ...(input.captchaToken ? { captcha_token: input.captchaToken } : {}),
            },
            this.formCall(input)
        )
    }

    resetPassword(input: ResetPasswordInput): Promise<SimpleResult> {
        return this.transport.json<SimpleResult>(
            `${AUTH_BASE}/reset-password`,
            {
                code: input.code,
                password: input.password,
                email: input.email,
                ...(input.captchaToken ? { captcha_token: input.captchaToken } : {}),
            },
            this.formCall(input)
        )
    }

    /**
     * Self-serve account deletion, step one: email the signed-in person a
     * 6-digit code. The address is the account's own; nothing in the call
     * chooses it. Three requests an hour per account.
     */
    requestAccountDeletion(
        input: { accessToken: string } & ForVisitor
    ): Promise<AccountDeletionRequestResult> {
        return this.transport.json<AccountDeletionRequestResult>(
            `${AUTH_BASE}/account/delete/request`,
            {},
            { accessToken: input.accessToken, request: input.request }
        )
    }

    /**
     * Step two: the code confirms it. The platform removes the person's
     * identity and revokes every session of theirs; the rows your own tables
     * hold for them are yours to delete, before this call. A wrong code
     * answers `code_wrong` (five guesses), a stale one `code_expired`.
     */
    deleteAccount(input: DeleteAccountInput): Promise<SimpleResult> {
        return this.transport.json<SimpleResult>(
            `${AUTH_BASE}/account/delete`,
            { code: input.code },
            { accessToken: input.accessToken, request: input.request }
        )
    }
}
