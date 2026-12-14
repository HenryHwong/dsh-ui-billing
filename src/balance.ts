/**
 * Host-half balance read for the billing widget: authorizes the read through
 * the harness's DeepSeek request-authentication seam, calls the provider
 * account balance endpoint, and normalizes failures to `LlmError`. The node
 * half of this package serves the result over the `/api/billing.balance`
 * endpoint.
 *
 * @module @huanghanheng/dsh-ui-billing/balance
 */

import type { Context } from '@deepseek-ai/cordis'
import { getOrCreateAnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import {
  attributionHeaders, isQuotaExceededError, LlmError, QUOTA_EXCEEDED_CODE,
} from '@deepseek-ai/dsh-llm'
import type { BuiltinLlmFailureCode } from '@deepseek-ai/dsh-llm'
import { authorizeBalanceRead } from './seams/auth.ts'

/** Error envelope of a non-2xx provider response. */
interface WireError {
  error?: {
    code?: string
    type?: string
    message?: string
  }
}

/** Wire payload of the DeepSeek balance endpoint. */
export interface WireBalance {
  is_available?: boolean
  balance_infos?: {
    currency?: string
    total_balance?: string
    granted_balance?: string
    topped_up_balance?: string
  }[]
}

/** Normalized provider account balance. */
export interface ProviderBalance {
  provider: string
  currency: string
  totalBalance: number
  grantedBalance?: number
  toppedUpBalance?: number
}

/** One balance read's HTTP facts. */
export interface BalanceRequest {
  provider: string
  endpoint: string
  headers: Readonly<Record<string, string>>
  userId: string
}

/**
 * Resolve the balance endpoint facts for the DeepSeek provider route. The
 * authentication service owns the deployment and credential, so a changed
 * base URL, key reference, or mounted credential reaches the very next read.
 * @param ctx - registrant context carrying the DeepSeek authentication service.
 * @param provider - the provider route label reported with the balance.
 * @returns the request facts; rejects with the authorization failure class when no key resolves.
 */
export async function resolveBalanceRequest(ctx: Context, provider: string): Promise<BalanceRequest> {
  const result = await authorizeBalanceRead(ctx)
  if (!result.ok) {
    throw new LlmError(result.failure.message, result.failure.code === 'INVALID_CREDENTIAL'
      ? 'INVALID_CREDENTIAL'
      : 'MISSING_CREDENTIAL', { cause: result.failure.cause })
  }
  return {
    provider,
    endpoint: result.authorization.endpoint,
    headers: result.authorization.headers,
    userId: String(getOrCreateAnonymousUserId()),
  }
}

/** Map a non-2xx balance response status and body to a harness error code (the adapter's own mapping is not package-exported). */
function balanceHttpErrorCode(status: number, error?: WireError['error']): BuiltinLlmFailureCode {
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 413) return 'INVALID_REQUEST'
  const detail = [error?.code, error?.type, error?.message].filter(Boolean).join(' ')
  if (isQuotaExceededError(detail)) return QUOTA_EXCEEDED_CODE
  if (status === 429) return 'RATE_LIMIT'
  if (status === 400) return 'INVALID_REQUEST'
  if (status >= 500) return 'SERVER'
  return `HTTP_${status}`
}

/** Map a non-2xx provider response to a normalized LlmError; a malformed error body never masks the status. */
async function balanceHttpError(response: Response): Promise<LlmError> {
  let message = `DeepSeek API error (HTTP ${response.status})`
  let providerError: WireError['error']
  try {
    const parsed = await response.json() as WireError
    providerError = parsed.error
    if (providerError?.message) message = providerError.message
  } catch {
    // Only swallow error-body parsing: the status still identifies the failure.
  }
  return new LlmError(message, balanceHttpErrorCode(response.status, providerError), { status: response.status })
}

/**
 * Read the provider account balance over HTTP.
 * @param request - resolved endpoint facts.
 * @param signal - optional caller cancellation; an aborted read rethrows the abort.
 * @returns the normalized balance.
 */
export async function fetchBalance(request: BalanceRequest, signal?: AbortSignal): Promise<ProviderBalance> {
  let response: Response
  try {
    response = await fetch(request.endpoint, {
      method: 'GET',
      headers: {
        ...request.headers,
        accept: 'application/json',
        ...attributionHeaders(),
        'x-deepseek-harness-user-id': request.userId,
      },
      ...(signal === undefined ? {} : { signal }),
    })
  } catch (error: unknown) {
    if (signal?.aborted) throw error
    throw new LlmError(
      `DeepSeek balance request to ${request.endpoint} failed`,
      'TRANSPORT',
      { cause: error },
    )
  }
  if (!response.ok) throw await balanceHttpError(response)
  let parsed: WireBalance
  try {
    parsed = await response.json() as WireBalance
  } catch {
    throw new LlmError('DeepSeek balance endpoint returned an unparseable body', 'EMPTY_RESPONSE')
  }
  const info = parsed.balance_infos?.[0]
  if (info === undefined || typeof info.currency !== 'string' || info.currency.length === 0) {
    throw new LlmError('DeepSeek balance endpoint returned no balance entry', 'EMPTY_RESPONSE')
  }
  const totalBalance = Number(info.total_balance)
  if (!Number.isFinite(totalBalance)) {
    throw new LlmError('DeepSeek balance endpoint returned a non-numeric total', 'EMPTY_RESPONSE')
  }
  const portion = (value: string | undefined): number | undefined => {
    const parsedValue = value === undefined ? undefined : Number(value)
    return parsedValue !== undefined && Number.isFinite(parsedValue) ? parsedValue : undefined
  }
  const grantedBalance = portion(info.granted_balance)
  const toppedUpBalance = portion(info.topped_up_balance)
  return {
    provider: request.provider,
    currency: info.currency,
    totalBalance,
    ...(grantedBalance === undefined ? {} : { grantedBalance }),
    ...(toppedUpBalance === undefined ? {} : { toppedUpBalance }),
  }
}
