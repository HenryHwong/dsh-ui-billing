# dsh-ui-billing

> **🌐 Language / 语言：** [**English**](README.md) · [简体中文](README.zh.md)

Billing widget plugin for the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) Web GUI: one entry at the sidebar foot showing the displayed conversation's cost — from the `billing` session projection this plugin registers — and the provider account balance — from the node half's `/api/billing.balance` endpoint.

**GitHub topics**: `dsh-plugin` · `deepseek-harness`

---

## Features

- **Current-session cost.** The node half folds every `assistant/message` usage record and every billable `web_search` / `web_fetch` request into the `billing` session projection (whole-log CNY cost plus unpriced tokens) against the prices captured at composition load, and the wide sidebar renders a labeled row with the displayed conversation's figure. Switching sessions swaps the figure; paging and compaction never change it. A session with unpriced tokens annotates the amount with `(+N tokens unpriced)`.
- **Live API balance.** The balance row authorizes the provider account read through the harness's DeepSeek request-authentication service (`ctx.deepseekAuth`): the API-key route's deployment and credential, with the platform-root `/user/balance` endpoint derived from that deployment's origin. It refreshes every 60 seconds while mounted, on connection reset, and on demand via the row's refresh button.
- **Collapsed-rail glyph.** When the sidebar is collapsed the widget renders a single ¥ glyph whose tooltip carries both lines; clicking it refreshes the balance.
- **Idle by default.** Nothing is fetched while no subscriber is mounted — the balance poll starts with the first subscriber and stops with the last.

## Pricing

The cost fold prices each usage-reporting step by its assembled message's `source.model` against the plugin's default CNY-per-million-token table. The V4 catalog follows the current official schedule, the 2026-09-10 flash-series adjustment included (cache-miss input / cache read / output, off-peak rates; the official peak windows are Beijing time Mon–Fri 09:00–12:00 and 14:00–18:00, doubling every field):

| model | input (cache miss) | cache read | output |
| --- | --- | --- | --- |
| `deepseek-flash` | 1 | 0.02 | 4 |
| `deepseek-v4-flash` | 1 | 0.02 | 4 |
| `deepseek-v4-pro` | 4.5 | 0.15 | 13.5 |
| `deepseek-v4-flash-vision-exp` | 1 | 0.02 | 4 |

`deepseek-chat` / `deepseek-reasoner` keep the V3-era anchors (2/0.5/8 and 4/1/16) to cover legacy usage records; the current API catalog is V4 only. `deepseek-flash` is the current model id (DeepSeek-V4.1-Flash), and the retired `deepseek-v4-flash` / `deepseek-v4-flash-vision-exp` names still resolve to it at the Flash price. A model without an entry contributes its tokens to `unpricedTokens` instead of pretending they are free, so a GUI can say "cost" without pretending unknown-priced models are free. Peak-hour pricing is on by default: `peakHours` defaults to the official windows `[[540, 720], [840, 1080]]` (minutes since midnight of the price clock) with `utcOffsetMinutes` 480 (Beijing). The window model cannot exclude weekends, so a deployment needing exact weekend off-peak pricing should clear `peakHours` or override it. Search and Fetch pricing depends on the selected web provider. The direct DeepSeek Search and Fetch APIs remain at ¥5 per 1,000 successful requests (¥0.005 each), while model-triggered server-side search and fetch tool calls have been free since 2026-11-18 12:00 Beijing time and are billed only through model tokens; the local `http` fetcher makes no DeepSeek web request at all. The fold applies `requestPrices` to `deepseek-search-api` and `deepseek-fetch-api`; it charges nothing when `searchProvider` is `deepseek-official` (the server-side search), when `searchProvider` is unset (0.3.0's automatic selection runs the server-side search on DeepSeek model routes), or when `fetchProvider` is `http` (the local fetcher). Other providers keep the configured request prices. For a direct search it counts one request per distinct query and charges nothing for a failed call or a result with neither sources nor an answer; the official rule excludes failures, empty results, and timeouts. The `web` entry's provider selection is read at composition load, so changing it takes effect in the widget after the plugin reloads.

Prices are the deployment's responsibility and must track the provider's current schedule — override the whole table with the plugin `config.prices` and the request prices with `config.requestPrices`:

```yaml
- id: ui-billing
  name: '@huanghanheng/dsh-ui-billing'
  config:
    prices:
      'deepseek-v4-pro':
        offPeak: { inputPerM: 4.5, cacheReadPerM: 0.15, outputPerM: 13.5 }
        peak: { inputPerM: 9, cacheReadPerM: 0.3, outputPerM: 27 }
    requestPrices:
      search: 0.005
      fetch: 0.005
    peakHours: [[540, 720], [840, 1080]]
    utcOffsetMinutes: 480
```

The projection's `stateVersion` is bumped whenever the fold semantics, default model table, or request-price provider mapping changes, so the harness projection cache discards rows folded under an older table and refolds the full log — historical conversations are always repriced consistently at the current table.

## Security

- **Display only.** The widget renders facts already present in the session projection or the provider account. It never produces a model-visible input, never writes the session log, and emits no new RPCs beyond the read-only `/api/billing.balance` endpoint the node half registers on the harness connection transport, whose Host/Origin trust fence admits loopback by default.
- **Model Experience**: nothing reaches a model request; token effect none; KV-cache effect none.
- **Credentials stay host-side.** The API key is resolved by the host half through the harness's DeepSeek request-authentication service — the same service the DeepSeek provider adapters use — and never enters the browser bundle.

## Requirements

- A DeepSeek Harness checkout or published `@deepseek-ai/dsh-*` packages in the `0.3.x` line, starting at `0.3.0-rc.1`, running the web profile.
- **Projection registry composed**: the cost row reads the `billing` projection the node half registers, which requires the harness's session-projection seam (`@deepseek-ai/dsh-session-projection`, part of the web-app bundle). Without it the plugin still loads and the balance row works; the cost row shows `—`.
- **The DeepSeek request-authentication service composed**: `@deepseek-ai/dsh-deepseek-auth`, mounted by the base bundle, releases the API-key route's credential. Without it the plugin still loads and the cost row works; the balance row reports unavailable.
- **A DeepSeek API key**: configured through the harness's credentials service (the web Models page writes it) or exported in the launching environment, as `DEEPSEEK_API_KEY` (the DeepSeek API-key provider entry's default key reference).
- No host instrumentation is required: the `sidebar.footer.action` slot the widget registers into ships in the published `@deepseek-ai/dsh-client-ui-sidebar`.

## Installation

The plugin installs into the web profile like any other DSH bundle; no source edits to the harness checkout are needed.

### Route 1 — Git source (0.3.x, recommended)

This repository is a [DSH bundle](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md): its `package.json` declares `dsh.bundle.patch` → `./cordis.patch.yml`, so the profile plugin manager installs it as a patch layer and the patch inserts the plugin into the web profile's browser roster. Build artifacts (`lib/`) are committed, so a pinned Git commit installs as is.

```sh
dsh plugin --profile web add 'git+https://github.com/HenryHwong/dsh-ui-billing.git#3f5abd7c5ae9e1117bdf68bc371dd58924b8073d'
```

`dsh plugin` runs `pnpm add` in the profile directory and reconciles `dsh.profile.bundles` automatically: a dependency whose manifest declares `dsh.bundle.patch` joins the layer stack.

### Route 2 — legacy npm route (0.2.x only)

The npm package line ends at `0.2.7`, which targets the DSH 0.2.x line; do not use it for 0.3.x:

```sh
# In the profile directory the app runs from (or the app itself):
npm install @huanghanheng/dsh-ui-billing@^0.2.7
# or: pnpm add @huanghanheng/dsh-ui-billing@^0.2.7
```

A manual `npm install` does **not** add the bundle layer automatically — declare it in the profile manifest so the patch inserts the plugin row:

```json
// $DSH_HOME/profiles/web/package.json
{
  "dependencies": { "@huanghanheng/dsh-ui-billing": "^0.2.7" },
  "dsh": { "profile": { "bundles": ["@huanghanheng/dsh-ui-billing"] } }
}
```

Or simply run `dsh plugin --profile web add @huanghanheng/dsh-ui-billing@^0.2.7`, which performs the install and the bundle-layer reconciliation for you.

## Market index

`index.json` lists the plugin for DSH Discover with a pinned Git source. After bumping `package.json` and committing, update it with:

```sh
pnpm market:index
```

Commit and push `index.json`, then add `https://raw.githubusercontent.com/HenryHwong/dsh-ui-billing/main/index.json` as an index source in Discover. To comment the new version on the Open Plugin Market listing:

```sh
pnpm market:index --open-issue <issue-number>
```

`--commit <sha>` pins a specific release commit.

## Model Experience

#### What the model sees

Nothing. The widget reads the `billing` projection and the `/api/billing.balance` endpoint — both display-only surfaces over data already in the session log or the provider account.

#### Token effect

None.

#### KV Cache effect

None.

## Development

```sh
pnpm install
pnpm test                    # vitest: projection fold, balance read, sources, component
pnpm exec tsc -p tsconfig.json        # typecheck the browser half + client tests
pnpm exec tsc -p tsconfig.host.json   # typecheck the node half + host tests
pnpm build                   # tsc emit to lib/types + tsdown bundles for the node half
```

The repository compiles `src/` against published `@deepseek-ai/dsh-*` packages; the type-only `@deepseek-ai/dsh-billing/client` import is mirrored under `types/dsh-billing/client.d.ts` (this plugin owns that projection wire view). The two halves typecheck as separate programs, matching the harness's host/client project split. `pnpm build` covers the node half; the browser half ships as the committed `lib/client.js`, built inside a harness checkout with the harness's `clientBundle` preset (the 0.3.0 preset emits the `meta.stylesheets` manifest). The component test stubs `@deepseek-ai/dsh-client-ui-primitives/client` because published client bundles are ModuleLoader registrations that a plain vitest import cannot load; the plugin's own CSS Modules are still compiled. The balance read's contract lives in `src/seams/auth.ts` (`ctx.deepseekAuth`), so an authentication-side change stays a single-file edit. The tests cover the projection fold (pricing helpers, peak windows, unpriced models, registration wiring), the balance read (HTTP normalization, authorization outcomes), the observable sources and their seams (projection following, display movement, polling lifecycle), the component (rows, refresh, rail glyph), and the node half on a real cordis context. The browser half's full-context registration spec lives in the harness checkout.

## Known Limitations and Deferred Work

- The balance row reads the DeepSeek API-key route. The endpoint accepts a `provider` label, but the widget does not expose a route selector; a multi-provider deployment cannot choose another route from the widget.
- The default price table is a static snapshot of the current official V4 CNY schedule (including the Beijing workday peak windows). The deployment must override `config.prices` when the provider changes rates — verify against the provider's current pricing page.
- Per-request fees come from the tool log: a multi-query `web_search` whose merged result is non-empty charges every query, including one that returned nothing; a failed `web_search` / `web_fetch` call charges nothing even when some of its requests succeeded.
- The server-side search provider runs one auxiliary model turn per query and does not record that turn's token usage in the session log, so the widget cannot price those tokens: the request fee is zero, and only the main conversation's tokens are counted.
- Automatic search is priced as the server-side (free) provider. On a non-DeepSeek model route the harness falls back to the direct Search API, whose per-request fee the widget does not charge; pin `searchProvider: deepseek-search-api` in that deployment.
- The web provider selection is read when the plugin loads; changing it in the settings page changes the next web call, but the widget's request pricing follows only after the plugin reloads.
- A provider-billed reasoning surcharge is not modeled separately: the adapter reports `outputTokens` already including reasoning tokens, so only the four billed usage fields are priced.

## License

MIT
