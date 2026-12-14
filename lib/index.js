import z from "@deepseek-ai/schemastery";
import { LlmError, QUOTA_EXCEEDED_CODE, attributionHeaders, isQuotaExceededError } from "@deepseek-ai/dsh-llm";
import { getOrCreateAnonymousUserId } from "@deepseek-ai/dsh-anonymous-user-id";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { DeepSeekAuthError } from "@deepseek-ai/dsh-deepseek-auth";
import { z as z$1 } from "zod";
// lib/types/seams/auth.js
/**
* Host-side seam over the DeepSeek request-authentication service: the only
* module naming how this plugin obtains the endpoint and credential headers of
* one account-balance read, so an authentication-side change stays a
* single-file edit.
*
* @module @huanghanheng/dsh-ui-billing/seams/auth
*/
/** Path of the account-balance endpoint on the deployment's platform root. */
const USER_BALANCE_PATH = "/user/balance";
/** Credential reference the official API key is stored under when a route configures none. */
const DEFAULT_KEY_REF = credentialRef("DEEPSEEK_API_KEY");
/** The API-key candidate of one request, when its deployment resolves. */
function apiKeyCandidate(auth, request) {
	return auth.candidates(request).find((candidate) => !("unresolved" in candidate) && candidate.kind === "api-key");
}
/**
* Authorize one account-balance read through the DeepSeek authentication
* service. The API key is the only credential the platform balance endpoint
* accepts, so the request never offers the account sign-in.
* @param ctx - context carrying the DeepSeek authentication service.
* @param signal - optional caller cancellation for the credential lookup.
* @returns the endpoint and headers, or the failure to report.
*/
async function authorizeBalanceRead(ctx, signal) {
	const auth = ctx.get("deepseekAuth");
	if (auth === void 0) return {
		ok: false,
		failure: {
			code: "UNRESOLVED_CONNECTION",
			message: "ui-billing: the DeepSeek request-authentication service is not mounted in this composition"
		}
	};
	const request = {
		consumer: "ui-billing",
		accepts: ["api-key"],
		billing: "api-key",
		destination: { path: USER_BALANCE_PATH }
	};
	const reference = apiKeyCandidate(auth, request)?.reference ?? DEFAULT_KEY_REF;
	try {
		const authorization = await auth.authorize(request, signal);
		if (authorization === void 0) return {
			ok: false,
			failure: {
				code: "MISSING_CREDENTIAL",
				message: `ui-billing: no API key for the DeepSeek account; store ${reference} through the credentials service (the web Models page writes it), or export ${reference} in the launching environment`
			}
		};
		return {
			ok: true,
			authorization: {
				endpoint: authorization.endpoint,
				headers: authorization.headers
			}
		};
	} catch (error) {
		if (error instanceof DeepSeekAuthError) return {
			ok: false,
			failure: {
				code: error.code === "INVALID_CREDENTIAL" ? "INVALID_CREDENTIAL" : "UNRESOLVED_CONNECTION",
				message: `ui-billing: ${error.message}`,
				cause: error
			}
		};
		throw error;
	}
}
// lib/types/balance.js
/**
* Host-half balance read for the billing widget: authorizes the read through
* the harness's DeepSeek request-authentication seam, calls the provider
* account balance endpoint, and normalizes failures to `LlmError`. The node
* half of this package serves the result over the `/api/billing.balance`
* endpoint.
*
* @module @huanghanheng/dsh-ui-billing/balance
*/
/**
* Resolve the balance endpoint facts for the DeepSeek provider route. The
* authentication service owns the deployment and credential, so a changed
* base URL, key reference, or mounted credential reaches the very next read.
* @param ctx - registrant context carrying the DeepSeek authentication service.
* @param provider - the provider route the balance belongs to.
* @returns the request facts; rejects with the authorization failure class when no key resolves.
*/
async function resolveBalanceRequest(ctx, provider) {
	const result = await authorizeBalanceRead(ctx);
	if (!result.ok) throw new LlmError(result.failure.message, result.failure.code === "INVALID_CREDENTIAL" ? "INVALID_CREDENTIAL" : "MISSING_CREDENTIAL", { cause: result.failure.cause });
	return {
		provider,
		endpoint: result.authorization.endpoint,
		headers: result.authorization.headers,
		userId: String(getOrCreateAnonymousUserId())
	};
}
/** Map a non-2xx balance response status and body to a harness error code (the adapter's own mapping is not package-exported). */
function balanceHttpErrorCode(status, error) {
	if (status === 401 || status === 403) return "AUTH";
	if (status === 413) return "INVALID_REQUEST";
	const detail = [
		error?.code,
		error?.type,
		error?.message
	].filter(Boolean).join(" ");
	if (isQuotaExceededError(detail)) return QUOTA_EXCEEDED_CODE;
	if (status === 429) return "RATE_LIMIT";
	if (status === 400) return "INVALID_REQUEST";
	if (status >= 500) return "SERVER";
	return `HTTP_${status}`;
}
/** Map a non-2xx provider response to a normalized LlmError; a malformed error body never masks the status. */
async function balanceHttpError(response) {
	let message = `DeepSeek API error (HTTP ${response.status})`;
	let providerError;
	try {
		providerError = (await response.json()).error;
		if (providerError?.message) message = providerError.message;
	} catch {}
	return new LlmError(message, balanceHttpErrorCode(response.status, providerError), { status: response.status });
}
/**
* Read the provider account balance over HTTP.
* @param request - resolved endpoint facts.
* @param signal - optional caller cancellation; an aborted read rethrows the abort.
* @returns the normalized balance.
*/
async function fetchBalance(request, signal) {
	let response;
	try {
		response = await fetch(request.endpoint, {
			method: "GET",
			headers: {
				...request.headers,
				accept: "application/json",
				...attributionHeaders(),
				"x-deepseek-harness-user-id": request.userId
			},
			...signal === void 0 ? {} : { signal }
		});
	} catch (error) {
		if (signal?.aborted) throw error;
		throw new LlmError(`DeepSeek balance request to ${request.endpoint} failed`, "TRANSPORT", { cause: error });
	}
	if (!response.ok) throw await balanceHttpError(response);
	let parsed;
	try {
		parsed = await response.json();
	} catch {
		throw new LlmError("DeepSeek balance endpoint returned an unparseable body", "EMPTY_RESPONSE");
	}
	const info = parsed.balance_infos?.[0];
	if (info === void 0 || typeof info.currency !== "string" || info.currency.length === 0) throw new LlmError("DeepSeek balance endpoint returned no balance entry", "EMPTY_RESPONSE");
	const totalBalance = Number(info.total_balance);
	if (!Number.isFinite(totalBalance)) throw new LlmError("DeepSeek balance endpoint returned a non-numeric total", "EMPTY_RESPONSE");
	const portion = (value) => {
		const parsedValue = value === void 0 ? void 0 : Number(value);
		return parsedValue !== void 0 && Number.isFinite(parsedValue) ? parsedValue : void 0;
	};
	const grantedBalance = portion(info.granted_balance);
	const toppedUpBalance = portion(info.topped_up_balance);
	return {
		provider: request.provider,
		currency: info.currency,
		totalBalance,
		...grantedBalance === void 0 ? {} : { grantedBalance },
		...toppedUpBalance === void 0 ? {} : { toppedUpBalance }
	};
}
// lib/types/projection.js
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
const billingViewSchema = z$1.object({
	cost: z$1.number().nonnegative(),
	unpricedTokens: z$1.number().int().nonnegative()
}).strict();
const pendingRequestsSchema = z$1.object({
	tool: z$1.enum(["search", "fetch"]),
	requests: z$1.number().int().positive()
}).strict();
const billingStateSchema = z$1.object({
	cost: z$1.number().nonnegative(),
	unpricedTokens: z$1.number().int().nonnegative(),
	pending: z$1.record(z$1.string(), pendingRequestsSchema).default({})
}).strict();
/** Local minutes-since-midnight of a UTC epoch-millisecond instant on the price clock. */
function localMinutes(time, utcOffsetMinutes) {
	const daySeconds = ((Math.floor(time / 1e3) + utcOffsetMinutes * 60) % 86400 + 86400) % 86400;
	return Math.floor(daySeconds / 60);
}
/** Whether `minutes` falls inside `[start, end)`; a reversed window wraps midnight. */
function inWindow(minutes, start, end) {
	return start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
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
function priceFor(tier, time, cfg) {
	const peak = tier.peak;
	const windows = cfg.peakHours;
	return peak !== void 0 && windows.length > 0 && windows.some(([start, end]) => inWindow(localMinutes(time, cfg.utcOffsetMinutes), start, end)) ? peak : tier.offPeak;
}
/** Non-negative finite numeric field reader; unknown or invalid values read as 0. */
function tokensOf(usage, key) {
	const value = usage[key];
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}
/** Total reported tokens of one usage record — the unpriced-token count.
* @param usage - the usage record from an `assistant/message` event.
* @returns the sum of the billed usage fields, or 0 for an absent or malformed record.
*/
function usageTokens(usage) {
	if (typeof usage !== "object" || usage === null) return 0;
	const record = usage;
	let total = 0;
	for (const key of [
		"inputTokens",
		"cacheReadTokens",
		"cacheWriteTokens",
		"outputTokens"
	]) total += tokensOf(record, key);
	return total;
}
/** CNY cost of one usage record at one price (per-million rates).
* @param usage - the usage record from an `assistant/message` event.
* @param price - the applicable per-million-token rates.
* @returns the fractional CNY cost of the billed tokens.
*/
function usageCost(usage, price) {
	if (typeof usage !== "object" || usage === null) return 0;
	const record = usage;
	let cost = tokensOf(record, "inputTokens") * price.inputPerM;
	if (price.cacheReadPerM !== void 0) cost += tokensOf(record, "cacheReadTokens") * price.cacheReadPerM;
	if (price.cacheWritePerM !== void 0) cost += tokensOf(record, "cacheWriteTokens") * price.cacheWritePerM;
	cost += tokensOf(record, "outputTokens") * price.outputPerM;
	return cost / 1e6;
}
const WEB_TOOL = {
	web_search: "search",
	web_fetch: "fetch"
};
/** Distinct queries one `web_search` call dispatches; the tool drops exact duplicates before its provider calls. */
function searchQueryCount(args) {
	try {
		const { queries } = JSON.parse(args);
		if (!Array.isArray(queries)) return 0;
		return new Set(queries.filter((query) => typeof query === "string" && query.trim().length > 0)).size;
	} catch {
		return 0;
	}
}
function requestCount(tool, args) {
	return tool === "search" ? searchQueryCount(args) : 1;
}
/** Whether a search result carries content; the provider bills only non-empty results.
* @param meta - the tool result's opaque presentation payload.
* @returns true when at least one source or a provider answer is present.
*/
function searchReturnedResults(meta) {
	if (typeof meta !== "object" || meta === null) return false;
	const { sources, answer } = meta;
	return Array.isArray(sources) && sources.length > 0 || typeof answer === "string" && answer.length > 0;
}
/** The `billing` unit for one resolved price table; the fold is a pure function of committed events.
* @param config - the resolved price table, request prices, and peak windows.
* @returns the projection definition to register on `ctx.sessionProjections`.
*/
function billingProjectionDefinition(config) {
	return {
		key: "billing",
		stateVersion: 8,
		stateSchema: billingStateSchema,
		init: () => ({
			cost: 0,
			unpricedTokens: 0,
			pending: {}
		}),
		apply: (state, event) => {
			if (event.type === "assistant/message") {
				const usage = event.data.usage;
				if (usage === void 0) return state;
				const model = event.data.message.source?.model;
				const tier = typeof model === "string" ? config.prices?.[model] : void 0;
				const price = tier === void 0 ? void 0 : priceFor(tier, event.time, config);
				if (price === void 0) {
					const tokens = usageTokens(usage);
					return tokens === 0 ? state : {
						...state,
						unpricedTokens: state.unpricedTokens + tokens
					};
				}
				const cost = usageCost(usage, price);
				return cost === 0 ? state : {
					...state,
					cost: state.cost + cost
				};
			}
			if (event.type === "tool/call") {
				const tool = WEB_TOOL[event.data.name];
				if (tool === void 0) return state;
				const requests = requestCount(tool, event.data.arguments);
				if (requests === 0) return state;
				return {
					...state,
					pending: {
						...state.pending,
						[event.data.callId]: {
							tool,
							requests
						}
					}
				};
			}
			if (event.type === "tool/result") {
				const callId = event.data.message.toolCallId;
				const pending = state.pending[callId];
				if (pending === void 0) return state;
				const remaining = { ...state.pending };
				delete remaining[callId];
				if (event.data.message.isError === true || event.data.error !== void 0 || pending.tool === "search" && !searchReturnedResults(event.data.meta)) return {
					...state,
					pending: remaining
				};
				const fee = pending.requests * config.requestPrices[pending.tool];
				return fee === 0 ? {
					...state,
					pending: remaining
				} : {
					...state,
					cost: state.cost + fee,
					pending: remaining
				};
			}
			return state;
		},
		wire: {
			viewSchema: billingViewSchema,
			view: (state) => ({
				cost: state.cost,
				unpricedTokens: state.unpricedTokens
			})
		}
	};
}
// lib/types/seams/connection.js
/**
* Host-side seam over the connection transport: the only module naming how this
* plugin mounts its HTTP endpoint, so a transport-side change stays a
* single-file edit.
*
* @module @huanghanheng/dsh-ui-billing/seams/connection
*/
/**
* Mount one exact POST endpoint below the shared API channel.
* @param ctx - registrant context carrying the connection service.
* @param path - absolute path below `/api`.
* @param fetch - endpoint implementation; its Response reaches the browser as-is.
*/
function registerPostEndpoint(ctx, path, fetch) {
	const route = {
		path,
		methods: ["POST"],
		requestBody: "buffered",
		fetch
	};
	ctx.connection.fetch.register(route);
}
// lib/types/seams/settings.js
/**
* Host-side seam over the settings service: the only module naming how this
* plugin reads a resolved provider section, so a settings-side change stays a
* single-file edit.
*
* @module @huanghanheng/dsh-ui-billing/seams/settings
*/
/**
* Read one active profile entry's live configuration fields.
* @param ctx - context carrying the settings service.
* @param namespace - profile entry id owning the section.
* @returns the entry's projected live fields, or undefined when it is not active.
*/
function settingsSection(ctx, namespace) {
	return ctx.settings.describe().find((row) => row.ns === namespace)?.value;
}
// lib/types/index.js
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
/** Cordis plugin name. */
const name = "ui-billing";
/** Required services: connection (endpoint transport) and settings (provider facts); session projections are probed dynamically. */
const inject = ["connection", "settings"];
/** The balance endpoint this plugin owns; the browser half fetches the same literal. */
const BALANCE_PATH = "/api/billing.balance";
/** Provider route read when a request names none. */
const DEFAULT_PROVIDER = "deepseek-official";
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
const DEFAULT_PRICES = {
	"deepseek-chat": { offPeak: {
		inputPerM: 2,
		cacheReadPerM: .5,
		outputPerM: 8
	} },
	"deepseek-reasoner": { offPeak: {
		inputPerM: 4,
		cacheReadPerM: 1,
		outputPerM: 16
	} },
	"deepseek-flash": {
		offPeak: {
			inputPerM: 1,
			cacheReadPerM: .02,
			outputPerM: 4
		},
		peak: {
			inputPerM: 2,
			cacheReadPerM: .04,
			outputPerM: 8
		}
	},
	"deepseek-v4-flash": {
		offPeak: {
			inputPerM: 1,
			cacheReadPerM: .02,
			outputPerM: 4
		},
		peak: {
			inputPerM: 2,
			cacheReadPerM: .04,
			outputPerM: 8
		}
	},
	"deepseek-v4-pro": {
		offPeak: {
			inputPerM: 4.5,
			cacheReadPerM: .15,
			outputPerM: 13.5
		},
		peak: {
			inputPerM: 9,
			cacheReadPerM: .3,
			outputPerM: 27
		}
	},
	"deepseek-v4-flash-vision-exp": {
		offPeak: {
			inputPerM: 1,
			cacheReadPerM: .02,
			outputPerM: 4
		},
		peak: {
			inputPerM: 2,
			cacheReadPerM: .04,
			outputPerM: 8
		}
	}
};
/**
* Default CNY price of one successful direct DeepSeek Search / Fetch API
* request, the official ¥5 per 1,000 successful requests. The server-side
* search and local fetch providers do not call these APIs and are priced at
* zero by `billableRequestPrices`.
*/
const DEFAULT_REQUEST_PRICES = {
	search: .005,
	fetch: .005
};
const SERVER_SIDE_SEARCH_PROVIDER = "deepseek-official";
const LOCAL_FETCH_PROVIDER = "http";
/** Request fees apply only to the direct DeepSeek APIs; the server-side search and local fetch providers are free. */
function billableRequestPrices(providers, prices) {
	const searchPinned = providers?.searchProvider;
	return {
		search: searchPinned === void 0 || searchPinned === SERVER_SIDE_SEARCH_PROVIDER ? 0 : prices.search,
		fetch: providers?.fetchProvider === LOCAL_FETCH_PROVIDER ? 0 : prices.fetch
	};
}
/** Loader schema; a missing field falls back to the shipped defaults. The
* price table passes through `z.any()` because its nested shape is the
* deployment's own (the fold reads it defensively); the per-request prices are
* a fixed pair, so each is validated independently. The default peak windows
* are the official Beijing workday schedule (09:00-12:00, 14:00-18:00); the
* window model cannot exclude weekends, so deployments may clear `peakHours`
* to price everything off-peak. */
const Config = z.object({
	prices: z.any().default(DEFAULT_PRICES),
	requestPrices: z.object({
		search: z.number().min(0).default(DEFAULT_REQUEST_PRICES.search),
		fetch: z.number().min(0).default(DEFAULT_REQUEST_PRICES.fetch)
	}).default(DEFAULT_REQUEST_PRICES),
	peakHours: z.any().default([[540, 720], [840, 1080]]),
	utcOffsetMinutes: z.number().step(1).default(480)
});
/** Resolve the plugin's config to the projection's closed form. */
function resolveBillingConfig(config, providers) {
	const resolved = Config(config ?? {});
	return {
		prices: resolved.prices,
		requestPrices: billableRequestPrices(providers, resolved.requestPrices),
		peakHours: resolved.peakHours,
		utcOffsetMinutes: resolved.utcOffsetMinutes
	};
}
/** JSON response carrying `body` at `status`. */
function jsonResponse(status, body) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" }
	});
}
/** The provider route one request names; an absent or malformed body selects the default route. */
async function requestedProvider(request) {
	try {
		const body = await request.json();
		return typeof body.provider === "string" && body.provider.length > 0 ? body.provider : DEFAULT_PROVIDER;
	} catch {
		return DEFAULT_PROVIDER;
	}
}
/** HTTP status for one failed read; provider codes keep their transport meaning. */
function errorStatus(error) {
	const code = error instanceof LlmError ? error.code : void 0;
	if (code === "MISSING_CREDENTIAL" || code === "INVALID_CREDENTIAL" || code === "AUTH") return 401;
	if (code === QUOTA_EXCEEDED_CODE || code === "RATE_LIMIT") return 429;
	if (code === "INVALID_REQUEST") return 400;
	return 502;
}
/**
* Host plugin body: register the balance endpoint and, when the composition
* mounts the projection registry, the `billing` cost unit (its registration is
* an effect on this fiber, so unloading removes the key).
* @param ctx - registrant context carrying the connection and settings services.
* @param config - the deployment's price table, request prices, and peak windows.
*/
function apply(ctx, config) {
	const endpoint = async (request) => {
		const provider = await requestedProvider(request);
		try {
			return jsonResponse(200, { balance: await fetchBalance(await resolveBalanceRequest(ctx, provider), request.signal) });
		} catch (error) {
			return jsonResponse(errorStatus(error), { error: {
				code: error instanceof LlmError ? error.code : "internal",
				message: error instanceof Error ? error.message : String(error)
			} });
		}
	};
	registerPostEndpoint(ctx, BALANCE_PATH, endpoint);
	const projections = ctx.get("sessionProjections");
	if (projections !== void 0) {
		const providers = settingsSection(ctx, "web");
		projections.register(billingProjectionDefinition(resolveBillingConfig(config, providers)));
	}
}
export { BALANCE_PATH, Config, apply, inject, name };
