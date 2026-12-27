# OpenRouter Prices for DeepSeek Harness

[По-русски](README.ru.md) · [MIT License](LICENSE)

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) plugin
that shows OpenRouter provider-level prices, speed, latency, live availability and
image support for DeepSeek models — and lets you pin the upstream provider with
one click.

![OpenRouter Prices panel](assets/panel-preview.png)

> The screenshot uses synthetic demo balances, spend and token figures. Provider
> names and per-token prices are examples too.

## Why this plugin

OpenRouter balances requests between upstream providers, normally by per-token
price. For coding agents the same long conversation is resent on every turn, so a
large share of input tokens can be cache reads. A provider with a low fresh-input
price may therefore be much more expensive for a cache-heavy workload.

OpenRouter Prices presents cache-read, fresh-input and output prices next to an
**effective price for a cache-heavy token mix**, then adds the live stats needed
to choose a provider.

## Features

- **Provider table** for the selected model snapshot: cache-read, input and output
  prices per 1M tokens, effective cost, discount, throughput (tokens/s), p50–p90
  latency, recent availability and sample count.
- **DeepSeek model groups**: V4.1 Flash (images supported) and V4 Pro (text only).
  The list of available Flash/Pro snapshots is discovered from OpenRouter.
- **Pin the upstream provider**: click a provider row. The plugin runs a
  loopback-only relay at `127.0.0.1:47113/pin` that adds
  `provider.only = [<tag>]` and `allow_fallbacks = false` to chat-completions
  requests. The selected provider is stored in memory and in `state/pin.json`.
- **Standard OpenRouter routing**: a checkbox disables the pin and lets OpenRouter
  choose a provider with fallbacks.
- **Image capability probe** (`Проверить фото`): sends a small image request to
  each provider and marks providers that reject image input. This is an explicit,
  paid action.
- **Live connectivity probe** (`Проверить связь`): sends a short request to each
  provider. This is also an explicit, paid action.
- **Two optional balance cards**: OpenRouter credits/spend and the official
  DeepSeek account balance/spend. They use existing DSH credentials or
  `OPENROUTER_API_KEY`; no extra account setup is required beyond what DSH
  already has.
- **Russian UI** with English and Russian plugin metadata.

## Requirements

- DeepSeek Harness with plugin support. The panel was developed and tested on DSH
  `0.2.2-rc.5`; it is also installed and loads on DSH `0.4.0-rc.1` in the
  author's setup.
- `OPENROUTER_API_KEY` in the DSH environment (for the desktop app, normally
  `~/.dsh/.env`). It is required for provider statistics, account data and for
  DSH's OpenRouter route itself.
- The standard `llm-pi-ai` and `agent-default-model` rows in the DSH profile. The
  plugin creates or updates an `openrouter-active-<model-key>` route through
  DSH's `configEditor` when you pin a provider.
- A free local TCP port `47113`. It can be changed with `DSH_ORV_PIN_PORT`; the
  plugin writes the matching base URL into the route it creates.

## Installation

### From GitHub

In the DSH desktop app open **Plugins → Add plugin** and install the repository
package spec:

```text
github:lannonrehberg-collab/dsh-plugin-openrouter-prices
```

Or from a shell with the DSH CLI:

```bash
dsh plugin --profile desktop add github:lannonrehberg-collab/dsh-plugin-openrouter-prices
```

Make sure the bundle is enabled in the profile (the plugin manager normally does
this during installation), then reload the plugin or restart the app.

### From a local checkout

Use **Plugins → Add plugin** and select this directory, or add a `link:`
dependency in the profile through the DSH plugin manager. The package metadata is
in `package.json`; no build step is required.

## Setup and use

1. Put `OPENROUTER_API_KEY` into the DSH environment. Never put it in this
   repository.
2. Open the **OpenRouter Prices** panel from the DSH sidebar.
3. Pick a model snapshot (newest Flash is the default; V4 Pro is text only).
4. Click a provider row to pin it. On the first switch the plugin creates or
   updates the OpenRouter route and may make it the default model route. Read the
   confirmation message before relying on the switch.
5. Use the **Стандартный путь OpenRouter** checkbox to return to automatic
   provider selection.
6. `Проверить фото` and `Проверить связь` spend a small amount on your OpenRouter
   key. `Обновить` only reads prices and statistics.

The plugin does not contain or print API keys. If no provider statistics are
returned, the panel shows a password field for an optional OpenRouter key; a key
entered there is kept only in this browser's `localStorage` and sent only to the
same-origin plugin endpoint, which forwards it to OpenRouter.

## How the effective price is calculated

```text
effective cost = cachePrice × cacheShare
               + inputPrice × freshInputShare
               + outputPrice × outputShare
```

The default `PROFILE` in `lib/client.js` is a cache-heavy agent profile (about
99.1% cache reads, 0.6% fresh input, 0.3% output). It is an estimate of a typical
workload, not a bill. Change `PROFILE` for your own token mix and refresh the
`total` values in `providers-catalog.json`. The provider list and per-token
prices in the panel come from OpenRouter's live `/models/<id>/endpoints` API.

The bundled `providers-catalog.json` is a point-in-time snapshot used to resolve
model keys and provider tags when a route is created. The newest snapshot is
always shown from OpenRouter's live model list, but switching a snapshot that is
not present in the catalog returns an explanatory error. Rebuild the catalog
when you need another DeepSeek snapshot.

## Privacy and security

- No API keys, account credentials or personal access tokens are stored in the
  plugin source or in the client bundle.
- `OPENROUTER_API_KEY` is read on the host from the DSH environment. The
  browser-only path never embeds a fallback key.
- The optional key field in the panel is stored only in the browser and is sent
  only through the same-origin `/api/openrouter-prices/proxy` route to
  OpenRouter.
- The official DeepSeek account card reads DSH's existing
  `deepseek-account-platform/default` credential on the host. The credential is
  never returned to the browser; only balances and spend totals are sent.
- The pin relay listens on loopback only and allows only OpenRouter model-list,
  endpoint and chat-completions paths. It uses the incoming DSH bearer token or
  the host's `OPENROUTER_API_KEY`.
- The plugin has no telemetry. Runtime files `state/pin.json` and
  `switch-journal.log` contain the selected provider, model and switch metadata,
  not prompts or credentials.

## Limitations

- The bundled catalog covers DeepSeek V4.1 Flash and V4 Pro snapshots only. New
  models or renamed snapshots need a catalog update.
- The effective-price shares are hard-coded defaults, not a settings UI.
- V4 Pro is text only; image probing is disabled for it.
- A pinned provider uses `allow_fallbacks: false`, so if that provider is
  unavailable the request fails instead of silently moving to another provider.
  The connection-health column and probe button are decision aids, not an SLA.
- Prices, provider availability, latency and image support are supplied by
  OpenRouter and can change between refreshes.
- The interface is in Russian.

## Related projects

The DSH ecosystem already has several OpenRouter routing and monitoring plugins.
Useful projects to compare against this one:

- [MoRanYue/dsh-openrouter-providers](https://github.com/MoRanYue/dsh-openrouter-providers)
  — choose allowed providers or an order, quantizations and service tiers in the
  plugin settings.
- [creekmoon/dsh-openrouter-provider-router](https://github.com/creekmoon/dsh-openrouter-provider-router)
  — pin each model to an ordered list of providers, with a comparison table.
- [xuan666-lab/dsh-openrouter-provider-advisor](https://github.com/xuan666-lab/dsh-openrouter-provider-advisor)
  — rank providers by cost, speed, context and reliability, then switch the route.
- [Boomerangz/dsh-openrouter-live](https://github.com/Boomerangz/dsh-openrouter-live)
  — OpenRouter provider with a live model list, prices and spend tracking.

This project's focus is narrower: a provider-level price table for the current
DeepSeek model, an effective price for a cache-heavy workload, live latency and
health data, image-capability checks, manual one-click pinning, and the two
balance cards in one panel.

## License

MIT. See [LICENSE](LICENSE).
