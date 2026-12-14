/**
 * The `billing` projection unit owned by the plugin: a pure fold of
 * `assistant/message` usage records and billable web tool calls into whole-log
 * cost and unpriced-token totals. Each usage-reporting step is priced by its
 * assembled message's `source.model` against the price table captured at
 * composition load; a model without an entry (or a tier without a price for the
 * usage instant) contributes its tokens to `unpricedTokens` instead of
 * pretending they are free. The provider output figure already includes
 * reasoning tokens, so only the four billed usage fields are priced.
 *
 * @module @huanghanheng/dsh-ui-billing/projection
 */

import { z } from 'zod'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** Whole-log cost figures (the wire view is exactly these totals). */
export interface BillingTotals {
  /** Accumulated cost in CNY over priced usage-reporting steps and billable web requests. */
  cost: number
  /** Tokens from usage-reporting steps whose model had no configured price. */
  unpricedTokens: number
}

/** A billable web tool call whose fee waits for its result. */
interface PendingRequests {
  /** Billable request kind. */
  tool: keyof RequestPrice
  /** Requests this call dispatches. */
  requests: number
}

/** Fold state: the totals plus the calls still awaiting a result. */
export interface BillingState extends BillingTotals {
  /** Web tool calls with no result yet, keyed by call id. */
  pending: Record<string, PendingRequests>
}

/** Per-million-token price of one model, in CNY. */
export interface ModelPrice {
  /** CNY per million uncached input tokens. */
  inputPerM: number
  /** CNY per million cache-hit input tokens; omitted when the provider does not bill them. */
  cacheReadPerM?: number
  /** CNY per million cache-write input tokens; omitted when the provider does not bill them. */
  cacheWritePerM?: number
  /** CNY per million output tokens. */
  outputPerM: number
}

/** One model's price schedule; only `offPeak` is required to show any cost. */
export interface TieredModelPrice {
  /** Price during peak hours. */
  peak?: ModelPrice
  /** Price outside peak hours. */
  offPeak?: ModelPrice
}

/** Per-successful-request price of the direct DeepSeek web APIs, in CNY. */
export interface RequestPrice {
  /** CNY per successful direct Search API request (one query). */
  search: number
  /** CNY per successful direct Fetch API request. */
  fetch: number
}

/** Fully resolved billing configuration — the plugin's defaults already applied. */
export interface ResolvedBillingConfig {
  /** CNY-per-million-token prices by model id; models without an entry count as unpriced. */
  prices: Record<string, TieredModelPrice>
  /** CNY per successful direct DeepSeek Search / Fetch API request, by billable tool. */
  requestPrices: RequestPrice
  /** Peak-hour windows, each `[start, end]` in minutes since midnight of the price clock. */
  peakHours: [number, number][]
  /** Fixed UTC offset of the price clock in minutes. */
  utcOffsetMinutes: number
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Whole-log cost in CNY and unpriced tokens; see {@link BillingTotals}. */
    billing: BillingTotals
  }
  interface SessionProjectionStateMap {
    billing: BillingState
  }
}

const billingViewSchema = z.object({
  cost: z.number().nonnegative(),
  unpricedTokens: z.number().int().nonnegative(),
}).strict()

const pendingRequestsSchema = z.object({
  tool: z.enum(['search', 'fetch']),
  requests: z.number().int().positive(),
}).strict()

const billingStateSchema = z.object({
  cost: z.number().nonnegative(),
  unpricedTokens: z.number().int().nonnegative(),
  pending: z.record(z.string(), pendingRequestsSchema).default({}),
}).strict()

/** Local minutes-since-midnight of a UTC epoch-millisecond instant on the price clock. */
function localMinutes(time: number, utcOffsetMinutes: number): number {
  const daySeconds = ((Math.floor(time / 1000) + utcOffsetMinutes * 60) % 86400 + 86400) % 86400
  return Math.floor(daySeconds / 60)
}

/** Whether `minutes` falls inside `[start, end)`; a reversed window wraps midnight. */
function inWindow(minutes: number, start: number, end: number): boolean {
  return start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end
}

/**
 * The peak-or-off-peak price for one usage instant. Peak applies only when a
 * peak price exists and the instant falls inside a configured peak window;
 * everything else uses `offPeak` (the only tier required to show any cost).
 * @param tier - the model's price schedule.
 * @param time - the usage event's epoch-millisecond time.
 * @param cfg - the resolved billing configuration (windows and clock).
 * @returns the applicable price, or undefined when the tier has none.
 */
export function priceFor(tier: TieredModelPrice, time: number, cfg: ResolvedBillingConfig): ModelPrice | undefined {
  const peak = tier.peak
  const windows = cfg.peakHours
  const inPeak = peak !== undefined && windows.length > 0
    && windows.some(([start, end]) => inWindow(localMinutes(time, cfg.utcOffsetMinutes), start, end))
  return inPeak ? peak : tier.offPeak
}

/** Non-negative finite numeric field reader; unknown or invalid values read as 0. */
function tokensOf(usage: Record<string, unknown>, key: string): number {
  const value = usage[key]
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** Total reported tokens of one usage record — the unpriced-token count.
 * @param usage - the usage record from an `assistant/message` event.
 * @returns the sum of the billed usage fields, or 0 for an absent or malformed record.
 */
export function usageTokens(usage: unknown): number {
  if (typeof usage !== 'object' || usage === null) return 0
  const record = usage as Record<string, unknown>
  let total = 0
  for (const key of ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'] as const) {
    total += tokensOf(record, key)
  }
  return total
}

/** CNY cost of one usage record at one price (per-million rates).
 * @param usage - the usage record from an `assistant/message` event.
 * @param price - the applicable per-million-token rates.
 * @returns the fractional CNY cost of the billed tokens.
 */
export function usageCost(usage: unknown, price: ModelPrice): number {
  if (typeof usage !== 'object' || usage === null) return 0
  const record = usage as Record<string, unknown>
  let cost = tokensOf(record, 'inputTokens') * price.inputPerM
  if (price.cacheReadPerM !== undefined) cost += tokensOf(record, 'cacheReadTokens') * price.cacheReadPerM
  if (price.cacheWritePerM !== undefined) cost += tokensOf(record, 'cacheWriteTokens') * price.cacheWritePerM
  cost += tokensOf(record, 'outputTokens') * price.outputPerM
  return cost / 1_000_000
}

const WEB_TOOL: Record<string, PendingRequests['tool']> = {
  web_search: 'search',
  web_fetch: 'fetch',
}

/** Distinct queries one `web_search` call dispatches; the tool drops exact duplicates before its provider calls. */
function searchQueryCount(args: string): number {
  try {
    const { queries } = JSON.parse(args) as { queries?: unknown }
    if (!Array.isArray(queries)) return 0
    return new Set(queries.filter(query => typeof query === 'string' && query.trim().length > 0)).size
  } catch {
    return 0
  }
}

function requestCount(tool: PendingRequests['tool'], args: string): number {
  return tool === 'search' ? searchQueryCount(args) : 1
}

/** Whether a search result carries content; the provider bills only non-empty results.
 * @param meta - the tool result's opaque presentation payload.
 * @returns true when at least one source or a provider answer is present.
 */
function searchReturnedResults(meta: unknown): boolean {
  if (typeof meta !== 'object' || meta === null) return false
  const { sources, answer } = meta as { sources?: unknown; answer?: unknown }
  return (Array.isArray(sources) && sources.length > 0) || (typeof answer === 'string' && answer.length > 0)
}

/** The `billing` unit with its client view present — the shape the projection registry's `register` requires. */
export type BillingProjectionDefinition =
  & Omit<ProjectionDefinition<'billing', BillingState>, 'wire'>
  & { wire: NonNullable<ProjectionDefinition<'billing', BillingState>['wire']> }

/** The `billing` unit for one resolved price table; the fold is a pure function of committed events.
 * @param config - the resolved price table, request prices, and peak windows.
 * @returns the projection definition to register on `ctx.sessionProjections`.
 */
export function billingProjectionDefinition(config: ResolvedBillingConfig): BillingProjectionDefinition {
  return {
    key: 'billing',
    // Persisted cache rows are keyed by this version alongside the session and
    // key, so bumping it discards rows folded under older semantics or prices
    // and every session refolds from its log on the next read.
    stateVersion: 8,
    stateSchema: billingStateSchema,
    init: (): BillingState => ({ cost: 0, unpricedTokens: 0, pending: {} }),
    apply: (state: BillingState, event: SessionEvent): BillingState => {
      if (event.type === 'assistant/message') {
        const usage = event.data.usage
        if (usage === undefined) return state
        const model = event.data.message.source?.model
        const tier = typeof model === 'string' ? config.prices?.[model] : undefined
        const price = tier === undefined ? undefined : priceFor(tier, event.time, config)
        if (price === undefined) {
          const tokens = usageTokens(usage)
          return tokens === 0 ? state : { ...state, unpricedTokens: state.unpricedTokens + tokens }
        }
        const cost = usageCost(usage, price)
        return cost === 0 ? state : { ...state, cost: state.cost + cost }
      }
      if (event.type === 'tool/call') {
        const tool = WEB_TOOL[event.data.name]
        if (tool === undefined) return state
        const requests = requestCount(tool, event.data.arguments)
        if (requests === 0) return state
        return { ...state, pending: { ...state.pending, [event.data.callId]: { tool, requests } } }
      }
      if (event.type === 'tool/result') {
        const callId = event.data.message.toolCallId
        const pending = state.pending[callId]
        if (pending === undefined) return state
        const remaining = { ...state.pending }
        delete remaining[callId]
        const failed = event.data.message.isError === true || event.data.error !== undefined
        if (failed || (pending.tool === 'search' && !searchReturnedResults(event.data.meta))) {
          return { ...state, pending: remaining }
        }
        const fee = pending.requests * config.requestPrices[pending.tool]
        return fee === 0
          ? { ...state, pending: remaining }
          : { ...state, cost: state.cost + fee, pending: remaining }
      }
      return state
    },
    wire: {
      viewSchema: billingViewSchema,
      view: (state: BillingState): BillingTotals => ({ cost: state.cost, unpricedTokens: state.unpricedTokens }),
    },
  }
}
