# Pi Profile Sync 0.3

Happy-2 is the intended sole source of truth for the **global user configuration** of Pi 1.7.0 on Linux (Node ≥22.19). A node explicitly opts in to authoritative replacement with `PI_PROFILE_MANAGED=1`. The HTTP server binds to loopback; clients require HTTPS and an independently provisioned Ed25519 signing pin. Git is not required. No package or production service has been published or deployed.

## What gets replaced

| Global path in the Pi agent directory | How it is managed |
| --- | --- |
| `settings.json` | The server's allowed preferences replace the whole configuration. Startup model/provider, enabled models, thinking, theme/display settings, built-in extensions and pinned npm package declarations are supported. A single locally installed sync bootstrap registration is injected out of band; all other old settings and packages are removed. |
| `keybindings.json` | Entire Pi action → key(s) map. |
| `SYSTEM.md`, `APPEND_SYSTEM.md`, `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD` | Global system prompts and instructions, with ordinary Pi semantics. |
| `models.json` | Compatible HTTPS providers, static catalogs and model overrides in Pi's native format. No literal keys, dynamic headers, executable shell interpolation or OAuth registration. Pi's built-in catalog is not a file and still exists; use `enabledModels` to scope selection/cycling. |
| `cliproxyapi.json` | HTTPS `baseUrl`, `providerId`, `providerName`, `fast`, `pause`. Key goes into private `auth.json`, not the configuration. |
| `mcp.json` | Managed remote HTTPS Streamable HTTP declarations are replaced, including removal. Connection headers and OAuth client secrets are materialized only from the private envelope. Existing stdio and literal loopback declarations are retained; `mcp-auth.json` is never distributed or rewritten. |
| `extensions/`, `skills/`, `themes/`, `prompts/` | Whole resource directories. Explicitly curated TS/JS entrypoints and shallow modules; skills and optional Markdown references, Markdown prompts, vetted theme JSON. Use pinned npm packages for dependency-bearing extensions or skills. Never copy local `node_modules`. |
| `auth.json` | Whole API-key map from the separate private release. No local credential records are merged. Send `{}` if you intend to clear managed credentials. Prior records, including local OAuth records, are removed from active use and retained **only** in local recovery backup; not uploaded. |

**Unlisted files within managed directories and omitted managed configurations are removed from active use**, never merged except for explicitly node-local MCP declarations and documented bootstrap bookkeeping. Unchanged releases also remove drift, including after an offline launch if the last pair is available and verified. Excluded: session history (regular and subagent), runtime state, trust prompts/decisions, MCP OAuth storage (`mcp-auth.json`), caches and catalogs generated at runtime (including `cliproxyapi-models.json`), sockets, npm cache/install directory, and files belonging to other applications. The sync namespace `<agent-dir>/profile-sync/` is separate. Pi's session-dir flag/env, custom shell commands, editor paths, local proxies and other machine-specific switches are not deliverable in the managed settings subset. Unknown top-level paths are not touched. Sync refuses a detected history/runtime directory, symlink, socket, non-regular file, or explicit session path within the managed area. Keep session/history/runtime storage outside that area. If an existing node uses `settings.sessionDir`, set `PI_CODING_AGENT_SESSION_DIR` to the same absolute directory before applying the release so Pi can still find the untouched history after removing the old setting. Project/repo `.pi` config and `.agents`/repo instructions are not global config, are not synchronized, and follow Pi's normal precedence. Use `pi --no-approve` to skip trust-gated project overrides on a particular invocation.

Formats were checked against the real Pi 1.7.0 docs/implementation and CLIProxyAPI provider 1.4.25. The plugin reads its API key from a `type: "api_key"` record under its actual provider ID (default `cliproxyapi`). Set a curated shared `baseUrl` instead of depending on the plugin's machine-local default. Existing `CLIPROXYAPI_BASE_URL`, `CLIPROXYAPI_API_KEY`, and provider-identity env variables can override file values; remove obsolete env overrides at deployment. Its `/login` pseudo-OAuth shape stores the gateway key as `access` with endpoint metadata in `refresh`; **do not export this record**. Provision the gateway API key explicitly instead. Real OAuth, refresh/access tokens, per-provider environment bags, arbitrary tokens/command credentials, MCP sign-ins, and platform accounts are never distributed. Remote OAuth may be machine-bound; use separate local auth flows where needed, noting that edits to the managed `auth.json` are reset at the next check. Credential changes only affect providers that actually read Pi's API-key records. CLIProxyAPI 1.4.25 does so for catalog discovery, but then registers an OAuth-only provider when a record exists. Pi 1.7.0 has no API-key resolver for that registration, so inference can say **No API key** despite a successful catalog request. When applying a curated `cliproxyapi.json` and matching private API record, the client adds a value-free, reserved `$PI_PROFILE_SYNC_RESERVED_CLIPROXYAPI_KEY` reference to that provider in the local `models.json`. This enables Pi’s API-key resolver, which uses the stored Pi record first. Never set that reserved variable. No key is copied to `models.json` or the ordinary profile. Verified with the installed plugin against a synthetic HTTPS catalog and streamed inference endpoint.

The older resource-only bundle format is still readable for migration; it does not replace native files. A client can move to managed mode at a higher version, never back to resource-only via a server update.

## Test locally / install

```sh
cd /home/user1/pi-profile-sync
npm test
npm run test:pi
npm pack --dry-run
sandbox=$(mktemp -d)
mkdir -p "$sandbox/agent" "$sandbox/work"
npm pack --pack-destination "$sandbox"
tar -xzf "$sandbox/pi-profile-sync-0.3.0.tgz" -C "$sandbox"
export PI_CODING_AGENT_DIR="$sandbox/agent"
cd "$sandbox/work"
pi install "$sandbox/package"
pi list
```

Keep the unpacked package directory: Pi records its path. Once separately approved/published, use `pi install npm:pi-profile-sync@0.3.0`. Verify package provenance. Managed releases can install pinned npm packages and deliver executable extensions; all signed content has Pi-user privileges. Approve/audit the signer, packages and curated files accordingly. Exact versions are not package content signatures. The example tests only local npm tarball installation (with Git absent), not a publication or registry rollout.

## Curate and sign on Happy-2 (or a trusted offline signing host)

Author a clean `curated/` directory and a JSON array of explicit relative file paths. Never archive, scan or bulk-copy `.pi/agent`. Use only lowercase safe slugs inside resource directories; follow the validators in `lib/managed-schema.js`. Build-time validation rejects unexpected JSON keys, paths outside the allowlist, nonregular files, symlinks and hardlinks; it cannot identify secrets typed into prompt/source text or validate every potential Pi/MCP/theme behavior. Review text and test the bundle in an isolated agent before promoting. Supported `settings.json` keys are explicitly allowlisted; adapt unsupported, machine-specific settings separately rather than relaxing to arbitrary JSON. A provider base URL must be HTTPS without URL credentials, query or fragment.

Example with no credentials:

```sh
cli=/home/user1/pi-profile-sync/bin/pi-profile-sync.js
release=$(mktemp -d)
cd "$release"
umask 077
openssl genpkey -algorithm ED25519 -out signing.key.pem
openssl pkey -in signing.key.pem -pubout -out signing.pub.pem
mkdir -p curated/prompts build
printf '%s\n' '{"defaultProvider":"cliproxyapi","defaultModel":"shared-model","packages":["npm:@router-for-me/pi-cliproxyapi-provider@1.4.25"]}' > curated/settings.json
printf '%s\n' '{"baseUrl":"https://gateway.example.com","providerId":"cliproxyapi"}' > curated/cliproxyapi.json
printf '%s\n' 'Report outcomes and unresolved issues.' > curated/prompts/review-report.md
printf '%s\n' '["settings.json","cliproxyapi.json","prompts/review-report.md"]' > files.json
printf '%s\n' '{}' > api-keys.json
node "$cli" pack-managed 1 curated files.json api-keys.json signing.key.pem build/profile.json build/private.json
```

For deployment, supply `api-keys.json` from trusted secret material, not argv/source control/ordinary bundles, `0600` in a protected directory. Its schema is a JSON object keyed by the provider ID, each value an exact Pi API record with fields `type` (`api_key`) and `key` (literal printable ASCII, no `$` interpolation or leading command `!`). Plugin IDs must match their configuration. Do not include OAuth or secrets in the curated directory, ordinary profile, npm, Git or logs. Keep the signing private key only on the signing host; generate once and retain securely. `private.json` is signed **not encrypted at rest**; protect it like API keys. The private envelope uses a separate signature domain and binds to the exact profile hash and version. Both halves must verify before activation. Increment the signed positive integer version **also for API-key-only rotation**. Regular sync always rejects versions below the accepted floor and same-version content changes (including private-only changes), even after `down`. To return the fleet to older content, publish it at a higher version. `down` is an explicit node-local exception, not a way for the server to roll a node back. Initial trust starts at the first accepted release.

## Remote MCP in a managed release

Put secret-free Pi declarations in curated `mcp.json`. The signed profile supports global `autoEnableCodemode`, `mcpServers`, Streamable HTTP (`type` omitted, `http` or `streamable-http`), `url`, `enabled`, `description`, positive `timeout` (including fractional seconds), `exposure`, and ordered `toolExposure` overrides (including the Pi alias `codemode-deferred`). It also supports global `auth: { "provider": "…" }`. Pi looks up that provider's request credential on the node and sends it to the declared MCP URL; configure only a trusted endpoint meant to receive that credential. A provider API key may arrive in the usual private provider map; provider OAuth still requires an available local/provider-supported login and is not distributed by sync.

For native MCP OAuth, the public `oauth` object supports `clientId`, `clientName`, `callbackPort`, `callbackUrl`, `scope`, `clientRegistration` (`auto`, `dcr`, `cimd`), and `authServerMetadataUrl`. Pi's callback is loopback HTTP (including IPv6 when not using CIMD); fixed client registrations need the matching allowed redirect URI. OAuth discovery is automatic when neither a static `Authorization` header nor `auth.provider` is supplied. A pre-registered client secret is portable if the issuer permits using that client on all nodes; supply it privately. **User OAuth sessions are not portable profile data:** Pi stores tokens, dynamic registration state and PKCE by normalized server name + URL in `mcp-auth.json`. This file stays local, including records for removed servers, so unchanged connections keep their sign-in. Use `pi mcp login <name>` or `/mcp` on each node; on a headless node Pi can accept the redirect URL from a browser on another device. If issuer/client/scopes change for the same name and URL, sign out and sign in again on each node; revoke old credentials upstream when needed. Do not copy access/refresh tokens, PKCE, DCR state or this file. `pi mcp logout <name>` requires the declaration still to exist, so use it before removal when local sign-out is required.

For `pack-managed`, either use the original private provider-key map, or the explicit schema-2 private source with keys `schema` (number `2`), `accounts` (the existing Pi provider-key map, `{}` allowed), and `mcp` (a map keyed by the exact public MCP server name). Each entry can contain `headers` (header-name → Pi string value) and/or `clientSecret` (materialized as `oauth.clientSecret`; requires a registered `clientId`). All header **values**, including static Bearer/API tokens and node-local `${NAME}` references, belong in the private input; a reference needs its environment variable set in every Pi process. Leading `!` command references are rejected. A static `Authorization` header cannot be combined with `auth.provider` or explicit `oauth`. Do not put tokens or secret values in URLs, descriptions, names or OAuth client IDs. Public endpoints and metadata URLs must be remote HTTPS, without userinfo, query strings or fragments: Pi displays raw URLs in `pi mcp list`, so URL-carried credentials cannot be safely managed. Use headers or OAuth instead; point at the final HTTPS URL without redirects (Pi controls MCP transport behavior, including redirects). Legacy SSE, plaintext remote HTTP, stdio/commands and node-local endpoints are not synchronized. Node-local stdio and literal loopback entries are preserved without importing them into the signed release; same-name or normalized-name collisions with managed entries fail without replacement. Other global nonloopback connections are treated as remote; project `.pi/mcp.json` stays untouched.

The private input is never part of the npm/Git tree. Keep it mode `0600` outside the checkout. Only `/v1/credentials` (or its gated archive equivalent) carries it, with the existing pair signature and `no-store`. The merged native `mcp.json` is a mode-`0600` staged/atomic replacement; previous backup copies may contain secrets too. Do not run `pi mcp add/remove` or edit the native file while syncing (Pi's MCP CLI does not share a file lock). Old signed releases and the original private-map input remain readable; update the backend and node bootstrap before promoting a release that uses new declarations/secret fields (older readers reject what they do not support). An existing legacy signed loopback declaration verifies for historical compatibility but is not installed on a node. Use a fresh Pi process to pick up applied settings, or run `pi mcp list` in a separate process to verify the exact native configuration.

## Reverse proxy and shared token

On the backend service user, run (examples only):

```sh
node /opt/pi-profile-sync/bin/pi-profile-sync.js serve 8787 \
  /var/lib/pi-profile/current/profile.json /etc/pi-profile/signing.pub.pem \
  /etc/pi-profile/bearer.token /var/lib/pi-profile/current/private.json \
  /var/lib/pi-profile/current/history.json /var/lib/pi-profile/archive
```

`deploy/` has nginx and systemd templates. Use a dedicated trusted HTTPS origin, a certificate matching its name and a dedicated nonroot backend user; allow only TLS access remotely. The backend provides authenticated read-only `GET /v1/profile`, `/v1/credentials`, `/v1/history`, and `/v1/releases/<version>/{profile,credentials}`; no directory browsing, uploads or raw file service. Omit the last two `serve` args to disable the archive. No logging of credentials, Authorization, request/response body or header dumps at the proxy or service. Disable CDN/shared caches, reverse-proxy buffering and compression for both URLs; `Cache-Control: no-store, no-transform` is emitted. Token/private release files must be regular single-link `0600` files owned by the backend user in protected directories. Provision bundles in a fresh protected version directory and atomically switch an administrator-controlled `current` directory symlink; leave the prior release until no requests refer to it. A racing read between successive coherent releases can return `503` or a mismatched pair; clients keep last verified files and retry next check. Never expose the loopback backend through any other plaintext listener.

One random token (e.g. generated with `openssl rand -hex 32` into a protected destination) authorizes **both** endpoints for **all** nodes. Any holder, or a compromised node, can fetch every shared provider key; there is no per-node segregation, audit identity or selective revocation. It grants no write access or signing authority. Rotate by preparing a replacement server and client token file in each protected parent directory (`0600`, owned by the corresponding process user) and atomically renaming it over the existing path (`mv -T "$next" "$active"` on Linux). Do not truncate/rewrite in place. The next request reads the new token without restarting or reinstalling; only one token is valid at a time. Nodes that miss the update use their cache until provisioned. Rotation does not erase downloaded private keys; for a compromise, rotate/revoke provider keys at their providers too, and publish the changed credentials at a higher version. The signing key is independent: orderly rotation requires an approved out-of-band new pin and controlled local rebootstrap, not a key learned from the server.

### Publish an immutable rollback archive

Keep the verified original pair for each actual publication, as `archive/vN/profile.json` and `archive/vN/private.json`. Sign the increasing sequence (version numbers need not be consecutive); only append releases actually promoted. Add the initial active release to the archive before enabling rollback; do not manufacture a missing prior release. With a clean, private staging directory for the next signed pair:

```sh
node "$cli" history-append "$previous_history" \
  build/profile.json build/private.json signing.key.pem build/history.json
```

Use `-` instead of `$previous_history` for the first release. The command does not overwrite an existing manifest output. Install all three files in a freshly created `archive/vN` (fail if it already exists; never rewrite a published version). Atomically point `current` at that directory. Limit writes to the publishing identity, keep parents nonwritable to the server, and use a read-only service mount such as `ProtectSystem=strict`; private files must be single-link mode `0600`, owned by the backend uid. Protect source and retained copies as credentials, not npm artifacts. Signed history binds each pair, and archive endpoints independently verify it and the current pair. An archived private response is denied with HTTP 410 unless every historic provider key and private MCP header or client secret is still active and identical for its target. Historic MCP provider-auth references must still point to the same provider and endpoint in the current release. Changing or revoking a local environment variable remains a node responsibility. Do not reactivate revoked values; if revoking at the provider, also update the active signed pair. When keys differ, publish the old configuration with current credentials as a new version. The client validates this policy too and never uses old cached backup credentials for `down`. The archive cannot revoke copies already distributed.

## Connect a node

Use a fresh agent directory in staging initially; for rollout stop Pi on that node before the first apply, confirm the managed boundary and backup space, and distribute the public signing key separately through a trusted channel:

```sh
export PI_PROFILE_MANAGED=1
export PI_PROFILE_TOKEN_FILE=/absolute/private/path/profile.token
export PI_PROFILE_PUBLIC_KEY_FILE=/absolute/trusted/path/signing.pub.pem
node "$sandbox/package/bin/pi-profile-sync.js" connect https://profile.example.com
pi
```

Or from Pi: `pi '/profile-connect https://profile.example.com'`. Tested Pi 1.7.0 in real TTY and automatic print mode (`</dev/null` if stdin otherwise stays open). For unattended setup use the separate CLI: it returns `1` on errors and works without a Pi session. `PI_PROFILE_TOKEN` is supported but a protected file is preferred (process environment can be inherited by children). `PI_PROFILE_PUBLIC_KEY` accepts PEM or base64 DER/SPKI. Both `*_FILE` vars take precedence over their inline equivalent. Pi's npm install stores the CLI under `<agent-dir>/npm/node_modules/pi-profile-sync/bin/pi-profile-sync.js`. Run the CLI from the same bootstrap copy/reference you want to preserve; on nondefault Pi agent directories pass `PI_CODING_AGENT_DIR` to the CLI. Never put tokens in argv, slash commands, history or logs. Tokens must be owned by the effective process user and not group/world accessible. First connection fails without a trusted pin; later checks use stored origin and pin and refuse mismatches. Use `NODE_EXTRA_CA_CERTS` at process launch for an internal TLS authority if needed. Client requests reject redirects and unauthenticated TLS; the two requests together share a 2.5s deadline.

Pi checks on startup, each manual `/reload`, and `/profile-sync` unless paused. The TUI shows one status for about five seconds and tells you to **restart Pi** after native files changed. Pi reads settings, system prompt and model/credential state at different points in startup/reload; a restart is required to apply the entire native release, including provider package changes, startup model selection and refreshed provider credentials. It does not restart itself or force a running model/session reset. `/reload` may apply some changes to the old process; do not assume that implies complete application. Resource-only legacy updates can still use the extension's one-shot programmatic reload. Use `--offline` / `PI_OFFLINE=1` to avoid network; normal checks on unavailable/bad updates retain and can reapply the verified last release. If the cached copy or local state is invalid, it is not used to rewrite files. Do not run package mutations, interactive logins or external config edits concurrently with a sync. New or environment-changed process parameters (e.g. a changed token **path**) require relaunch; replacing token file contents at the same path does not.

## Roll back, pause, and resume

Use the standalone CLI (or its `node /path/to/bin/pi-profile-sync.js` equivalent), with the same `PI_CODING_AGENT_DIR`/managed settings and shared token as before:

```sh
pi-profile-sync down -1        # one previous published release
pi-profile-sync down -2        # two previous published releases
pi-profile-sync sync           # explicit return to the current verified server release
```

`down -N` counts predecessors from the **currently applied** release in signed history, including releases this node skipped (e.g. 1, 3, 9: from 9, `-1` selects 3 and `-2` selects 1). It requires the authenticated archive online and rejects unavailable/unverified versions and revoked keys before changing files. The transaction persists both the applied older snapshot and the pause, while retaining the highest accepted release as the normal version floor. Startup, `/reload`, and `/profile-connect` display or respect the pause without touching the network or changing configs. Only a successful explicit `/profile-sync` or CLI `sync` unpauses; a failed explicit check retains the rollback and the pause. Neither operation modifies sessions.

Automatic process replacement is deliberately not implemented: `ctx.reload()` is an in-process resource reload; `ctx.shutdown()` exits and has no documented exact-session restart/handoff, and Herdr's `agent start` requires an idle shell and does not atomically replace a running agent. Spawning a new Pi before the old one exits risks two writers/agents under Herdr, and no safe generic contract covers transient sessions, pending input and top-level CLI args. For a persistent session, wait until idle, exit Pi normally, then start a single Pi in that same pane with `pi --session <exact-path-or-id>` (or use the session picker), preserving the previous cwd and agent-dir/environment. Avoid `--continue` if multiple sessions share the cwd. `--no-session` sessions cannot be reopened this way.

## Transaction, backups and recovery

The sync tool stages the complete desired config privately, validates it, acquires its own nonblocking lock and compatible Pi 1.7 `settings.json.lock` and `auth.json.lock` directories, journals operations, then applies the files and publishes the release marker last. The last verified release/envelopes are cached under `<agent-dir>/profile-sync/`. Individual file replacements including `auth.json` use atomic rename; Pi has no atomic multi-file configuration view. Independent Pi processes/tools can see transitional files during the short commit; use a maintenance window if you need node-wide consistency. Interrupted pre-commit transactions are rolled back using a persisted journal; committed journals are finalized. During apply, protected `backup-*` deltas keep the previous entries plus `inventory.json`, including which target names were absent. They may contain prior API/OAuth credentials and **must never be uploaded**. Keep only as long as operationally needed; system backups and media retention must also be treated as secret-bearing.

If an interrupted sync left locks, **stop all writers/processes using that agent directory**, and remove only the empty lock directories you have verified are stale (e.g. `<agent-dir>/profile-sync/update.lock`, `<agent-dir>/settings.json.lock`, `<agent-dir>/auth.json.lock`). Run `node /path/to/bin/pi-profile-sync.js recover` with `PI_CODING_AGENT_DIR` set. This does not use the network. For deliberate temporary local recovery, stop Pi/sync, disable the sync extension externally (`--no-extensions` suffices to prevent it running), and restore the latest `backup-*/inventory.json` delta: each `had:true` entry is restored from the backup (move current config aside before copying a directory); each `had:false` entry must be absent. Do not touch or restore history/runtime and do not copy recovered old auth upstream. Do not delete `state.json` or unintentionally reset the rollback floor. Prefer an operator-published higher known-good release; when syncing is re-enabled it will overwrite local changes. For signing key/origin changes only, stop users/writers and move the sync state directory aside, reprovision the trusted pin, and reconnect to the new origin. This deliberate action resets the version floor.

## Self-hosting checklist

1. On a Linux host with Node ≥22.19, install the package. Once it is published, use `npm install --prefix /opt/pi-profile-sync pi-profile-sync@0.3.0`. The CLI will be at `/opt/pi-profile-sync/node_modules/pi-profile-sync/bin/pi-profile-sync.js`. Before publication, install from a locally packed tarball instead.
2. Create a dedicated non-login service user `pi-profile`. Put the public signing key and shared Bearer token under `/etc/pi-profile`; put published releases under `/var/lib/pi-profile/archive`. Keep the signing private key outside the service's reach. The service must be able to traverse the directories and read its inputs; the token and signed private bundles must be single-link files owned by `pi-profile`, mode `0600`.
3. Curate, sign and publish the initial release using the instructions above. Install `deploy/pi-profile-sync.service.example` as `/etc/systemd/system/pi-profile-sync.service`, updating the `ExecStart` script path to match your installation, then run `sudo systemctl daemon-reload` and `sudo systemctl enable --now pi-profile-sync`. The backend must listen only on loopback.
4. In the HTTPS virtual host for your profile DNS name, include `deploy/nginx-location.conf.example` (or implement the same route allowlist in your proxy). Don't enable caching, request-body logging or Authorization header logging for these routes. Without credentials, `curl -i https://profile.example.com/v1/profile` should return `401`. Keep the loopback port out of the public firewall.
5. Provision the shared token and trusted public signing key separately on the first node, then follow **Connect a node** above. Check that Pi can actually answer a prompt with the deployed provider. Before adding more nodes, publish a higher version and check `/reload`, rollback and explicit `sync`.

## Deployment checklist

Approve managed scope and required Pi settings/extension package versions; audit required API providers and portable key records; choose Happy-2 data paths, service user, HTTPS DNS/cert and access protections; establish independent public-pin distribution, API-key and shared-token distribution/rotation, backups and emergency recovery; sign an initial version and stage one clean node. No real credentials, live processes/configuration, public endpoints or npm publication were changed by this project. Tests use temporary synthetic keys, throwaway Pi directories, and local TLS/loopback. Integration suite needs Pi 1.7.0, `openssl`, GNU tar/gzip and util-linux `script`/`stty`. To include the optional actual CLIProxyAPI package integration, set `PI_PROFILE_TEST_CLIPROXYAPI=/absolute/path/to/pi-cliproxyapi-provider` when running `npm run test:pi`; point only to the installed package directory, not an agent directory.
