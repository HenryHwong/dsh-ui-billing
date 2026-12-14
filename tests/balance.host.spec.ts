/**
 * Host-half balance read: `fetchBalance` normalizes the provider endpoint
 * (success, HTTP errors, malformed bodies, transport failures, aborts), and
 * `resolveBalanceRequest` gathers the endpoint facts from the provider entry's
 * live configuration, the credential seam, and the launch environment.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { DeepSeekAuthError } from '@deepseek-ai/dsh-deepseek-auth'
import { LlmError, QUOTA_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import { fetchBalance, resolveBalanceRequest } from '../src/balance.ts'
import type { BalanceRequest } from '../src/balance.ts'

const request: BalanceRequest = {
  provider: 'deepseek-official',
  endpoint: 'https://api.deepseek.com/user/balance',
  headers: { authorization: 'Bearer sk-test' },
  userId: 'u-1',
}

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
  } as unknown as Response
}

describe('fetchBalance', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    fetchMock.mockReset()
  })

  it('reads and normalizes a full balance payload', async () => {
    fetchMock.mockResolvedValue(jsonResponse({
      is_available: true,
      balance_infos: [{
        currency: 'CNY',
        total_balance: '110.5',
        granted_balance: '10.5',
        topped_up_balance: '100',
      }],
    }))
    const balance = await fetchBalance(request)
    expect(balance).toEqual({
      provider: 'deepseek-official',
      currency: 'CNY',
      totalBalance: 110.5,
      grantedBalance: 10.5,
      toppedUpBalance: 100,
    })
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://api.deepseek.com/user/balance')
    expect(init.method).toBe('GET')
    expect(init.headers).toMatchObject({
      authorization: 'Bearer sk-test',
      'x-deepseek-harness-user-id': 'u-1',
      accept: 'application/json',
    })
  })

  it('omits absent granted and topped-up portions', async () => {
    fetchMock.mockResolvedValue(jsonResponse({
      balance_infos: [{ currency: 'CNY', total_balance: '7' }],
    }))
    const balance = await fetchBalance(request)
    expect(balance).toEqual({ provider: 'deepseek-official', currency: 'CNY', totalBalance: 7 })
  })

  it('maps an authenticated HTTP error with a provider message', async () => {
    fetchMock.mockResolvedValue(jsonResponse(
      { error: { message: 'bad key', code: 'invalid_api_key' } },
      false,
      401,
    ))
    const error = await fetchBalance(request).catch((e: unknown) => e) as LlmError
    expect(error).toBeInstanceOf(LlmError)
    expect(error.code).toBe('AUTH')
    expect(error.message).toBe('bad key')
    expect(error.failure.status).toBe(401)
  })

  it('maps a quota HTTP error to QUOTA_EXCEEDED', async () => {
    fetchMock.mockResolvedValue(jsonResponse(
      { error: { code: 'insufficient_quota' } },
      false,
      402,
    ))
    const error = await fetchBalance(request).catch((e: unknown) => e) as LlmError
    expect(error.code).toBe(QUOTA_EXCEEDED_CODE)
  })

  it('maps the remaining status families', async () => {
    const cases: Array<[number, string]> = [
      [413, 'INVALID_REQUEST'],
      [429, 'RATE_LIMIT'],
      [400, 'INVALID_REQUEST'],
      [418, 'HTTP_418'],
    ]
    for (const [status, code] of cases) {
      fetchMock.mockResolvedValue(jsonResponse({ error: { message: 'nope' } }, false, status))
      const error = await fetchBalance(request).catch((e: unknown) => e) as LlmError
      expect(error.code).toBe(code)
    }
  })

  it('keeps the status message when the error body is unparseable', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => { throw new SyntaxError('bad json') },
    } as unknown as Response)
    const error = await fetchBalance(request).catch((e: unknown) => e) as LlmError
    expect(error.code).toBe('SERVER')
    expect(error.message).toBe('DeepSeek API error (HTTP 500)')
  })

  it('rejects an unparseable success body', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => { throw new SyntaxError('bad json') },
    } as unknown as Response)
    const emptyError = await fetchBalance(request).catch((e: unknown) => e) as LlmError
    expect(emptyError.code).toBe('EMPTY_RESPONSE')
  })

  it('rejects a payload without a balance entry', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ is_available: false }))
    const error = await fetchBalance(request).catch((e: unknown) => e) as LlmError
    expect(error.code).toBe('EMPTY_RESPONSE')
    expect(error.message).toBe('DeepSeek balance endpoint returned no balance entry')
  })

  it('rejects a non-numeric total', async () => {
    fetchMock.mockResolvedValue(jsonResponse({
      balance_infos: [{ currency: 'CNY', total_balance: 'abc' }],
    }))
    const error = await fetchBalance(request).catch((e: unknown) => e) as LlmError
    expect(error.code).toBe('EMPTY_RESPONSE')
    expect(error.message).toBe('DeepSeek balance endpoint returned a non-numeric total')
  })

  it('wraps a transport failure and rethrows aborts', async () => {
    const transport = new TypeError('network down')
    fetchMock.mockRejectedValue(transport)
    const error = await fetchBalance(request).catch((e: unknown) => e) as LlmError
    expect(error.code).toBe('TRANSPORT')
    expect(error.cause).toBe(transport)

    const abortError = new DOMException('aborted', 'AbortError')
    fetchMock.mockRejectedValue(abortError)
    const controller = new AbortController()
    controller.abort()
    await expect(fetchBalance(request, controller.signal)).rejects.toBe(abortError)
  })
})

describe('resolveBalanceRequest', () => {
  function contextWith(auth: {
    candidates?: () => unknown[]
    authorize?: () => Promise<unknown>
  }): Context {
    const ctx = new Context()
    ctx.provide('deepseekAuth', {
      candidates: auth.candidates ?? (() => []),
      authorize: auth.authorize ?? (async () => undefined),
    } as never)
    return ctx
  }

  it('authorizes the read through the DeepSeek authentication service', async () => {
    const authorize = vi.fn(async () => ({
      kind: 'api-key',
      endpoint: 'https://api.deepseek.com/user/balance',
      headers: { authorization: 'Bearer sk-cred' },
      reference: credentialRef('DEEPSEEK_API_KEY'),
    }))
    const ctx = contextWith({ authorize })
    const resolved = await resolveBalanceRequest(ctx, 'deepseek-official')
    expect(resolved).toMatchObject({
      provider: 'deepseek-official',
      endpoint: 'https://api.deepseek.com/user/balance',
      headers: { authorization: 'Bearer sk-cred' },
    })
    expect(resolved.userId.length).toBeGreaterThan(0)
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({
      consumer: 'ui-billing',
      accepts: ['api-key'],
      billing: 'api-key',
      destination: { path: '/user/balance' },
    }), undefined)
  })

  it('rejects MISSING_CREDENTIAL when the service releases no credential', async () => {
    const ctx = contextWith({ authorize: async () => undefined })
    await expect(resolveBalanceRequest(ctx, 'deepseek-official')).rejects.toMatchObject({
      code: 'MISSING_CREDENTIAL',
    })
  })

  it('names the configured key reference in the missing-credential diagnosis', async () => {
    const ctx = contextWith({
      candidates: () => [{
        kind: 'api-key',
        endpoint: 'https://gateway.example/user/balance',
        reference: credentialRef('ROUTE_KEY'),
        configured: async () => false,
        resolve: async () => undefined,
      }],
      authorize: async () => undefined,
    })
    await expect(resolveBalanceRequest(ctx, 'deepseek-official')).rejects.toMatchObject({
      code: 'MISSING_CREDENTIAL',
      message: expect.stringContaining('ROUTE_KEY'),
    })
  })

  it('rejects INVALID_CREDENTIAL for an unusable key', async () => {
    const failure = new DeepSeekAuthError('the key is blank', 'INVALID_CREDENTIAL')
    const ctx = contextWith({ authorize: async () => { throw failure } })
    await expect(resolveBalanceRequest(ctx, 'deepseek-official')).rejects.toMatchObject({
      code: 'INVALID_CREDENTIAL',
      cause: failure,
    })
  })

  it('rejects MISSING_CREDENTIAL when the deployment does not resolve', async () => {
    const ctx = contextWith({
      authorize: async () => { throw new DeepSeekAuthError('route settings do not resolve', 'UNRESOLVED_CONNECTION') },
    })
    await expect(resolveBalanceRequest(ctx, 'deepseek-official')).rejects.toMatchObject({
      code: 'MISSING_CREDENTIAL',
    })
  })

  it('propagates a credential store failure', async () => {
    const ctx = contextWith({ authorize: async () => { throw new Error('store down') } })
    await expect(resolveBalanceRequest(ctx, 'deepseek-official')).rejects.toThrow('store down')
  })
})
