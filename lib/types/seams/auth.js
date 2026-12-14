/**
 * Host-side seam over the DeepSeek request-authentication service: the only
 * module naming how this plugin obtains the endpoint and credential headers of
 * one account-balance read, so an authentication-side change stays a
 * single-file edit.
 *
 * @module @huanghanheng/dsh-ui-billing/seams/auth
 */
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { DeepSeekAuthError } from '@deepseek-ai/dsh-deepseek-auth';
/** Path of the account-balance endpoint on the deployment's platform root. */
const USER_BALANCE_PATH = '/user/balance';
/** Credential reference the official API key is stored under when a route configures none. */
const DEFAULT_KEY_REF = credentialRef('DEEPSEEK_API_KEY');
/** The API-key candidate of one request, when its deployment resolves. */
function apiKeyCandidate(auth, request) {
    return auth.candidates(request)
        .find((candidate) => !('unresolved' in candidate) && candidate.kind === 'api-key');
}
/**
 * Authorize one account-balance read through the DeepSeek authentication
 * service. The API key is the only credential the platform balance endpoint
 * accepts, so the request never offers the account sign-in.
 * @param ctx - context carrying the DeepSeek authentication service.
 * @param signal - optional caller cancellation for the credential lookup.
 * @returns the endpoint and headers, or the failure to report.
 */
export async function authorizeBalanceRead(ctx, signal) {
    const auth = ctx.get('deepseekAuth');
    if (auth === undefined) {
        return {
            ok: false,
            failure: {
                code: 'UNRESOLVED_CONNECTION',
                message: 'ui-billing: the DeepSeek request-authentication service is not mounted in this composition',
            },
        };
    }
    const request = {
        consumer: 'ui-billing',
        accepts: ['api-key'],
        billing: 'api-key',
        destination: { path: USER_BALANCE_PATH },
    };
    const reference = apiKeyCandidate(auth, request)?.reference ?? DEFAULT_KEY_REF;
    try {
        const authorization = await auth.authorize(request, signal);
        if (authorization === undefined) {
            return {
                ok: false,
                failure: {
                    code: 'MISSING_CREDENTIAL',
                    message: `ui-billing: no API key for the DeepSeek account; store ${reference} through the credentials`
                        + ` service (the web Models page writes it), or export ${reference} in the launching environment`,
                },
            };
        }
        return { ok: true, authorization: { endpoint: authorization.endpoint, headers: authorization.headers } };
    }
    catch (error) {
        if (error instanceof DeepSeekAuthError) {
            return {
                ok: false,
                failure: {
                    code: error.code === 'INVALID_CREDENTIAL' ? 'INVALID_CREDENTIAL' : 'UNRESOLVED_CONNECTION',
                    message: `ui-billing: ${error.message}`,
                    cause: error,
                },
            };
        }
        throw error;
    }
}
//# sourceMappingURL=auth.js.map