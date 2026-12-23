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
 * Which of your forms show the bot check: `true` for sign-in, sign-up and reset, checked every time; `{ mfa: true }`
 * adds MFA. Leave off until your forms draw it, or people get locked out.
 */
export type BotCheckOption = boolean | { mfa?: boolean }

/** The header the auth service reads (twin of auth-service lib/auth/client-capabilities.ts). */
const CAPABILITY_HEADER = 'X-DontCode-Auth-Capabilities'

function capabilityHeaders(botCheck: BotCheckOption | undefined, mfaForm: boolean) {
    if (!botCheck) return undefined
    const mfa = typeof botCheck === 'object' && botCheck.mfa === true
    if (mfaForm) return mfa ? { [CAPABILITY_HEADER]: 'mfa-captcha' } : undefined
    const forms = 'captcha,captcha-always'
    return { [CAPABILITY_HEADER]: mfa ? `${forms},mfa-captcha` : forms }
}

/**
 * `GET /api/v1/info`: validates the credential. A project API key has full access, so it names no
 * role or person.
 */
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
 * MFA is per-user and opt-in. `enroll`, `enrollConfirm` and `disable` need the user's access token;
 * `challenge` completes a `mfa_required` login.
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
 * DontCode Auth. Handle both settings: email verification (signup may return no tokens) and MFA
 * (two-step login). Pass `request` on visitor calls so sign-in limits count the visitor, not your
 * server.
 */
export class AuthApi {
    readonly mfa: MfaApi
    /** Social and company sign-in: Kakao, Google, GitHub, Apple, Microsoft or a company's own, as the owner turned them on. */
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
     * What the browser needs to draw the bot check; draw it on covered forms and any call failing
     * with `err.captchaRequired`.
     */
    captchaConfig(): Promise<BotCheckConfig> {
        return this.transport.get<BotCheckConfig>(`${AUTH_BASE}/captcha/config`, {
            headers: capabilityHeaders(this.botCheck, false),
        })
    }

    /** What your sign-up form shows beyond its fields: the promotional consent line. */
    signupForm(): Promise<SignupFormConfig> {
        return this.transport.get<SignupFormConfig>(`${AUTH_BASE}/signup/form`)
    }

    /**
     * Create an account; with verification on, no tokens: call `verifyEmail`, then `login`. Bad
     * addresses fail 400 `UndeliverableEmailException`; likely typos 422 `EmailTypoSuspected`
     * (retry with `acceptAsTyped: true`).
     */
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

    /**
     * Authenticate. When `mfa_required` you hold only a challenge (finish with `mfa.challenge`).
     * 403 `EmailNotVerified` means verify the email first.
     */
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

    /**
     * The signed-in user for an access token, or `{ user: null }`. A network call; per-navigation
     * guards should use `getSession`.
     */
    me(input: { accessToken: string; timeoutMs?: number } & ForVisitor): Promise<MeResult> {
        return this.transport.json<MeResult>(
            `${AUTH_BASE}/me`,
            {},
            { accessToken: input.accessToken, timeoutMs: input.timeoutMs, request: input.request }
        )
    }

    /**
     * Ends this sign-in only. Clear your cookie whatever it answers; on a 503 the token lasts until
     * it expires.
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
     * Session for a route guard. 'optimistic' (default) trusts the unverified token and misses
     * revocation until `exp`. Use 'verified' before sensitive actions; on outage it returns
     * 'unavailable' and you decide.
     */
    getSession(input: GetSessionInput): Promise<SessionResult> {
        return this.sessions.getSession(input)
    }

    /** `getSession` from a `Cookie` header; `name` defaults to `dc_access_token`. */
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
     * Account deletion step one: emails the account's own address a 6-digit code. Three requests an
     * hour per account.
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
     * Step two: removes the identity and revokes all sessions. Delete your own rows first.
     * `code_wrong` (five guesses) or `code_expired`.
     */
    deleteAccount(input: DeleteAccountInput): Promise<SimpleResult> {
        return this.transport.json<SimpleResult>(
            `${AUTH_BASE}/account/delete`,
            { code: input.code },
            { accessToken: input.accessToken, request: input.request }
        )
    }
}
