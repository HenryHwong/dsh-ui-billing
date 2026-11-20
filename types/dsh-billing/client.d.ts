/**
 * Vendored type-only mirror of `@deepseek-ai/dsh-billing/client` — the
 * `billing` session-projection wire view. The plugin owns both halves: the node
 * half registers the projection (src/projection.ts) and the browser half reads
 * that unit's face, so this file is where the browser half's type-only import
 * resolves (tsconfig paths). Runtime code never sees it: the import is erased
 * at build.
 *
 * Keep these interfaces in sync with the projection's wire view
 * (src/projection.ts in this repository).
 */

/** Whole-log cost projection for one session, in CNY. */
export interface BillingProjection {
  /** Accumulated cost in CNY over every priced usage-reporting step and billable web request. */
  cost: number
  /**
   * Tokens whose usage settled while their model had no configured price.
   * Kept separate so a GUI can say "cost" without pretending unknown-priced
   * models are free.
   */
  unpricedTokens: number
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

/** Billing configuration; prices are the deployment's responsibility. */
export interface BillingConfig {
  /** CNY-per-million-token prices by model id; models without an entry count as unpriced. */
  prices?: Record<string, TieredModelPrice>
  /** CNY per successful direct DeepSeek Search / Fetch API request, by billable tool. */
  requestPrices?: RequestPrice
  /** Peak-hour windows, each `[start, end]` in minutes since midnight of the price clock. */
  peakHours?: [number, number][]
  /** Fixed UTC offset of the price clock in minutes. */
  utcOffsetMinutes?: number
}
