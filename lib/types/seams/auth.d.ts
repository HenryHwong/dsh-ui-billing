/**
 * Host-side seam over the DeepSeek request-authentication service: the only
 * module naming how this plugin obtains the endpoint and credential headers of
 * one account-balance read, so an authentication-side change stays a
 * single-file edit.
 *
 * @module @huanghanheng/dsh-ui-billing/seams/auth
 */
import type { Context } from '@deepseek-ai/cordis';
/** One authentication failure the balance endpoint maps to a transport status. */
export interface BalanceAuthFailure {
    /** Failure class the balance endpoint reports. */
    readonly code: 'MISSING_CREDENTIAL' | 'INVALID_CREDENTIAL' | 'UNRESOLVED_CONNECTION';
    /** Human-readable diagnosis naming where to fix the credential. */
    readonly message: string;
    /** Underlying authentication failure, when one exists. */
    readonly cause?: unknown;
}
/** The request facts of one authorized balance read. */
export interface BalanceAuthorization {
    /** Absolute balance endpoint under the chosen deployment's origin. */
    readonly endpoint: string;
    /** Credential headers ready to send. */
    readonly headers: Readonly<Record<string, string>>;
}
/** Outcome of authorizing one balance read. */
export type BalanceAuthResult = {
    readonly ok: true;
    readonly authorization: BalanceAuthorization;
} | {
    readonly ok: false;
    readonly failure: BalanceAuthFailure;
};
/**
 * Authorize one account-balance read through the DeepSeek authentication
 * service. The API key is the only credential the platform balance endpoint
 * accepts, so the request never offers the account sign-in.
 * @param ctx - context carrying the DeepSeek authentication service.
 * @param signal - optional caller cancellation for the credential lookup.
 * @returns the endpoint and headers, or the failure to report.
 */
export declare function authorizeBalanceRead(ctx: Context, signal?: AbortSignal): Promise<BalanceAuthResult>;
//# sourceMappingURL=auth.d.ts.map