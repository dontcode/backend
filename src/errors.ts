import { isQuotaRefusal, type RateLimitStatus } from './rate-limit'

/**
 * Every failed request throws this, keeping the whole body: a timeout is 408 `Timeout`, a network
 * failure 0 `NetworkError`. "One more step" states like `mfa_required` are successes, not errors.
 */
export interface DontCodeErrorBody {
    error?: string
    /** Stable machine code, when the platform sends one. */
    code?: string
    /** Present on rate-limit refusals. Not every part of the platform answers
     *  one with a 429, so this flag can appear on other statuses too. */
    rate_limit?: boolean
    /** Seconds until the rate limit resets, on rate-limit refusals. */
    timeleft?: number
    /** Which budget was exhausted, on rate-limit refusals. */
    scope?: string
    /** The period of a plan's email limit that ran out (`daily` or
     *  `monthly`), on an email send refused for the plan's quota. */
    limit_kind?: string
    /** A corrected email address on a sign-up refusal
     *  (`UndeliverableEmailException`, `EmailTypoSuspected`). */
    did_you_mean?: string
    /** Set when the auth service asks for the bot check. */
    captcha_required?: boolean
    [key: string]: unknown
}

export class DontCodeError extends Error {
    /** HTTP status code of the failing response. */
    readonly status: number
    /** Stable machine code, when present (e.g. `EmailNotVerified`). */
    readonly code?: string
    /** The raw parsed response body. */
    readonly body: DontCodeErrorBody
    /** The rate-limit budget reported alongside this failure, when there was one. */
    readonly rateLimit?: RateLimitStatus

    constructor(status: number, body: DontCodeErrorBody, rateLimit?: RateLimitStatus) {
        const message =
            typeof body?.error === 'string' && body.error.length > 0
                ? body.error
                : `DontCode request failed with status ${status}`
        super(message)
        this.name = 'DontCodeError'
        this.status = status
        this.code = typeof body?.code === 'string' ? body.code : undefined
        this.body = body ?? {}
        if (rateLimit) this.rateLimit = rateLimit
    }

    /**
     * True when refused for spending a rate-limit budget, by status 429 or the body's `rate_limit`
     * flag. A used-up plan quota is not one: see `quotaExceeded`.
     */
    get rateLimited(): boolean {
        return !this.quotaExceeded && (this.status === 429 || this.body.rate_limit === true)
    }

    /**
     * True when the plan's quota for the period is used up (database, daily AI, or emails). Do not
     * retry: only a new period or a bigger plan clears it.
     */
    get quotaExceeded(): boolean {
        return isQuotaRefusal(this.status, this.body)
    }

    /**
     * Seconds to wait before retrying; `undefined` means unsaid, not that retrying now is fine.
     * Never set on a used-up quota.
     */
    get retryAfter(): number | undefined {
        if (this.quotaExceeded) return undefined
        if (this.rateLimit?.retryAfter !== undefined) return this.rateLimit.retryAfter
        const timeleft = this.body.timeleft
        return typeof timeleft === 'number' && Number.isFinite(timeleft) ? timeleft : undefined
    }

    /**
     * A corrected email address suggested on a sign-up refusal (e.g. `jane@gmail.com` for
     * `jane@gmai.com`).
     */
    get didYouMean(): string | undefined {
        return typeof this.body.did_you_mean === 'string' ? this.body.did_you_mean : undefined
    }

    /**
     * True when the auth service wants the bot check (`CaptchaRequired` or `CaptchaFailed`): show
     * or reset the widget and retry with its token.
     */
    get captchaRequired(): boolean {
        return this.body.captcha_required === true
    }

    /** Which budget was exhausted, when the responder named it. */
    get scope(): string | undefined {
        return typeof this.body.scope === 'string' ? this.body.scope : this.rateLimit?.namespace
    }
}

/** Cross-bundle-safe check; works even if two copies of the SDK are loaded. */
export function isDontCodeError(err: unknown): err is DontCodeError {
    if (err instanceof DontCodeError) return true
    return (
        typeof err === 'object' &&
        err !== null &&
        (err as { name?: unknown }).name === 'DontCodeError'
    )
}
