# DBX plugin platform

DBX plugins are optional, versioned `.dbxp` packages. They can add native backend behavior, sandboxed workbench UI, saved connection types, and filesystem providers without increasing the base DBX installation size. Declarative extension metadata consumed at build time lives here as well.

New plugin developers can read the official [Chinese documentation](https://dbxio.com/cn/docs/plugin-development) or [English documentation](https://dbxio.com/en/docs/plugin-development). The source files are also available as [Chinese MDX](../docs/content/docs/plugin-development.cn.mdx) and [English MDX](../docs/content/docs/plugin-development.mdx); the lower-level Chinese CLI walkthrough remains available in [`GETTING_STARTED.zh-CN.md`](./GETTING_STARTED.zh-CN.md).

Install the precompiled development CLI without cloning or compiling DBX:

```bash
npm install --global @dbx-app/plugin-cli
```

Marketplace listing pull requests go to `t8y2/dbx-store`. Plugin host, SDK, CLI, schema, documentation, and official-example changes go to `t8y2/dbx`. Ordinary plugin source stays in the plugin author's own repository.

The platform contract is manifest v1 + Host API 1.x + sidecar protocol v1. The source code for a plugin may live in this repository or in a separate repository; DBX installs only the built package.

## Repository layout

- `manifest.schema.json` — editor/CI schema for manifest v1.
- `marketplace.schema.json` — editor/CI schema for marketplace catalog v1.
- `sdk/rust/dbx-plugin-sdk` — Rust sidecar SDK.
- `sdk/go/dbx-plugin-sdk` — Go sidecar SDK.
- `sdk/cli` — Rust source for the `dbx-plugin create/package` CLI published as `@dbx-app/plugin-cli`.
- `sdk/packager` — deterministic `.dbxp` packager plus repository-side Ed25519 signing.
- `sdk/templates/github/plugin-release.yml` — caller template for multi-platform unsigned release candidates.
- `examples/hello-workbench` — complete connection provider + native sidecar + sandboxed workbench example.
- `RELEASING.md` — source ownership, release assets, official-store submission, and review workflow.
- `SIGNING.md` — repository-signing trust model, key rotation, and future author-attestation boundary.
- `connection-types/` — build-time registry for every DBX connection target, including databases, data services, message queues, and service registries.
- `dialects/` — SQL dialect descriptors, type catalogs, DDL templates, and metadata rules.
- `mappings/` — cross-dialect type mapping rules.
- `jdbc/` — legacy JDBC sidecar retained during migration to manifest v1; connects through vendor JDBC drivers and custom JDBC URLs.

Create a frontend-only universal plugin or a complete Rust/Go plugin project:

```bash
dbx-plugin create my-ui-plugin --template frontend
dbx-plugin create my-rust-plugin --template rust
dbx-plugin create my-go-plugin --template go
```

All generated projects include sandbox workbench UI, localized manifest metadata, `.dbxp` packaging configuration, and a GitHub Release workflow. Rust and Go templates additionally include a native sidecar and multi-platform build matrix; frontend-only projects publish one `universal` package.

## Source, package, and installation

These are separate artifacts:

1. **Source repository** — plugin authors build and test here or in another repository.
2. **`.dbxp` artifacts** — plugin CI publishes unsigned review candidates; the repository operator signs approved candidates and publishes the installable assets.
3. **Installed plugin** — DBX verifies and extracts the package under its plugin store.

Optional plugins are not bundled into the DBX base package. Installing SSH, SFTP, OpenDAL, or another future plugin increases only the local plugin store size.

## Marketplace and repository model

The Plugin Center separates three concerns:

- **Marketplace** aggregates enabled repositories, searches and filters catalog metadata, selects the current platform artifact, and installs or updates it.
- **Installed** manages the local plugin lifecycle and opens connection providers, workbenches, and filesystem providers.
- **Settings** manages local `.dbxp` installation, custom repositories, development-only unsigned packages, and advanced repository trust.

Repository configuration is persisted under the plugin store in `.repositories.json`. DBX always exposes one managed `dbx-official` repository backed by the official catalog:

```text
https://raw.githubusercontent.com/t8y2/dbx-store/main/catalog/index.json
```

The official URL is part of the DBX client contract and cannot be edited in Plugin Center settings. Official repository signing public keys are built into DBX; release builds may append rotation keys with `DBX_PLUGIN_MARKETPLACE_TRUSTED_KEYS_JSON`. Custom repositories use user-managed repository keys. The official repository accepts only DBX-managed keys, so adding a custom key cannot impersonate an official package.

Catalog v1 is defined by `marketplace.schema.json` and includes repository metadata, localized plugin metadata, searchable tags, permissions, versions, release notes, and target artifacts. Each artifact declares `signingKeyId`. DBX first selects the exact current target and then falls back to `universal`. Artifact URLs may be relative to the catalog URL. DBX enforces a 4 MiB catalog limit and a 512 MiB package limit, resolves only HTTP(S) URLs, limits redirects, isolates repository failures, verifies the catalog-declared size and SHA-256, then requires the package Manifest ID, version, publisher, permissions, and Ed25519 key ID to match the reviewed catalog before activation.

The optional root-level `compatibility` array lets a catalog state, per plugin version, the engine requirement copied from that package's manifest (`dbx`, `hostApi`). DBX evaluates it against the running app and host API and annotates the matching version as incompatible, so an outdated DBX can show "requires a newer DBX" and keep the update out of the update badge and automatic updates instead of offering an update that cannot install. The same verdict carries `upgradeRequired`: `false` means upgrading cannot satisfy the requirement (an upper bound such as `<0.7.0`, an exact older version, or a host API range this build does not advertise), so the UI shows "incompatible" without an "Upgrade DBX" entry. The array is root-scoped because plugin and version objects are parsed strictly by older clients; entries that do not resolve to a listed plugin/version, or whose requirement does not parse, are ignored rather than failing the whole catalog. The package manifest stays the authoritative gate: an install that still reaches it is rejected before any runtime teardown.

Run the live official-store smoke test with:

```bash
cargo run -p dbx-core --no-default-features --example plugin_marketplace_smoke
cargo run -p dbx-core --no-default-features --example plugin_marketplace_smoke -- <plugin-id> [version]
```

Without a plugin ID the smoke test verifies catalog availability and parsing. With a listed plugin ID it additionally downloads, verifies, installs, and reports the trusted signing key.

### Review and signatures have different jobs

- **Human review** decides whether a plugin is allowed into a curated catalog and whether `verified` may be shown.
- **Catalog SHA-256** proves that the downloaded release asset is the exact artifact selected by the reviewed catalog.
- **Ed25519 repository signing** proves that the installed package is exactly the artifact approved and published by that repository.
- **Runtime permissions and host boundaries** limit what the plugin UI can request after installation.

Review alone cannot protect an already approved download URL from later replacement. A signature alone does not mean the plugin is safe or reviewed; it only authenticates the signer and bytes.

### Recommended repository ownership

Keep the host, SDK, schemas, packager, and minimal examples in `t8y2/dbx`. The official catalog and review metadata live in the separate [`t8y2/dbx-store`](https://github.com/t8y2/dbx-store) repository:

```text
t8y2/dbx-store
├── plugins/              # reviewed metadata submissions
├── publishers/           # publisher identity and review records
├── revoked.json          # revoked versions or signing keys
├── catalog/index.json    # generated catalog v1
└── .github/workflows/    # schema, review, hash, and publish gates
```

Plugin source code may remain in independent author repositories. Author CI builds one unsigned `.dbxp` candidate per target and publishes it to GitHub Releases, a CDN, or object storage. The reusable release workflow emits `release-candidates.json` with Manifest identity plus verified candidate metadata. After review, the repository signing workflow signs the accepted bytes and publishes final artifacts and metadata; the catalog Git repository should not accumulate binary packages.

The same protocol supports future commercial deployment without changing package format: a public official repository, user-added third-party repositories, managed enterprise repositories with organization policy, and fully offline catalog/package mirrors. Credentials for private repositories must enter a secret-store-backed request layer rather than `.repositories.json`.

## Package layout

```text
example-1.0.0-darwin-arm64.dbxp
├── manifest.json
├── checksums.json
├── signature.json                 # required except explicit development installs
├── bin/
│   └── darwin-arm64/
│       └── example-plugin
├── assets/
│   ├── plugin.svg
│   └── connection.svg
└── ui/
    ├── index.html
    └── assets/...
```

`.dbxp` is a ZIP container with stricter rules:

- every file except `checksums.json` and `signature.json` must be covered exactly once by SHA-256 checksums;
- absolute paths, parent traversal, duplicate entries, symlinks, oversized entries, and decompression bombs are rejected;
- installed versions are immutable;
- activation records select the current version and support rollback;
- install, rollback, uninstall, and trust-store mutation share a filesystem lock;
- marketplace and normal local installs require a signature from a trusted Ed25519 repository key;
- unsigned packages require the explicit development-install toggle.

## Manifest v1

Add the schema to a manifest for editor validation:

```json
{
  "$schema": "../../manifest.schema.json",
  "manifest_version": 1,
  "id": "vendor.example",
  "name": "Example",
  "icon": "assets/plugin.svg",
  "version": "1.0.0",
  "source": "https://github.com/example/dbx-plugin",
  "homepage": "https://example.com/dbx-plugin",
  "engines": {
    "dbx": ">=0.5.68",
    "host_api": "^1.0"
  }
}
```

The runtime also validates semantic versions, engine ranges, IDs, contribution references, field types and bindings, entrypoint containment, current-platform binaries, and required backend/UI entrypoints. The JSON schema improves authoring but is not the security boundary.

### Entrypoints

```json
{
  "entrypoints": {
    "backend": {
      "executable": "bin/darwin-arm64/example"
    },
    "ui": {
      "root": "ui",
      "entry": "ui/index.html"
    }
  }
}
```

Use `stdio-jsonl` for ordinary request/event traffic. Use `stdio-framed` when PTY, SFTP, file transfer, or another feature needs binary channels. The workbench bridge transfers plugin-UI binary payloads as transferable `ArrayBuffer`s in both directions (8 MiB per message; chunk larger transfers), so UI-side binary traffic no longer pays a base64 round trip.

## Contributions

### `connection-provider`

A provider owns validation and connect/disconnect lifecycle for a saved non-SQL connection. DBX stores these as:

```text
ConnectionConfig
├── db_type: "plugin"
├── plugin_id
├── plugin_connection_provider
├── plugin_connection_type
├── common fields: name / host / port / username / password / database
├── external_config: provider-defined non-secret values
├── connection_secrets: provider-defined secrets
└── transport_layers: SSH jump / SOCKS / HTTP proxy
```

The provider-defined type, such as `ssh`, stays in `plugin_connection_type`; it does not extend DBX's exhaustive database enum.

Plugin authors may declare package-relative display metadata:

```json
{
  "name": "Example plugin",
  "icon": "assets/plugin.svg",
  "contributions": [
    {
      "type": "connection-provider",
      "id": "vendor.example.connection",
      "label": "Example connection",
      "icon": "assets/connection.svg"
    }
  ]
}
```

DBX resolves connection display metadata in this order: provider `label` / `icon`, plugin `name` / `icon`, then provider ID and the built-in generic plugin icon. Declared icon files must remain inside the plugin package and use SVG, PNG, JPEG, GIF, WebP, or ICO. SVG is rendered through an image URL rather than injected into the DBX document.

Field bindings:

| Binding                                                    | Storage                                                          |
| ---------------------------------------------------------- | ---------------------------------------------------------------- |
| `name`, `host`, `port`, `username`, `password`, `database` | matching common `ConnectionConfig` field                         |
| `config`                                                   | `external_config[field.key]`                                     |
| `secret`                                                   | `connection_secrets[field.key]`, persisted outside `config_json` |

Password fields default to `secret` when `binding` is omitted. DBX validates required values and value types before calling the plugin. The plugin receives the hydrated connection only in its backend lifecycle request; the workbench UI receives a connection ID and non-secret navigation context.

Users can paste a full HTTP(S) URL into a text field bound to `host`. Typing the URL and leaving the field works too. For example, `https://example.org/jobs/` fills the host with `example.org`, a `port` binding with `443`, and visible `config` fields named `scheme` or `endpoint_protocol` and `context_path` or `base_path` with `https` and `/jobs`. The form respects the spelling of protocol options and uses an explicit port when provided. Otherwise HTTP defaults to 80 and HTTPS to 443. It warns if the path cannot be stored. Host-only providers keep their original input. Plain hosts, host-port pairs and URLs with credentials, queries or fragments are left unchanged.

Absent optional fields stay absent: when DBX hands the manifest to its own UI it omits `description`, `placeholder`, `default`, and `binding` for fields that do not declare them, and `"default": null` means "no default" exactly like omitting the key. Treat a missing value as unset — never as an empty string, and never as the literal text `null`, which is not a storable plugin value.

Well-known field keys: a `config`-bound field keyed `connect_timeout_secs` declares the plugin's own connect/handshake timeout and is the single source of truth for it. On save, DBX mirrors its resolved value (the declared `default`, or the value a user entered in the connection form) into the typed `ConnectionConfig.connect_timeout_secs` — the dialog's generic global/per-connection timeout radios do not apply to providers declaring this field. The host's `connection/test` and `connection/connect` RPC deadline follows the same resolved value (stored `external_config` first, then the declared `default`), so the deadline never fires before the plugin's own timeout; providers that do not declare the field keep the generic typed-timeout behavior. Declare it when your transport needs more than the generic built-in 10s default (e.g. SSH handshakes on slow links).

#### Local file fields

A `text`, `password`, or `textarea` field may declare `picker` when the user should choose a local file (private keys, keystores, credential files):

```json
{
  "key": "private_key_path",
  "label": "Private key path",
  "type": "text",
  "binding": "config",
  "picker": { "kind": "file", "accept": [".pem", ".key", ".ppk"], "content_field": "private_key" }
}
```

- **Desktop hosts** open a native picker and store the chosen **absolute path** in the declaring field. The plugin backend runs on the same machine, so it can read the file itself.
- **Browser hosts** cannot resolve a path on the user's machine, so the same action becomes an **upload**: DBX reads the selected file and stores its **content** in `content_field` (which must be a declared `text` / `password` / `textarea` sibling), and clears the declaring field. A picker without `content_field` is therefore desktop-only and stays hidden in the browser.
- Switching source clears the other one: choosing a path removes the uploaded content and vice versa. This matters for fields that are alternatives — a plugin that prefers `private_key` content over `private_key_path` must not keep serving a stale upload after the user re-picked a path.
- `kind` is `file` (default use case) or `directory` (desktop-only: a browser cannot hand a folder to the plugin). `accept` lists up to 16 filters as extensions (`.pem`) or MIME types (`text/plain`) and is passed to the native dialog and the browser file input unchanged. Uploads are capped at 1 MiB.

`picker` is additive; hosts older than the release that ships it reject the manifest, so keep `engines.dbx` at or above that release when the form relies on it.

#### Conditional fields

A field may declare `visible_when` and `required_when`. A leaf clause matches when the referenced sibling field holds a non-empty value listed in `one_of`; listed values may be strings, numbers, or booleans and are compared by canonical string form, so `false` and `"false"` both match a boolean `false`. Clauses compose with `all_of`, `any_of`, and `not`:

```json
{
  "key": "sudo_command",
  "label": "Sudo command",
  "type": "text",
  "visible_when": {
    "all_of": [
      { "field": "sudo_source", "one_of": ["custom"] },
      { "field": "read_only", "one_of": [false] }
    ]
  },
  "required_when": {
    "all_of": [{ "field": "sudo_source", "one_of": ["custom"] }, { "not": { "field": "read_only", "one_of": [true] } }]
  }
}
```

- `all_of` / `any_of` must contain at least one nested condition, nesting is limited to 8 levels and 64 nodes, and every referenced field must be a sibling declared by the same provider.
- Conditions cascade: while the field a clause reads is itself hidden, the clause does not count. A hidden container's stored default therefore cannot surface a grandchild field, and a hidden operand of `not` keeps the field dormant instead of lighting it up.
- DBX evaluates the same conditions for the dialog and for save/test/connect validation, so a manifest can never produce a form DBX itself rejects.
- Composite conditions were added after the single-clause contract; keep `engines.dbx` at or above the DBX release that ships them if the form relies on them.

Lifecycle methods receive:

```json
{
  "provider": { "id": "vendor.example.connection", "databaseType": "example" },
  "connection": { "id": "...", "db_type": "plugin", "...": "..." },
  "runtime": { "host": "127.0.0.1", "port": 49152 }
}
```

`runtime.host` and `runtime.port` are the final endpoint after DBX transport layers. A protocol plugin must connect to this endpoint instead of rebuilding DBX tunnels itself.

##### Static tunnel for endpoint-based providers

Providers that declare no `host`/`port` binding and keep their server in an HTTP(S) endpoint field (S3 Browser's `endpoint` + `endpoint_protocol`, an `endpoint` URL) can also be used with a static tunnel. DBX reads the endpoint from the first non-empty `config`-bound field among `endpoint`, `endpoint_url`, `endpointUrl`, `server_url`, `serverUrl`, `base_url`, `baseUrl`, and `url` in `connection.external_config` (the field's manifest default when the value was never set), applies `endpoint_protocol` / `endpointProtocol` (`http` or `https`), and tunnels to that host and port — 80 for `http` and 443 for `https` when the endpoint carries no port.

While such a tunnel is active, the lifecycle payload rewrites `connection.external_config.<field>` to the local tunnel endpoint (`runtime.host`:`runtime.port`; a URL keeps its scheme and path). Only the ephemeral payload changes; the saved connection is never modified.

Limitation: an `https` endpoint does not work through a static tunnel. The rewritten URL points at the tunnel's local address, so TLS validates the certificate against that address instead of the real host and fails. Use an `http` endpoint (the traffic still travels inside the encrypted tunnel), or declare `proxy_route`.

##### Transport proxy route for multi-endpoint targets

A static tunnel forwards exactly one remote endpoint. Protocols whose server advertises additional endpoints a client must dial (Kafka `advertised.listeners`, cluster discovery, etc.) cannot be served that way: the bootstrap endpoint connects, but every advertised broker is unreachable. Such providers declare `proxy_route` on the connection-provider contribution:

```json
{
  "type": "connection-provider",
  "id": "vendor.kafka.connection",
  "database_type": "kafka",
  "proxy_route": true
}
```

When transport layers are configured, DBX then delivers a SOCKS5 route instead of a static forward:

```json
{
  "provider": { "...": "..." },
  "connection": { "...": "..." },
  "runtime": {
    "host": "",
    "port": 0,
    "proxy": { "type": "socks5", "host": "127.0.0.1", "port": 49153, "username": "", "password": "" }
  }
}
```

- With SSH as the final transport layer the route is the hop's dynamic SOCKS5 endpoint (`ssh -D`); with a SOCKS5 proxy layer the route is that proxy, tunneled through any preceding layers. `username`/`password` are omitted when empty.
- `runtime.host`/`runtime.port` stay at the connection's logical endpoint, which the plugin should keep using as its seed/metadata source while dialing every endpoint through the SOCKS5 route. Credentials ride the same encrypted lifecycle channel as connection secrets and must never be logged by the plugin.
- Without the flag, transport layers keep the static-tunnel behavior, which requires the connection to resolve a single remote endpoint (`host`/`port` bindings, as the SSH and LDAP plugins declare, or an endpoint field as described above); DBX rejects plugin connections that would tunnel to an empty or invalid endpoint instead of timing out silently.

#### Connection dialog actions

Connection providers may add ordered custom actions before DBX-owned lifecycle buttons:

```json
{
  "actions": [
    {
      "id": "discover",
      "label": "Discover endpoint",
      "variant": "outline",
      "requires_valid_form": false
    }
  ]
}
```

- `actions` declares only custom button metadata. DBX invokes `connection/action` with the action ID; plugins cannot choose arbitrary RPC method names.
- `test`, `save`, and `save-and-connect` are host-owned actions. DBX adds them from provider capabilities and dialog mode, validates the form, persists secrets through its secret store, and invokes the fixed lifecycle methods.
- A custom action may run with an incomplete form only when `requires_valid_form` is `false`; DBX still validates declared field types, secret keys, and transport configuration.
- `when` accepts `always`, `create`, or `edit`. `variant` accepts `default`, `outline`, `secondary`, `destructive`, or `ghost`. `timeout_ms` is limited to 1-120000 ms.
- `close_on_success` controls whether the connection dialog closes after a successful custom action.

`connection/action` receives the normal provider lifecycle payload plus `action: { id }`. It may return a message and updates for declared fields:

```json
{
  "success": true,
  "message": "Endpoint discovered",
  "fieldValues": {
    "host": "db.internal",
    "port": 5432
  }
}
```

`fieldValues` may contain only fields declared by that provider and must match their declared types. `null` clears a field. The plugin cannot write arbitrary `ConnectionConfig` keys or bypass DBX-owned save, secret persistence, transport, and connection lifecycle logic.

### `workbench`

A workbench opens in a normal persistent DBX tab. The iframe is loaded with `sandbox="allow-scripts allow-forms"`, a restrictive CSP, no Tauri object, no parent DOM access, and no undeclared network access; `allow-forms` only restores `<form>` submit dispatch and is paired with CSP `form-action 'none'`, so navigating form submissions stay blocked — handle `submit` and call `preventDefault()` if the plugin UI must stay loaded. The host injects `window.dbxPlugin`:

Opening a saved plugin connection normally reuses its existing workbench. The
native **New Query** action instead creates a new tab with a fresh
`context.workbenchId` and `context.newQuery: true`. When invoked from a workbench
on the same connection, `context.sourceWorkbenchId` identifies the source tab so
the plugin can inherit its location without copying query results or document
drafts. Plugins should restore saved state by workbench id, initialize a new
query with blank/default input, and keep each tab's requests and editing state
independent. Restoring a tab must not automatically execute a query.

- `ready` / `context` / `locale` — `locale` is the current DBX locale such as `en` or `zh-CN`
- `theme` — `{ appearance: "light" | "dark", tokens }` with the resolved DBX design tokens; theme changes are pushed live through env updates, and the SDK applies them to the plugin document root
- `onContext(listener)` — context changes are pushed live; the iframe is not reloaded, so plugin UI state survives navigation
- `invoke(method, params, options)`
- `notify(method, params)`
- `sendBinary(channel, data)` — requires `host.binary`
- `readAsset(path)` / `readAssetUrl(path)`
- `openWorkbench(contributionId, context)` — requires `host.workbench`
- `setTitle(title)` / `getTitle()` — updates (pass `null` to reset) or reads the calling tab title; requires `host.workbench`
- `executeCommand(commandId, context?)` — executes one of this plugin's own declared commands through the same path a menu placement takes: `enablement` is re-checked, `presentation: "panel"` commands dock in the bottom panel and `presentation: "tab"` (default) commands open a workbench tab, with §4.1 singleton reuse. `context` merges over the command-declared context (reserved identity fields stay host-owned) and scopes `instance_key` `{{path}}` placeholders — declare `instance_key: "logs:{{connectionId}}"` to get one panel instance per connection; a template that cannot resolve falls back to its literal. Resolves `{ error }` for expected outcomes (unknown command, enablement-blocked); requires `host.workbench`
- `openFilesystem(providerId, context)` — requires `host.filesystem`
- `getPlanCapabilities(connectionId)` / `explainPlan(request)` — reads an estimated execution plan for one connection; requires `host.plans:read`, see [Estimated execution plans](#estimated-execution-plans)
- `getTableMetadata({ connectionId, database?, schema?, table })` — reads narrow schema metadata for one table on an already-open connection; requires `host.schema:read`, see [Table Schema Metadata](#table-schema-metadata)
- `connections.getEditFields(connectionId)` / `connections.openEdit({ connectionId, fields? })` — discover field descriptors for the saved connection’s form and open an optional edit draft for user review. Requires `host.connections:edit` and `capabilities.connectionEditApi` (Host API 1.5). Field discovery contains no saved values. DBX applies the draft when the user saves it.
- `queryData({ connectionId, database?, schema?, sql, maxRows?, timeoutMs? })` — runs one read-only SQL statement on a connection the user granted to the plugin; requires `host.data:read`, see [Read-only data queries](#read-only-data-queries)
- `storage` — `storage.get(key)` / `storage.set(key, value)` / `storage.delete(key)` persist small JSON state per plugin in `plugin-data/<id>`; requires `host.storage`; values cap at 256 KiB and the whole store at 1 MiB, bulk data belongs in the sidecar's `DBX_PLUGIN_DATA_DIR`
- `ai.openConversation({ title, prompt, context, send?, mode? })` — opens a plugin conversation in the built-in DBX AI panel; requires `host.ai`; `mode` defaults to `ask` for snapshot compatibility, while `mode: "agent"` uses live tools on the context's open plugin connection when available. `title` caps at 200 characters, `prompt` at 32000, and `context` at 2 MiB, and `send` defaults to `false` so pass `true` to start the analysis immediately. The host copies the snapshot into the conversation as history data and never hands model output or model configuration back to the plugin through this conversation API
- `ai.listProviders()` / `ai.discoverModels(configId)` — require `host.ai` and `capabilities.aiModelDiscovery`. List API providers including those without configured models, and fetch models using credentials retained by the host. Manual model IDs are accepted by text generation without changing global defaults.
- `ai.listModels()` — requires `host.ai` and `capabilities.aiCompletion`. Returns only `{ configId, name, model, isDefault }` for configured API models. No endpoints, keys, headers, or CLI environment are exposed. CLI agents are excluded from text completion.
- `ai.generateText({ configId, model, prompt, task?, reasoningEffort? })` — requires `host.ai` and `capabilities.aiCompletion`; prompts are nonempty and limited to 100000 characters. The desktop host asks for confirmation naming the plugin and selected model before each send, resolves credentials itself, and returns plain text (up to 16000 characters). No tools or file writes are enabled. One generation per workbench may run at a time. Provider failures return a generic error to avoid leaking secrets. Old hosts may omit these methods/capability. `ai.generateTextStream(...)` takes the same options plus `requestId`, with the same `reasoningEffort` semantics.
- `ai.getEffortCapability({ configId, model })` — requires `host.ai` and `capabilities.aiReasoningEffort`. Returns the selected API model's effort capability — `{ kind: "enum", options, default, source }`, `{ kind: "integer", min, max, step, default, specialValues?, source }`, `{ kind: "boolean", default, source }`, `{ kind: "freeText", placeholder?, source }`, or `{ kind: "unsupported" }` — the same metadata the built-in AI panel uses, with no endpoints, keys, or headers. Like model discovery, resolving the capability may query the provider for model metadata with host-retained credentials, without the plugin's prompt. `reasoningEffort` accepts one of that capability's selections (`{ kind: "providerDefault" }`, `{ kind: "disabled" }`, `{ kind: "enum", value }`, `{ kind: "integer", value }`, `{ kind: "boolean", value }`, or `{ kind: "text", value }`). Omit it (or pass `null`) to leave DBX's existing provider configuration unchanged. `providerDefault` is an explicit runtime selection — it asks for the provider's default reasoning behavior and, matching the built-in assistant, can suppress DBX's legacy thinking toggle on OpenAI-compatible chat providers; `disabled` turns reasoning off where the model offers it. For explicit selections the host resolves the model's capability before generating and rejects a selection the model does not offer instead of silently downgrading it.
- `ai.setRecommendations({ context, items })` / `ai.clearRecommendations()` — updates the context-aware quick-question chips shown by the global DBX AI panel; requires `host.ai`. Each item is `{ id, label, prompt, order? }`, supports `{{path.to.value}}` placeholders resolved against the supplied context, and is capped at five visible items. Recommendations belong to the current workbench instance and are not persisted into conversation history. Use `ai.openConversation()` when a user clicks a recommendation; DBX sends the selected prompt through the same snapshot safety boundary.
- `capabilities` — `{ downloadFile, planApi, schemaMetadataApi, dataApi, connectionsApi, storage, ai, aiModelDiscovery, aiCompletion, aiReasoningEffort, aiRecommendations, observations }` advertised in the init message; a missing or `false` entry means that Host API group is unavailable on this host, so gate the matching call on it instead of probing with a request
- `onEvent(listener)` — events are forwarded only with `host.events`
- `onBinary(listener)` — binary frames are forwarded only with `host.binary`; listeners receive `{ channel, data: Uint8Array }`
- `onHostEvent(listener)` — structured host activity (`query.*`, `connection.*`, `ai.*`, `transfer.*`, `plugin.*`) for observability plugins; each event kind is registered to one `host.observe:*` permission (see the table in `plugins/examples/activity-monitor/README.md`), and the plugin also needs the `observations` capability. Only registered kinds are delivered — an unknown kind fails closed rather than inheriting its prefix's permission. Events carry `{ id, tsMs, kind, connectionId?, database?, payload }`; SQL/args/results/deltas/error messages are capped at 16 KiB with a `<field>Truncated` marker, and the host applies the same bound to any other oversized string. `transfer.progress` is content-free (allow-listed ids, state, counters, timings, object names). Sidecars receive the same events as id-less `host/observation` notifications only while already running — observing never activates a plugin. Native batches publish `query.started` and the terminal `query.finished` with `scope: "batch"` (`batchComplete: true` on the terminal one) and one `query.finished` per reported statement with `scope: "statement"`.
- `onHostGap(listener)` — explicit drop notices (`{ skipped }`) when the bounded observation bus falls behind. Ids are host-global while delivery is permission-filtered, so `id` gaps are not drops. Sidecars receive `host/observation_gap` notifications instead.

The sandbox default is no network access at all. A plugin may declare per-origin permissions such as `host.network:https://api.vendor.com` (https only, no path, at most 8 origins, duplicates rejected); declared origins — and only those — are added to the sandbox `connect-src`, so reviewers can see exactly which services the plugin UI may call.

All backend calls are rebound to the owning plugin ID by the host. A plugin UI cannot invoke another plugin.

### Official UI kit and theming

Every sandbox document ships with a small official component kit built on the DBX design tokens, so plugin UI follows light/dark mode and custom palettes automatically:

```html
<button class="dbx-btn dbx-btn--primary">Connect</button>
<input class="dbx-input" placeholder="Endpoint" />
<span class="dbx-badge">Ready</span>
```

Available classes: `dbx-card`, `dbx-section-title`, `dbx-btn` (`--primary` / `--danger` / `--ghost`), `dbx-label`, `dbx-input`, `dbx-select`, `dbx-textarea`, `dbx-hint`, `dbx-row` (label + field grid), `dbx-table`, `dbx-badge`, `dbx-link`. Custom plugin CSS can use the same `var(--color-*)` tokens; `document.documentElement.dataset.dbxTheme` reflects the current appearance.

Plugin-authored names, descriptions, contribution labels, form-field text, and select-option labels can be localized through `manifest.json > localizations`. DBX selects the exact current locale first, then its base language, and finally falls back to the manifest's default text:

```json
{
  "localizations": {
    "zh-CN": {
      "name": "示例插件",
      "contributions": {
        "vendor.example.connection": {
          "label": "示例连接",
          "fields": {
            "host": { "label": "主机", "placeholder": "请输入主机" },
            "mode": { "options": { "readonly": "只读" } }
          }
        }
      }
    }
  }
}
```

### `result-view`

A result view contributes a plugin-rendered visualization for query results. DBX shows one toolbar button per installed view next to the result grid; clicking it opens a plugin tab that renders the plugin's UI entrypoint with the current result as context:

```json
{
  "type": "result-view",
  "id": "vendor.example.graph",
  "label": "Graph"
}
```

A result view declares display metadata only: it carries no UI of its own and never names a workbench. The opened contribution id reaches the plugin UI in the init payload (`dbx-plugin-init` detail `contributionId`), so a plugin that declares several result views selects the matching one inside its single UI entrypoint.

The `context.result` snapshot is bounded — `{ columns, rows (<= 500), truncated }` plus `sql`, `connectionId`, `database`, and `schema`. Plugins that need more rows can re-run a read-only statement with [`queryData`](#read-only-data-queries) (requires `host.data:read` and the user's consent for that connection). Requires a UI entrypoint.

### `context-menu`

A context-menu entry is rendered **natively** by DBX (no sandbox iframe, native theme and keyboard behavior) in the declared menu surface. Supported Sidebar Tree surfaces are `connection` (saved connections), `table` (concrete tables), and `routine` (stored procedures and functions). Object Browser integration is not part of this contribution surface yet.

```json
{
  "type": "context-menu",
  "id": "vendor.example.inspect",
  "label": "Inspect endpoint",
  "menu": "connection"
}
```

For a table-scoped action, declare `menu: "table"`:

```json
{
  "type": "context-menu",
  "id": "example.inspect-table",
  "label": "Inspect table",
  "menu": "table"
}
```

A context-menu item can instead declare a host-handled Workbench action:

```json
{
  "type": "context-menu",
  "id": "vendor.example.generate",
  "label": "Generate test data",
  "menu": "table",
  "action": {
    "type": "open-workbench",
    "workbench": "vendor.example.main"
  }
}
```

The `workbench` reference must identify a `workbench` contribution in the same plugin manifest. This declarative action is resolved by the host and does not invoke the plugin backend.

To provide state-dependent items and one level of native submenus, set `"dynamic": true` on a `context-menu` contribution. This requires a backend entrypoint. On each right-click, DBX calls `contextMenu/resolve/<id>` with the same non-secret `{ connection }`, `{ table }`, or `{ routine }` envelope used by legacy actions, plus the current `locale`; connection menus also include `ownerPluginId` when the connection belongs to a plugin. A plugin can return an empty menu for connections or dialects it does not own (for example by checking `routine.dbType`). Return `{ "items": [...] }`; returning an empty array hides the contribution. For example:

```json
{
  "items": [
    {
      "label": "Tunnels",
      "children": [
        { "label": "Manage port forwards", "action": { "type": "open-workbench", "workbench": "ssh.tunnels", "presentation": "dialog" } },
        { "label": "Start saved tunnels", "action": { "type": "invoke", "id": "start-all", "reopenConnectionOnMissing": true } }
      ]
    }
  ]
}
```

Each item accepts `label`, optional `visible`, `enabled`, `checked`, and either `action` or `children`. Children may not contain another submenu. An `invoke` action calls the declared contribution's existing `contextMenu/<id>` backend method with the original envelope plus `itemId`; the host never executes an arbitrary method supplied by the resolver. For connection items, `reopenConnectionOnMissing: true` retries once after DBX restores that plugin connection when the backend reports `Connection is not active`; omit it for actions that do not need an open connection. An `open-workbench` action must target a workbench declared by the same plugin. Dynamic menu items may add `"presentation": "dialog"` to that action to show the workbench in a modal over DBX; without it the workbench opens in a tab. The host limits response size and resolution time; invalid or failed responses contribute no items. Existing static context-menu contributions continue to work unchanged.

For legacy entries without `action`, clicking a connection item dispatches `contextMenu/<id>` with the existing non-secret connection summary (`{ id, dbType, name, database }`) under `connection`. Clicking a table item uses the same backend method and dispatches:

```json
{
  "table": {
    "connectionId": "connection-id",
    "database": "example",
    "schema": "public",
    "table": "users"
  }
}
```

`database` and `schema` are optional and are omitted when the selected database does not expose those scopes. The table context contains object identity only; it never contains credentials, connection strings, or raw connection configuration.

Clicking a routine item (`menu: "routine"`, shown on `procedure` and `function` nodes) dispatches:

```json
{
  "routine": {
    "connectionId": "connection-id",
    "database": "example",
    "schema": "public",
    "routine": "calc_total",
    "routineType": "PROCEDURE",
    "packageName": "billing_pkg",
    "dbType": "mysql"
  }
}
```

`database`, `schema`, `packageName` (present for package members), and `dbType` are optional and omitted when unavailable. `routine` is always the canonical object name rather than the display label.

For a declarative `open-workbench` action, DBX passes the current connection summary as Workbench context for `menu: "connection"`, the stable `TableContext` object directly for `menu: "table"`, and the stable `RoutineContext` object directly for `menu: "routine"` (without the backend envelope). Connection context includes only `id`, `dbType`, `name`, and `database`; the host may also provide the standard `connectionId` for tab association. Neither path includes `host`, `port`, `username`, `password`, a connection string, or raw connection configuration. Reopening the same Workbench refreshes it with the latest invocation context.

#### Declarative launch options (`options_action`)

A dock `command` contribution's `open-workbench` action may declare `options_action: "<sidecar method>"` (context-menu entries cannot: their action form has no such field, and unknown fields are rejected at manifest validation). Before offering launch targets, the host invokes that method with the current UI locale so labels arrive localized:

```json
{ "locale": "zh-CN" }
```

The sidecar answers:

```json
{
  "entries": [
    { "label": "Local terminal", "description": "Default shell: /bin/zsh", "context": {} },
    { "label": "zsh", "description": "/bin/zsh", "context": { "shell": "zsh" } }
  ]
}
```

- `context` is opaque plugin payload: it is merged into the host-authored Workbench context of the panel opened for that entry, and the host never interprets it.
- A command declaring `options_action` owns the picker: the host's generic replay item hides while `options_action` is declared and does not come back if the sidecar fetch fails or returns nothing — the picker then simply has no launch entries.
- Plugins ignore the `locale` field safely if they do not localize.

A backend entrypoint is required only for legacy context-menu entries without a declarative action. Their `{ "message": "..." }` result continues to surface as a toast.

### `filesystem-provider`

A filesystem provider declares URI schemes, an optional icon, `root_uri`, and capabilities (`read`, `write`, `delete`, `rename`, `mkdir`). It is the reusable boundary for OpenDAL-like storage integrations: DBX owns the generic file-browser tab, while the plugin owns authentication, remote API calls, and provider-specific state. The provider icon is used for the saved connection in the sidebar and for its DBX tab; it falls back to the plugin-level icon when omitted.

A connection provider can set `filesystem_provider` instead of `workbench`. Opening that saved connection connects the plugin lifecycle and opens the DBX host file manager. A provider may declare both: DBX opens the custom workbench by default, and the sandboxed UI can call `openFilesystem(providerId, context)` with `host.filesystem` permission.

```json
{
  "type": "filesystem-provider",
  "id": "vendor.storage.files",
  "label": "Object storage",
  "icon": "assets/filesystem.svg",
  "schemes": ["s3"],
  "root_uri": "s3://bucket/",
  "capabilities": ["read"]
}
```

Host API 1.x defines these backend methods:

- `filesystem/list` receives `providerId`, optional `connectionId`, `uri`, optional pagination `cursor`, and a bounded `limit`. It returns `{ entries, nextCursor? }`.
- `filesystem/read` receives `providerId`, optional `connectionId`, `uri`, and bounded `maxBytes`. It returns `{ dataBase64, contentType?, truncated, etag? }` for preview-sized reads.
- `filesystem/write` receives `providerId`, optional `connectionId`, `uri`, `dataBase64`, `create`, `overwrite`, and optional optimistic-concurrency `etag`.
- `filesystem/createDirectory` receives `providerId`, optional `connectionId`, and `uri`.
- `filesystem/delete` receives `providerId`, optional `connectionId`, `uri`, and `recursive`.
- `filesystem/rename` receives `providerId`, optional `connectionId`, `sourceUri`, `targetUri`, and `overwrite`.

Every entry has `name`, canonical `uri`, `kind` (`file`, `directory`, `symlink`, or `other`), and optional `size`, `modifiedAt`, and `contentType`. DBX validates schemes, response sizes, base64, cursors, and entry metadata before the frontend sees a result.

Mutation methods return `{ success, message?, entry? }` and are rejected unless the provider declares the matching capability. Inline read/write payloads are capped at 4 MiB. The built-in file manager currently owns directory navigation, pagination, and bounded file preview. Large upload/download and PTY/SFTP streams use `stdio-framed` binary channels with plugin-defined transfer methods, chunk acknowledgements, cancellation, and progress events; they must not be encoded as one large JSON value.

### `mcp`

**The MCP tools mark.** Declaring this contribution (with a backend entrypoint) is what marks a plugin as *providing MCP tools*. Marked plugins get an "MCP tools" badge in the Plugin Center and the store, can be filtered there, and get a card in Settings → MCP → Capabilities where the user enables and authorizes their tools. A plugin without the contribution has no MCP surface and never appears in the MCP settings. Store catalogs should set `"mcpTools": true` on the plugin entry so the badge shows before install (see `marketplace.schema.json`).

A backend that implements the optional MCP tool bridge (`mcp/tools` + `mcp/call`, see "Tools for the built-in AI assistant" below) does not put its tools in front of anyone by itself: the built-in AI agent only sees a plugin after the user enabled it in the Plugin Center, and the external `dbx` MCP server (`dbx-mcp`) only sees plugins that opt in with `external_tools: true`. This optional contribution declares and tunes those surfaces:

```json
{
  "type": "mcp",
  "id": "vendor.ssh.mcp",
  "description": "Terminal and file tools over SSH connections.",
  "external_tools": true
}
```

#### Tool declarations for the external server

On the external server, users manage MCP tools per plugin in Settings → MCP → Capabilities: one switch per plugin, an access ceiling (read / read & write / full), and per-tool opt-outs. A plugin that sets `external_tools: true` must declare every tool it wants to expose there:

```json
{
  "type": "mcp",
  "id": "vendor.ssh.mcp",
  "external_tools": true,
  "toolsets": [
    { "id": "files", "title": "Files" },
    { "id": "shell", "title": "Remote shell", "description": "Run commands on the host" }
  ],
  "tools": {
    "sftp_list_dir": { "toolset": "files", "access": "read" },
    "sftp_upload": { "toolset": "files", "access": "write" },
    "ssh_exec": { "toolset": "shell", "access": "full" }
  }
}
```

- `tools` (required to expose tools with `external_tools: true`) declares, per tool name returned by `mcp/tools`, the highest `access` it can reach — `read` (no state change), `write` (ordinary changes), `full` (destructive or bulk changes) — and optionally its `toolset`. Up to 64 entries. **A tool `mcp/tools` lists without a declaration is never exposed on the external server**; MCP annotations are client hints, not a substitute. The declared level is authoritative: the host rewrites `readOnlyHint` / `destructiveHint` from it. Each call remains subject to the effective resource permissions and allowed connection scope.
- `toolsets` (optional) groups tools in the settings UI (`id` uses `[a-z0-9._-]`, `title` is required). Tools without a toolset join a default group.

A legacy manifest with `external_tools: true` but no tool access declarations remains compatible and receives a warning. Its drivers and built-in AI tools remain available under their existing gates, but no undeclared tool is exposed on the external MCP server. Authors must add per-tool `access` declarations to enable external exposure.

#### Sub-scopes (optional)

A plugin whose connections contain their own resources (Kubernetes namespaces, directories, …) can declare one sub-scope kind, so users can allow or restrict values per connection in Settings → MCP → Permissions, like databases for SQL connections:

```json
"scope": { "kind": "namespace", "title": "Namespace", "argument": "namespace", "list_method": "mcp/scopes" }
```

- `kind` (`[a-z0-9._-]`, not `database`) and `title` name the scope in the access-control tree.
- `argument` is the tool argument that carries the value. On every external call that includes it, the host checks scope admission and access for the bound connection before forwarding. Omitting it is allowed only when all sub-scopes are open and no named scope has a permission override or ceiling; otherwise the host returns `SCOPE_REQUIRED`. Full tools also follow the confirmation tier below.
- The sidecar must interpret the scope argument consistently with the host policy. The host trims and compares the declared argument value; it cannot detect a sidecar interpreting `*`, an empty value, or a parent path as access to all resources. Do not expand an authorized value into a broader scope; reject ambiguous values or require an explicitly authorized scope instead.
- `list_method` (optional) is a sidecar method returning `{ "values": [string] }` for a `connectionId`, used by the settings picker.

#### High-risk tools

Tools declared `"access": "full"` require full resource access. In Settings → MCP → Permissions → **Call safety**, users can require human confirmation for authorized high-risk calls, including calls at full access. With this policy, insufficient permissions are rejected before prompting; confirmation never elevates access. If confirmation is required but DBX Desktop is unavailable, the call is refused. Permissions and grants are checked again after confirmation.

Existing **Legacy temporary authorization** settings (`promptHighRiskSql=true` or v2 `confirm="full"`) retain their previous behavior until the user explicitly changes them: read/write access can confirm a high-risk plugin call, while full access does not prompt. New call-safety settings use `callConfirmation="high_risk"` / v2 `confirm="high_risk"` instead of reinterpreting the legacy flag. Use matching DBX and standalone MCP versions so both understand this policy.

Nothing is exposed until the user authorizes the plugin and picks a ceiling; tools above the ceiling stay hidden. After a plugin update, a tool that needs more than `read` and is new — or whose declared level rose since the user accepted it — stays hidden until the user confirms it, so an update cannot widen exposure silently.

With the default `external_tools: false`, only `id` is required in addition to `type`; exposing external tools also requires the tool access declarations above, while missing declarations produce a compatibility warning rather than disabling the plugin. `ai_tools` defaults to `true` (set it to `false` to keep the tools off the AI surface even when the user opts in). At most one `mcp` contribution is allowed per manifest, and it requires a backend entrypoint. Declaring it makes the manifest unreadable to hosts that predate the contribution type, so plugins that must install on older hosts should stay undeclared. The runtime gates stay in force on every call: the AI surface requires open connections, per-call approval for tools not marked `annotations.readOnlyHint: true`, and the Plugin Center switch; the external surface uses the resource permissions, connection scope, plugin grants, and confirmation rules described above.

### Table Schema Metadata

A plugin can read narrow, read-only schema metadata for one table without owning a driver, connection pool, credential, or SQL string. It reuses the canonical `PluginTableContext` identity used by table contributions:

```json
{
  "permissions": ["host.schema:read"]
}
```

```js
if (window.dbxPlugin.capabilities.schemaMetadataApi) {
  const metadata = await window.dbxPlugin.getTableMetadata({
    connectionId,
    database,
    schema,
    table: "users",
  });
  renderColumns(metadata.columns);
}
```

The result is deliberately narrower than DBX's internal `ColumnInfo`:

```json
{
  "columns": [
    {
      "name": "id",
      "dataType": "integer",
      "nullable": false,
      "precision": 32,
      "default": "nextval('users_id_seq'::regclass)"
    }
  ],
  "fieldCapabilities": {
    "length": "supported",
    "precision": "supported",
    "scale": "supported",
    "default": "supported"
  }
}
```

`columns` exposes only `name`, `dataType`, `nullable`, and optional `length`, `precision`, `scale`, and `default`. Comments, keys/indexes, credentials, connection strings, driver objects, and arbitrary SQL results never cross the boundary. Optional values remain omitted or `null`; the host never turns missing metadata into `0` or an empty string. `fieldCapabilities` reports `supported`, `unsupported`, or `unknown` for each structured optional field. `unknown` means DBX lacks reliable provider provenance and must not be treated as support.

`database` and `schema` are optional and omitted when unavailable. `connectionId` and `table` are non-empty, trimmed identity values capped at 256 characters. The host must already hold the matching connection/session: a saved-but-disconnected connection is rejected with `Connection is not open`, and a database without an open matching session is rejected instead of creating a pool or switching connections. The permission grants no arbitrary SQL and no write access.

This is Host API 1.3. A plugin that requires it declares:

```json
{
  "engines": { "host_api": "^1.3" }
}
```

The `schemaMetadataApi` capability is runtime detection for older hosts; a plugin should gate the call on it rather than probing the request. Without `host.schema:read`, the bridge rejects the call before the backend adapter runs.

### Read-only data queries

A plugin can run one read-only SQL statement on a DBX connection the user granted to it. It never receives a driver, pool, credential, or connection string:

```json
{
  "engines": { "host_api": "^1.4" },
  "permissions": ["host.data:read"]
}
```

```js
if (window.dbxPlugin.capabilities.dataApi) {
  const { columns, rows, truncated } = await window.dbxPlugin.queryData({
    connectionId,
    database,
    sql: "SELECT status, count(*) AS total FROM orders GROUP BY status",
    maxRows: 200,
  });
}
```

The result is `{ dbType, columns: [{ name, dataType? }], rows, truncated, elapsedMs }`. The host owns every decision:

- **Consent per (plugin, connection).** The first query for a connection shows a host dialog naming both. An allow is persisted in `app_settings.plugin_data_grants` and listed under the plugin in Plugin Center → Installed, where it can be revoked; a denial is remembered for the workbench session. Uninstalling a plugin drops its grants. A revoked grant fails with `PLUGIN_DATA_ACCESS_NOT_GRANTED: …` and the next query asks again.
- **One read-only statement.** The statement must be the only one in the request and must be rated read-only by the shared SQL risk classifier used for MCP read-only access and the AI agent. Writes, DDL, locking reads, and session database switches (`USE …`) are rejected.
- **Open SQL connections only.** A saved-but-closed connection is rejected with `Connection is not open`; non-SQL connections are not served.
- **Bounds.** `maxRows` defaults to 500 (max 5000), serialized rows are capped at 8 MiB, and `timeoutMs` is clamped to the connection timeout and 60 s.

The backend re-checks the manifest permission and the grant on every call (`crates/dbx-core/src/query/plugin_data.rs`); the bridge only adds the consent prompt and a per-session cache. Hosts without a consent surface deny instead of granting.

### Estimated execution plans

A plugin can read the **estimated** execution plan of a query without touching a database driver, a credential, or a connection string. The host builds the `EXPLAIN` statement with its own `build_explain_sql`, applies the same read-only safety gate DBX uses for its own plan view, and executes it on the connection the plugin names. The plugin receives only the raw plan.

```json
{
  "permissions": ["host.plans:read"]
}
```

| Request                                                                         | Purpose                                                                                                                                                                      |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `host.getPlanCapabilities({ connectionId })`                                    | Reports what the host and this connection can plan. It only reads the stored connection config; it never connects or probes the server. The connection must already be open. |
| `host.explainPlan({ connectionId, database?, schema?, sql, mode, timeoutMs? })` | Returns the estimated plan for `sql`. The connection must already be open.                                                                                                   |

`host.getPlanCapabilities` returns:

```json
{
  "dbType": "postgres",
  "dbVersion": "15.19",
  "supports": { "estimatedPlan": true },
  "limits": { "maxTimeoutMs": 60000, "maxPlanBytes": 4194304 }
}
```

- `supports.estimatedPlan` is `false` when this connection's dialect has no estimated plan path in DBX; disable the feature instead of calling `explainPlan`.
- `limits` are the host's ceilings. `maxTimeoutMs` already accounts for the connection's own query timeout, and a requested `timeoutMs` is clamped to it. A connection configured with no query timeout still gets the host ceiling.
- `dbVersion` is present only when DBX already learned the product version for this connection. The host never probes the server on the plugin's behalf.

`host.explainPlan` returns:

```json
{
  "dbType": "postgres",
  "dbVersion": "15.19",
  "format": "json",
  "rawPlan": [{ "Plan": { "Node Type": "Seq Scan" } }],
  "truncated": false,
  "warnings": []
}
```

- `format` is `json`, `xml` (SQL Server `ShowPlanXML`), or `text`. `rawPlan` is a parsed JSON value for `json` and the plan text otherwise, so the plugin can parse and normalize it itself. SQLite `EXPLAIN QUERY PLAN` is returned as an array of row objects retaining the native `id`, `parent`, `notused`, and `detail` fields. DuckDB's `EXPLAIN` plan is returned as text.
- `warnings` carries `plan_not_json` when the server answered with something that is not JSON (the payload is then reported as `text` rather than pretending it is JSON), `plan_truncated` when the host cut the plan to respect `maxPlanBytes`, and `plan_rows_truncated` when the driver stopped collecting plan rows.
- `truncated` is `true` whenever the host cut the plan for either reason.

The sandboxed UI can call this through `window.dbxPlugin` directly:

```js
if (window.dbxPlugin.capabilities.planApi) {
  const capabilities = await window.dbxPlugin.getPlanCapabilities(connectionId);
  if (capabilities.supports.estimatedPlan) {
    const plan = await window.dbxPlugin.explainPlan({ connectionId, database, sql, mode: "estimated", timeoutMs: 15000 });
  }
}
```

Boundaries:

- **Estimated plans only.** `mode` must be `"estimated"`; any other value is rejected. Actual plans (`EXPLAIN ANALYZE`, `SET STATISTICS XML`) execute the statement and are not part of this API.
- **The plugin never supplies SQL to execute.** Only the source `sql` is accepted and the host builds the `EXPLAIN` statement itself, so a plugin cannot pass an `EXPLAIN` statement, a driver command, or an execution mode.
- **Read-only targets only.** The same gate DBX uses for its own plan view rejects multi-statement input, DDL, DML, and dangerous keywords. Oracle is the one dialect where DBX also plans DML, because `EXPLAIN PLAN FOR` does not execute it.
- **No credentials.** The response carries the plan and metadata only; a password, credential, connection string, or driver internals never cross this boundary, and the plan is not a user result set.
- **The connection must already be open.** DBX does not connect on a plugin's behalf. A saved connection that is currently disconnected is rejected by both `host.getPlanCapabilities` and `host.explainPlan` with `Connection is not open`; only a connection DBX already holds open can be planned.
- **`host.plans:read` is read-only.** It does not permit normal SQL execution, writes, DDL, or actual plans, and it is the only permission this API reads.
- **Bounded.** `limits.maxPlanBytes` caps the plan payload, `timeoutMs` is clamped by the host, and a plan that cannot be cut safely fails with an explicit error instead of returning a partial document.

Gate on capability rather than probing: read `window.dbxPlugin.capabilities.planApi` from the init message (an older host omits it), then confirm per-connection support with `host.getPlanCapabilities` before calling `host.explainPlan`.

The plan API is Host API 1.2, so a plugin that cannot work without it declares the floor in its manifest:

```json
{
  "engines": { "host_api": "^1.2" }
}
```

The manifest range is a compatibility floor and `capabilities.planApi` is the runtime check; keep both.

### Host API methods a plugin may call

Plugins normally answer requests, but Host API 1.1 adds one method a plugin backend may call back into DBX. Plugin-initiated requests use **string** ids (`"prompt-1"`), while DBX-owned requests and their responses keep numeric ids, so one stream carries both directions and older hosts that only understand numeric ids ignore the new frames instead of failing.

- `host/requestUserInput` asks the user a question through the DBX UI and returns the answer. It is the channel for anything the host cannot answer on the user's behalf: a bastion's keyboard-interactive MFA code, a one-time approval, a host-key confirmation, or a choice between accounts.

```json
{
  "jsonrpc": "2.0",
  "id": "prompt-1",
  "method": "host/requestUserInput",
  "params": {
    "prompt": "Verification code (6 digits)",
    "title": "JumpServer login",
    "echo": false,
    "default": "000000",
    "options": [{ "value": "jinpy", "label": "jinpy (admin)" }],
    "timeoutSecs": 300
  }
}
```

- `prompt` is required (≤2000 characters). `title` (≤200), `default` (≤1000), and `options` (≤8 entries, unique values, ≤200 characters each) are optional; `echo` defaults to `false`, so the dialog masks input unless the plugin says otherwise. `timeoutSecs` is clamped to 5-600 and defaults to 300.
- The result is `{ "action": "submit", "value": "123456" }`, `{ "action": "cancel" }`, or `{ "action": "timeout" }`. Only `submit` carries a value; treat `cancel` and `timeout` as "no answer" and fail closed — never fall back to a guess.
- The prompt is delivered through the same blocking dialog the host uses for its own host-key and keyboard-interactive prompts, so it also appears for `connection/test` and `connection/connect`. While a prompt is open DBX pauses the request deadline of the call that is waiting on it, so a user typing a code is never mistaken for a connect timeout.
- Errors come back as JSON-RPC errors: `-32001` means no user interface is attached (headless/MCP runs, or the desktop dialog is not mounted), `-32602` means the params are invalid, `-32601` means the host does not implement the method. A plugin must degrade gracefully on all three instead of blocking forever.
- DBX answers only with what the user typed. It never auto-fills, caches, or logs the value, and it allows at most four open prompts per plugin session.
- Capability gating: `plugin/initialize` advertises `host.hostApiVersion` (`1.1.0` or later) and `host.features` (containing `host.requestUserInput` when available). Only call the method when it is advertised; an older host reports `1.0.0` and drops the frame.
- The Rust SDK (`dbx-plugin-sdk`) wraps this: `dbx_plugin_sdk::host_client()`, `HostClient::supports("host/requestUserInput")`, and `HostClient::request_user_input(&UserInputPrompt::secret("Verification code"))`.

## Tools for the built-in AI assistant

A backend can expose tools to the built-in DBX AI agent through the MCP-shaped sidecar methods `mcp/tools` and `mcp/call` — the same methods DBX's MCP bridge uses:

```json
{"jsonrpc":"2.0","id":7,"method":"mcp/tools","params":{"connectionId":"<open connection id>"}}
{"jsonrpc":"2.0","id":8,"method":"mcp/call","params":{"tool":"orders_lag","arguments":{"group":"billing"},"lifecycle":{"provider":{},"connection":{},"runtime":{}}}}
```

`mcp/tools` returns `{ "tools": [{ "name", "description", "inputSchema", "annotations"? }] }`; `mcp/call` returns an MCP `CallToolResult` (`{ "content": [{ "type": "text", "text": "…" }], "isError": false }`). `lifecycle` is the open connection's `connection/connect` payload, with secrets resolved by the host and the runtime endpoint after transport layers.

A plugin with several connection providers can narrow a tool to one of them. Put `x-dbx-connection-provider` on the tool's `inputSchema`, outside `properties`. Use the exact `id` of the owning plugin's `connection-provider` contribution. For example, a plugin that offers both shell and desktop connections can restrict a status tool to shell connections.

```json
{
  "name": "shell_status",
  "inputSchema": {
    "type": "object",
    "x-dbx-connection-provider": "example.remote.shell",
    "properties": { "connectionId": { "type": "string" } }
  }
}
```

The host intersects this restriction with the user's permitted connections during discovery and execution. An invalid identifier or a missing match makes the tool unavailable. A provider restriction requires a connection even if the handler needs only `lifecycle`. Omitting the extension preserves existing plugin-wide behavior. The extension grants no access. A compatible host advertises `host.toolConnectionProvider` in `plugin/initialize` under `host.features`. Backends should still validate `lifecycle.provider.id` because older hosts may ignore the extension.

Host rules (`crates/dbx-core/src/ai/plugin_tools.rs`):

- Tools are opt-in: a plugin contributes AI tools only after the user enabled it in Plugin Center, and a manifest `mcp` contribution with `ai_tools: false` keeps it off the surface even when opted in. The Plugin Center switch turns a plugin off for good. Tools appear only in Agent mode with API model providers, and only for plugin connections that are currently open.
- The host binds the connection: `connectionId` / `connectionName` are removed from the model-facing schema, and the bound `connectionId` is injected into the forwarded arguments when the plugin schema declares it. With several open connections the model chooses through an added `dbx_connection` argument.
- A tool runs without asking only when its entry sets `annotations.readOnlyHint: true`. Every other call pauses the run behind an inline approval that shows the exact forwarded arguments; unanswered approvals are denied after five minutes (`crates/dbx-core/src/ai/tool_approval.rs`). The hint is trusted because the plugin's native backend is already trusted code; the approval protects against model mistakes and prompt injection, not against a hostile plugin.
- Names are exposed as `<prefix>__<tool>` (`io.dbx.ssh` → `ssh__…`). Schemas are reduced to a provider-portable subset (`type`, `description`, `properties`, `required`, `items`, string `enum`, numeric/length/item bounds); argument names must match `[A-Za-z_][A-Za-z0-9_]{0,63}`.
- Discovery times out after 8 s per connection, calls after 120 s, and results are compacted before reaching the model.

## Redis value codec capability

Native plugins can expose decoders in Redis String/bitmap and collection-member
details using Manifest v1 capability metadata:

```json
{ "capabilities": [{ "id": "my-codec", "label": "My format", "kind": "redis-value-codec-v1" }] }
```

The user opens **Plugin** in the Decode row and explicitly selects a codec.
Listing the plugins sends no value. The selection stays local to that view,
and later visible-payload changes re-run that decoder; stale responses are
discarded. Compatible plugins must have a native backend entrypoint.

The host invokes the chosen sidecar's `redis/codec/decode` method:

```json
{
  "codecId": "my-codec",
  "rawBase64": "AP+A",
  "context": { "db": 0, "keyRaw": "opaque-key-identity", "redisType": "string" }
}
```

`rawBase64` is canonical standard Base64 of the original bytes, including NUL
and non-UTF-8 data. `keyRaw` is the existing Redis API's opaque Key identity;
do not reinterpret its encoding. For collection members, the bytes belong to
the selected member/field value and `redisType` names the containing Redis
type; no field or index identity is supplied. The plugin receives no database
credentials, connection configuration, connection string or host driver.

Return `{ "format": "json", "value": <JSON value> }` or
`{ "format": "text", "value": "UTF-8 text" }`. The host uses its JSON tree or
escaped text renderer, never HTML. JSON primitives, including `null`, are valid.
JSON numbers follow JavaScript semantics; use strings for precise large integers.

Calls time out after 10 seconds. Raw input and the UTF-8 serialized result
value are each limited to 2 MiB. Truncated previews are not passed to plugins.
Errors clear the previous decoded result; choose a built-in codec to return
to the raw view. This surface is read-only: it never calls an encoder or
writes data back to Redis. Plugins may expose encode and round-trip tests in
their own workbench. External-program plugins should use binary stdin/stdout,
bounded execution/output, and stderr for diagnostics.

This requires a DBX build with the Redis plugin codec view; older hosts may
install a plugin but do not offer it in Redis details. Package with the current
source CLI if an older published CLI rejects `capabilities`: the current
Manifest schema and runtime accept that field.

## SQL value codec capability

Native plugins can decode SQL result cells, for example columns a business
system stores encrypted, with the same contract as the Redis codec:

```json
{ "capabilities": [{ "id": "func-source", "label": "Function source", "kind": "sql-value-codec-v1" }] }
```

The user right-clicks a cell and chooses **Decode with Plugin**, or picks
**Plugin decode** in the cell details convert preview, and clicks **Convert**.
A decoder picker appears only when more than one decoder is installed; a single
decoder is used directly. Listing the plugins sends no value; only that click
sends the current cell. The option is hidden while no compatible plugin
declares the capability. Compatible plugins must have a native backend
entrypoint.

The host invokes the chosen sidecar's `sql/codec/decode` method:

```json
{
  "codecId": "func-source",
  "rawBase64": "5Lit",
  "context": { "dbType": "oracle", "columnName": "SOURCE", "columnType": "CLOB" }
}
```

`rawBase64` is canonical standard Base64 of the cell: the original bytes for
binary columns (BLOB, BYTEA, VARBINARY…) and UTF-8 text for every other value.
`context` carries column facts only; the plugin receives no row values beyond
this cell, no database credentials, connection configuration or host driver.
Later versions may add optional `context` fields; plugins must ignore fields
they do not recognise.
NULL values and partially loaded large values are not passed to plugins.

Return `{ "format": "json", "value": <JSON value> }` or
`{ "format": "text", "value": "UTF-8 text" }`, exactly as for Redis. The host
shows text as is and JSON pretty-printed, never as HTML.

Calls time out after 10 seconds. Raw input and the UTF-8 serialized result
value are each limited to 2 MiB. The result is a read-only preview: it is not
written back to the database and does not enter the grid, exports or AI
context. External-program plugins should use binary stdin/stdout, bounded
execution/output, and stderr for diagnostics.

To let MCP clients use the same decoder, expose a connection-less tool through
the plugin's own `mcp` contribution (see "Tools for the built-in AI assistant"):
declare `external_tools: true` and the tool's `read` access, then call the same
decoding code from `mcp/call`. Users authorize it per plugin under
Settings → MCP → Capabilities.

## Backend protocol

The backend is a persistent child process with stdin/stdout reserved for the DBX protocol. Diagnostics must go to stderr.

### Initialization

DBX starts every sidecar with `plugin/initialize`:

```json
{
  "host": {
    "dbxVersion": "0.5.68",
    "hostApiVersion": "1.0.0",
    "protocolVersions": [1]
  },
  "plugin": {
    "id": "vendor.example",
    "version": "1.0.0"
  },
  "permissions": ["host.events"]
}
```

The plugin returns:

```json
{
  "protocolVersion": 1,
  "capabilities": ["connections", "events"],
  "plugin": {
    "id": "vendor.example",
    "version": "1.0.0"
  }
}
```

The host rejects a protocol or backend identity mismatch before exposing the session. This catches a package that points at the wrong executable even when the process otherwise speaks the protocol.

### JSON messages

Requests and responses follow JSON-RPC 2.0. Plugin events are JSON-RPC notifications emitted by the sidecar. The host supports concurrent in-flight requests, per-request timeouts, strict JSON-RPC validation for manifest v1, crash propagation, status reporting, bounded event buffers, and automatic child termination after handshake, protocol, or output failure. The Rust SDK dispatches work through a bounded configurable worker pool.

`stdio-jsonl` writes one JSON value per line. A single JSON message is limited to 8 MiB.

### Framed messages

`stdio-framed` uses a 5-byte header:

```text
kind: u8 | payload_length: u32 big-endian | payload
```

- kind `0`: UTF-8 JSON payload;
- kind `1`: `channel_length: u16 big-endian | channel UTF-8 | binary bytes`.

Binary payloads are limited to 64 MiB per frame. Channel names are validated. Use application-level chunking, offsets, acknowledgements, and cancellation for large transfers.

## Activation and process lifecycle

```mermaid
sequenceDiagram
  participant UI as DBX UI
  participant Host as PluginHost
  participant Sidecar as Plugin sidecar
  UI->>Host: invoke / test / connect / open workbench
  Host->>Host: resolve active compatible version
  Host->>Sidecar: spawn once on demand
  Host->>Sidecar: plugin/initialize
  Sidecar-->>Host: protocol + capabilities
  Host->>Sidecar: provider or workbench RPC request
  Sidecar-->>Host: result + events/binary frames
  Host-->>UI: typed result + plugin-scoped events
```

Sidecars are shared per plugin process, not spawned per tab. Plugins own their internal session registries. DBX tears down plugin-owned connection pools before replace, rollback, or uninstall. Uninstall is blocked while saved connections still reference the plugin.

## Security model

- **Package authenticity:** checksums + trusted Ed25519 repository keys.
- **UI isolation:** sandboxed iframe, restrictive CSP, bounded bridge payloads, safe asset paths, plugin identity binding.
- **Secret persistence:** plugin secrets are removed from connection JSON and stored through DBX's secret-store path. Ordinary cloud-sync snapshots always contain redacted placeholders. Secrets enter sync data only inside the encrypted payload when the user has configured a sync passphrase; without one, plugin secrets remain local and are not synchronized.
- **Native backend trust:** a native sidecar runs with the current OS user's privileges. A signature identifies the repository that approved and published the package; it is not an OS sandbox or proof that the author is harmless. Install only plugins whose backend code you trust.
- **Permission declarations:** privileged host bridge operations require declared permissions. Plugin UI network egress is fully blocked except for explicitly declared `host.network:` origins. Native process filesystem/network access cannot currently be completely mediated by DBX. `host.plans:read` grants reading host-generated estimated execution plans only; it never grants SQL execution, writes, DDL, or actual plans. `host.schema:read` grants only narrow metadata for a table on an already-open host connection; it never grants arbitrary SQL, writes, or reconnects. `host.storage` confines the workbench UI to a small JSON store inside its own `plugin-data/<id>` directory; it grants no other filesystem reach. `host.ai` lets a workbench open a built-in AI conversation seeded with a snapshot the plugin supplies and publish context-aware recommendation chips; the conversation API returns no model output or configuration. The optional text completion API returns sanitized model choices and generated text only after host confirmation; it never exposes credentials or SQL execution. `host.data:read` grants single read-only statements only on connections the user consented to, per plugin and connection, revocable in Plugin Center; it never grants writes, DDL, locking reads, database switches, or reconnects. `host.connections:read` grants read-only, secret-free summary metadata for all configured connections; it never grants passwords, credentials, or connection strings.
- **AI tool exposure:** plugin MCP tools reach the built-in AI agent only after the user enabled the plugin in Plugin Center, only on open connections and — unless declared read-only — only after a per-call approval; visibility is revocable per plugin (a manifest `ai_tools: false` also opts out). The external `dbx` MCP server exposes a plugin's tools only when its manifest declares `external_tools: true` and the tool's access level, and only after the user authorized the plugin; it then applies the access ceiling, per-tool opt-outs, confirmation of new or escalated tools, and the global MCP policy (tool allowlist, execution mode, connection scope).

Custom repository public keys can be added or removed in Plugin Center. Obtain them through a channel independent from the downloaded package.

## Build and release

The complete author and official-store flow is documented in [`RELEASING.md`](RELEASING.md). Plugin authors keep source code in their own repository and publish unsigned candidates. DBX Store reviews and signs approved candidates, publishes installable artifacts, and records only catalog metadata in Git.

For a Rust backend:

```bash
cargo build --release --manifest-path path/to/backend/Cargo.toml
```

Stage `manifest.json`, declared assets, the current-target binary, and optional UI assets, then package:

```bash
cargo run --release \
  --manifest-path plugins/sdk/packager/Cargo.toml \
  -- path/to/stage path/to/vendor.example-1.0.0-darwin-arm64.dbxp \
  --artifact-metadata path/to/vendor.example-1.0.0-darwin-arm64.artifact.json \
  --target darwin-arm64
```

Repository operators sign an already-built candidate after review:

```bash
DBX_PLUGIN_SIGNING_KEY="..." \
cargo run --release \
  --manifest-path plugins/sdk/packager/Cargo.toml \
  -- sign path/to/vendor.example-1.0.0-darwin-arm64.unsigned.dbxp path/to/vendor.example-1.0.0-darwin-arm64.dbxp \
  --key-id vendor-release \
  --artifact-metadata path/to/vendor.example-1.0.0-darwin-arm64.artifact.json \
  --target darwin-arm64
```

Plugin authors do not receive the official repository private key. Never commit a repository signing seed. Publish the corresponding 32-byte public key separately and rotate it with a new `signingKeyId`.

For native plugins, copy `sdk/templates/github/plugin-release.yml` into the plugin repository and pin the reusable workflow to a released DBX plugin SDK tag or commit. Frontend-only plugins may replace the build matrix with one `universal` build.

## Compatibility policy

- Increment `manifest_version` only for manifest shape changes that an older DBX cannot interpret.
- Increment the sidecar protocol version only for wire-level incompatibilities.
- Use `engines.host_api` for host API compatibility and `engines.dbx` for product-version constraints.
- Additive contribution fields should remain optional within the same host API major version.
- Saved plugin connections must remain readable across plugin upgrades; migrate provider-owned `external_config` explicitly in the plugin backend when needed.

## Validation

Core checks:

```bash
cargo test -p dbx-core --no-default-features plugins::
cargo check -p dbx-web --no-default-features
```

SDK and example checks:

```bash
cargo test --manifest-path plugins/sdk/rust/dbx-plugin-sdk/Cargo.toml
cargo check --manifest-path plugins/sdk/packager/Cargo.toml
node plugins/examples/hello-workbench/package.mjs
node plugins/examples/hello-workbench/smoke.mjs
```
