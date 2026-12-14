/**
 * Billing surface plugin, node half: registers the `billing` session
 * projection (whole-log CNY cost against the price table and web provider
 * selection captured at composition load) and serves the provider account
 * balance to the browser half over the `/api/billing.balance` endpoint. The
 * browser half ships via exports["./client"], discovered through the
 * package.json `dsh.client` declaration.
 *
 * @module @huanghanheng/dsh-ui-billing
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { LlmError, QUOTA_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import { fetchBalance, resolveBalanceRequest } from './balance.ts'
import { billingProjectionDefinition } from './projection.ts'
import type { RequestPrice, ResolvedBillingConfig, TieredModelPrice } from './projection.ts'
import { registerPostEndpoint } from './seams/connection.ts'
import { settingsSection } from './seams/settings.ts'

/** Cordis plugin name. */
export const name = 'ui-billing'
/** Required services: connection (endpoint transport) and settings (provider facts); session projections are probed dynamically. */
export const inject = ['connection', 'settings']

/** The balance endpoint this plugin owns; the browser half fetches the same literal. */
export const BALANCE_PATH = '/api/billing.balance'

/** Provider route read when a request names none. */
const DEFAULT_PROVIDER = 'deepseek-official'

/**
 * Default CNY-per-million-token prices. The V4 catalog follows the official
 * schedule as of the plugin release (off-peak rates, with the workday peak
 * windows in `Config` doubling them); the deepseek-chat / deepseek-reasoner
 * entries are the legacy V3 anchors kept for older usage records. The provider
 * bills the retired `deepseek-v4-flash` names at the current Flash price, so
 * the Flash entries share one tier. Providing `config.prices` replaces the
 * whole table — prices are the deployment's responsibility and must track the
 * provider's current schedule.
 */
const DEFAULT_PRICES: Record<string, TieredModelPrice> = {
  'deepseek-chat': { offPeak: { inputPerM: 2, cacheReadPerM: 0.5, outputPerM: 8 } },
  'deepseek-reasoner': { offPeak: { inputPerM: 4, cacheReadPerM: 1, outputPerM: 16 } },
  'deepseek-flash': {
    offPeak: { inputPerM: 1, cacheReadPerM: 0.02, outputPerM: 4 },
    peak: { inputPerM: 2, cacheReadPerM: 0.04, outputPerM: 8 },
  },
  'deepseek-v4-flash': {
    offPeak: { inputPerM: 1, cacheReadPerM: 0.02, outputPerM: 4 },
    peak: { inputPerM: 2, cacheReadPerM: 0.04, outputPerM: 8 },
  },
  'deepseek-v4-pro': {
    offPeak: { inputPerM: 4.5, cacheReadPerM: 0.15, outputPerM: 13.5 },
    peak: { inputPerM: 9, cacheReadPerM: 0.3, outputPerM: 27 },
  },
  'deepseek-v4-flash-vision-exp': {
    offPeak: { inputPerM: 1, cacheReadPerM: 0.02, outputPerM: 4 },
    peak: { inputPerM: 2, cacheReadPerM: 0.04, outputPerM: 8 },
  },
}

/**
 * Default CNY price of one successful direct DeepSeek Search / Fetch API
 * request, the official ¥5 per 1,000 successful requests. The server-side
 * search and local fetch providers do not call these APIs and are priced at
 * zero by `billableRequestPrices`.
 */
const DEFAULT_REQUEST_PRICES: RequestPrice = { search: 0.005, fetch: 0.005 }

/** Configured web provider ids that decide whether a request fee applies. */
interface WebProviderSelection {
  searchProvider?: string
  fetchProvider?: string
}

const SERVER_SIDE_SEARCH_PROVIDER = 'deepseek-official'
const LOCAL_FETCH_PROVIDER = 'http'

/** Request fees apply only to the direct DeepSeek APIs; the server-side search and local fetch providers are free. */
function billableRequestPrices(
  providers: WebProviderSelection | undefined,
  prices: RequestPrice,
): RequestPrice {
  // An unset provider is automatic: on the DeepSeek routes this widget prices,
  // search falls back to the server-side provider, whose tool call is free.
  const searchPinned = providers?.searchProvider
  return {
    search: searchPinned === undefined || searchPinned === SERVER_SIDE_SEARCH_PROVIDER ? 0 : prices.search,
    fetch: providers?.fetchProvider === LOCAL_FETCH_PROVIDER ? 0 : prices.fetch,
  }
}

/** Billing configuration as validated and defaulted by the Loader. */
export interface Config {
  /** CNY-per-million-token prices by model id; missing models count as unpriced. */
  prices: Record<string, TieredModelPrice>
  /** CNY per successful direct DeepSeek Search / Fetch API request, by tool. */
  requestPrices: RequestPrice
  /** Peak-hour windows, each `[start, end]` in minutes since midnight of the price clock. */
  peakHours: [number, number][]
  /** Fixed UTC offset of the price clock in minutes. */
  utcOffsetMinutes: number
}

/** Loader schema; a missing field falls back to the shipped defaults. The
 * price table passes through `z.any()` because its nested shape is the
 * deployment's own (the fold reads it defensively); the per-request prices are
 * a fixed pair, so each is validated independently. The default peak windows
 * are the official Beijing workday schedule (09:00-12:00, 14:00-18:00); the
 * window model cannot exclude weekends, so deployments may clear `peakHours`
 * to price everything off-peak. */
export const Config: z<Config> = z.object({
  prices: z.any().default(DEFAULT_PRICES),
  requestPrices: z.object({
    search: z.number().min(0).default(DEFAULT_REQUEST_PRICES.search),
    fetch: z.number().min(0).default(DEFAULT_REQUEST_PRICES.fetch),
  }).default(DEFAULT_REQUEST_PRICES),
  peakHours: z.any().default([[540, 720], [840, 1080]]),
  utcOffsetMinutes: z.number().step(1).default(480),
})

/** Resolve the plugin's config to the projection's closed form. */
function resolveBillingConfig(
  config: Config | undefined,
  providers: WebProviderSelection | undefined,
): ResolvedBillingConfig {
  const resolved = Config((config ?? {}) as Config)
  return {
    prices: resolved.prices,
    requestPrices: billableRequestPrices(providers, resolved.requestPrices),
    peakHours: resolved.peakHours,
    utcOffsetMinutes: resolved.utcOffsetMinutes,
  }
}

/** JSON response carrying `body` at `status`. */
function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** The provider route one request names; an absent or malformed body selects the default route. */
async function requestedProvider(request: Request): Promise<string> {
  try {
    const body = await request.json() as { provider?: unknown }
    return typeof body.provider === 'string' && body.provider.length > 0 ? body.provider : DEFAULT_PROVIDER
  } catch {
    return DEFAULT_PROVIDER
  }
}

/** HTTP status for one failed read; provider codes keep their transport meaning. */
function errorStatus(error: unknown): number {
  const code = error instanceof LlmError ? error.code : undefined
  if (code === 'MISSING_CREDENTIAL' || code === 'INVALID_CREDENTIAL' || code === 'AUTH') return 401
  if (code === QUOTA_EXCEEDED_CODE || code === 'RATE_LIMIT') return 429
  if (code === 'INVALID_REQUEST') return 400
  return 502
}

/**
 * Host plugin body: register the balance endpoint and, when the composition
 * mounts the projection registry, the `billing` cost unit (its registration is
 * an effect on this fiber, so unloading removes the key).
 * @param ctx - registrant context carrying the connection and settings services.
 * @param config - the deployment's price table, request prices, and peak windows.
 */
export function apply(ctx: Context, config?: Config): void {
  const endpoint = async (request: Request): Promise<Response> => {
    const provider = await requestedProvider(request)
    try {
      const balance = await fetchBalance(await resolveBalanceRequest(ctx, provider), request.signal)
      return jsonResponse(200, { balance })
    } catch (error: unknown) {
      return jsonResponse(errorStatus(error), {
        error: {
          code: error instanceof LlmError ? error.code : 'internal',
          message: error instanceof Error ? error.message : String(error),
        },
      })
    }
  }
  registerPostEndpoint(ctx, BALANCE_PATH, endpoint)

  const projections = ctx.get('sessionProjections')
  if (projections !== undefined) {
    const providers = settingsSection<WebProviderSelection>(ctx, 'web')
    projections.register(billingProjectionDefinition(resolveBillingConfig(config, providers)))
  }
}
