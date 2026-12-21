# omp-kiro

Use Kiro in [Oh My Pi (OMP)](https://github.com/can1357/oh-my-pi), including OMP-backed agents in [Passession](https://github.com/emotionbug/Passession) (the `paseo` CLI). OMP provides persistent ACP and direct HTTP model transports; Passession 0.13.18+ provides built-in Kiro account usage, not a separate coding-agent provider.

HTTP authentication, model discovery, and generation do not require a Kiro executable. OMP retains its tools, approvals, subagents, compaction, and history. No generation request falls back to another transport or model.

## Requirements

- **OMP extension:** OMP **18.12.6+**. The host supplies `@oh-my-pi/pi-ai`.
- **Passession built-in usage:** Passession CLI and running daemon **0.13.18+**, with an existing managed HTTP login. Profile setup requires Node.js **22.13+** and OMP; account usage itself does not require OMP or Kiro CLI.
- **Standalone authentication:** Node.js **22.13+**. Bun's SQLite is used inside OMP.
- **ACP only:** an authenticated `kiro-cli` supporting HTTP MCP servers; developed with **Kiro CLI 2.28.0**.
- Available Kiro account quota. This project does not bypass subscription limits.
- Approved outbound HTTPS connectivity to Kiro runtime, management, and login services, directly or through the deployment's approved proxy/gateway and CA configuration. Search needs no direct access to external result websites.

## Install

```bash
omp install github:emotionbug/omp-kiro
omp
# In OMP, run /kiro-login, approve the device sign-in, then choose a model.
```

HTTP is the plugin default: no Kiro CLI or `OMP_KIRO_TRANSPORT` setting is required. Start OMP without a model for the first sign-in. After signing in, use `/kiro-models` and `/kiro-model <id>` or start a new session with a real selector such as `omp --model kiro-http/<model-id>`. Every login is a named account; `kiro-http/…` spreads sessions over every signed-in account profile (see [kiro-http account pool](#kiro-http-account-pool)).

If OMP opens its own first-run wizard, skip its provider and default-model prompts before running `/kiro-login`. Isolated hosts can set `startup.setupWizard: false` in their OMP configuration to open the composer directly.

For development or the optional Paseo setup, use a local checkout instead:

```bash
git clone https://github.com/emotionbug/omp-kiro.git
omp install ./omp-kiro
```

OMP links local packages, so keep that checkout in place. GitHub-spec installations do not depend on a local checkout.

For explicitly selected ACP, use a non-default Kiro executable:

```bash
OMP_KIRO_TRANSPORT=acp OMP_KIRO_COMMAND=/absolute/path/to/kiro-cli omp --model kiro-cli/auto
```

This variable names one executable, not a shell command. ACP uses the CLI's separate login. OMP/Paseo must run as the same OS user, with the Kiro executable available on `PATH` or through this variable. The default HTTP provider never invokes that executable.

## Choose a transport

The default is `http`: authentication, model discovery, and generation use the managed HTTP login without a Kiro process. No environment variable or Paseo launch-environment change is needed.

```bash
omp --model kiro-http/auto
```

ACP is opt-in: it keeps a Kiro process and ACP session for each OMP session and returns real OMP tool results through MCP. Authenticate the CLI separately and explicitly select ACP:

```bash
kiro-cli login
OMP_KIRO_TRANSPORT=acp omp --model kiro-cli/auto
```

HTTP is an unofficial, version-dependent protocol. Selecting it does not fall back to ACP on errors and does not bypass account quota. Never place OAuth access or refresh tokens in environment variables, OMP configuration, or this repository. For API keys, see the supported secret inputs below.

`kiro-cli` and `kiro-http` have separate OMP catalog caches and authentication stores. Both use the current `KIRO_CLI` origin, but different accounts and enterprise policies can return different model sets. HTTP never falls back to the CLI's account or catalog.

## HTTP reasoning effort

HTTP effort follows the selected model's native `additionalModelRequestFieldsSchema`, not a hardcoded model-name list. Models without a selectable effort schema expose no effort picker, even though the original Kiro CLI supports effort on other models. An internal `default` value is not offered as a level.

When your account advertises the model and its effort controls, use OMP's `--thinking` option, for example:

```bash
omp --model kiro-http/claude-opus-4.7 --thinking high
```

The HTTP request uses the schema's actual `output_config.effort` or `reasoning.effort` under `additionalModelRequestFields`. Unsupported values are not emulated with prompts, token budgets, or another model. Native Off is sent only through an advertised `none` effort or `thinking.type: disabled`.

The OMP adapter follows OMP's mandatory-reasoning policy: when the schema offers effort levels but no Off control, an omitted or disabled host setting (including Auto resolving to Off) uses the lowest advertised effort instead. Explicit supported positive levels remain unchanged. This normalization is required because OMP's custom-provider path bypasses its built-in reasoning normalization. Models that support Off still receive their native Off control. Direct transport callers retain the strict contract: unsupported Off is rejected and omitted effort retains native defaults.

After upgrading from a version without effort support, OMP can still restore old model rows with `reasoning: false` from its persistent cache. Refresh the catalog with `omp models refresh kiro-http`, then start a new session (or reload the host's model list). `omp models kiro-http --json` should show the advertised `thinking` levels for supported models. A plugin upgrade alone does not invalidate OMP's model cache.

On a host-cache hit, OMP may skip the plugin's model discovery callback entirely. The first HTTP turn then loads the native request schemas before building the request, sharing that load across concurrent turns and retaining it for the extension instance. Catalog failures stop the turn before generation rather than silently dropping effort. Manual discovery loads these schemas from the account database without live model discovery.

For existing managed Passession profiles, rerun [HTTP profile setup](#omp-http-profile-and-built-in-account-usage) and reload configuration to refresh effort options and generated credit-rate labels. Custom labels and supported user defaults are retained; stale unsupported choices are removed. Use `omp-kiro models` to refresh the per-profile offline cache. This support is HTTP-only; ACP behavior is unchanged.

### Monitor and limit HTTP credit use

- The picker and `/kiro-models` show Kiro's advertised credit rate, for example `1.25× credit rate`. Filter with `/kiro-models 1.25x`. Missing rates stay blank. Refresh older model catalogs to see newly reported rates. The rate is not a bill or a dollar price.
- `/kiro-cost [count]` reads the OMP session journal locally, including other branches and background calls. It shows totals and the last 10 generation requests by default (1–100), newest first. A retry index of 0 means the initial request; 1 is the second send, including a profile switch. Only requests recorded by OMP with this extension's counters are included.
- **Extra requests after a reply?** OMP's Composer Predictions can make another billed call with the whole conversation to suggest your next input. Look for `composer-prediction` in `/kiro-cost`. To turn this off across OMP, run `omp config set composer.predictions false` and restart OMP, or turn off **Composer Predictions** in settings. The extension does not change that preference.
- Credits come from Kiro's metering events, not a token estimate. A dash means unreported, not zero. Cache hit rate is cache-read tokens divided by uncached + cache-read + cache-write input tokens. The aggregate weights requests by input tokens and omits incomplete counters. `/kiro-usage` shows account balances instead.
- Session usage records include request counters, profile provider, and completion/HTTP status. These counters contain no prompt, answer text, profile ARN, or credentials. Command reports are excluded from model context.

**Early compaction is on by default** for Kiro HTTP when OMP supports per-model compaction settings. Leaving `OMP_KIRO_COMPACTION` unset has the same effect as `auto` on supported hosts. Older hosts without those settings keep their normal compaction behavior. Set `OMP_KIRO_COMPACTION=off` to opt out.

The default trigger is 10% below each model's [long-context price threshold](https://kiro.dev/docs/models/). For example, a 272,000-token threshold triggers compaction at 244,800 input tokens. A number such as `OMP_KIRO_COMPACTION=80000` lowers those targets further (minimum 32,000). The extension uses only the [reviewed prices bundled with your installation](server/context-pricing.json); it never fetches documentation at runtime. Update the extension to get newly reviewed thresholds.

Only recognized HTTP models are affected, including pinned profiles. This does not edit settings files, override custom model rules or earlier triggers, enable disabled compaction, or change a model's advertised window. It is not a hard spending cap: compaction itself can consume credits, and a large input or tool result can cross a tier in one step.

## Independent HTTP authentication

In interactive OMP, run **`/kiro-login`** without arguments, even if no Kiro model is available. Choose a new or existing local account and AWS Builder ID, IAM Identity Center, Google, or GitHub. Identity Center asks for your AWS access portal URL and issuer region. OMP asks for consent before requesting a device code (and before replacing an existing login). The verification link and code stay in native dialogs, not the chat or session history. Open the link yourself, approve that code, and return to OMP; cancel the dialog or use Escape to stop. The flow expires after ten minutes or at the device code's earlier expiry.

The command saves the login and verified profile routes to the same managed store used by the CLI and refreshes OMP's model registrations. It does not start generation or switch your model. Use the standalone CLI below for headless recovery, API keys, CLI credential import, or social callback flows; never enter a key or callback URL in OMP chat or slash-command arguments.

The standalone `omp-kiro` command does not invoke `kiro-cli`, read its credentials implicitly, launch an OS browser, or require an OS keychain. The default **device flow** prints an official verification link and user code. Open the link on any browser-capable device and approve it; the command polls until completion, expiry, denial, or Ctrl+C.

```bash
# Google or GitHub, including SSH/headless/container environments
npx github:emotionbug/omp-kiro login --account personal --provider google
npx github:emotionbug/omp-kiro login --account oss --provider github

# AWS Builder ID
npx github:emotionbug/omp-kiro login --account builder --provider builder-id

# IAM Identity Center: --region is the OIDC issuer region, not inference routing
npx github:emotionbug/omp-kiro login --account work --provider identity-center \
  --start-url https://your-portal.awsapps.com/start --region us-east-1

# Kiro API key; type or paste the key at the hidden prompt
npx github:emotionbug/omp-kiro login --account ci --provider api-key --region eu-central-1
```

Every login is a named account. In a terminal, `login` and `auth import-cli` ask for the name when `--account` is omitted; otherwise `--account` is required, so a second login never silently replaces the first. Logging in again under an existing name replaces that account's login; `default` is an ordinary account name in the shared database. See [Multiple accounts and pinned profiles](#multiple-accounts-and-pinned-profiles).

Use the region where your organization configured IAM Identity Center, not the region of a Kiro service profile. If the AWS access portal address you copied ends in `/start/#/`, you can paste it as-is. Use the portal home page, not a device verification or callback link.

From a checkout, use `npm run auth -- login ...` or `node auth-cli.mjs login ...`. GitHub installation through OMP does not necessarily put the command on your shell's `PATH`; the `npx` form works independently.

For social accounts where device authorization is disabled, explicitly choose another flow:

```bash
# Browser is on the same host; listen on a loopback callback
npx github:emotionbug/omp-kiro login --account personal --provider google --flow loopback

# Remote browser: after approval, paste its full redirected URL privately
npx github:emotionbug/omp-kiro login --account personal --provider google --flow manual
```

Manual mode does not bind a local port. A browser on another host may show a connection error for its loopback redirect; copy that full address from its address bar. It contains a short-lived authorization code: do not share or log it. Both callback modes validate state, exact redirect/provider, and S256 PKCE before exchanging the code. Device mode needs no local callback at all.

This removes local browser-launch, callback-port, CLI installation, and keychain dependencies. It does not bypass corporate network restrictions, TLS validation, disabled provider features, or organization approval policies. The user's original environment-specific CLI failure was not reproduced, so no particular cause is claimed.

### Kiro API keys

API-key login reads one `ksk_…` key from stdin, either a hidden terminal prompt or a pipe from a secret manager. Never put the key in command-line arguments. Region precedence is `--region`, then `KIRO_API_REGION`, then a non-generating model-list probe in `us-east-1` and `eu-central-1`. Exactly one region must accept an unpinned key; otherwise specify its region explicitly. A saved key retains its resolved region.

`KIRO_API_KEY`, supplied through your environment or secret manager, overrides the saved **default** account without writing it to SQLite. On `kiro-default-key/…`, and on `kiro-http/…` sessions the pool gives to the default account, OMP HTTP generation, model discovery, `/kiro-usage`, and web search use the effective key in the OMP process. `KIRO_API_REGION` pins its region; otherwise HTTP resolves it on demand. Named providers use only their saved credentials. Keys do not expire on a timer, refresh, or have Kiro profiles. HTTP retries re-read the credential and stop if the effective key or its source changes. `auth logout` clears the selected store, not the environment; unset `KIRO_API_KEY` to stop using that key.

### IAM profile resolution

OAuth models do not require a default profile. If one region fails, discovery uses only assignments returned by their own region after **every page** of `ListAvailableProfiles` succeeded. A saved ARN is not a list of assignments. Even a single profile gets its own provider without being selected automatically. The OIDC issuer region stays unchanged and is distinct from the Kiro region encoded in the selected profile ARN. OAuth accounts list commercial profiles in `us-east-1` and `eu-central-1`; Identity Center logins with a `us-gov-` OIDC issuer instead use `us-gov-west-1` and `us-gov-east-1` profiles with `arn:aws-us-gov:` ARNs. Social and Builder ID logins stay commercial.

An incomplete list is retried at the next online discovery, never used to change a default or replace a complete list. `omp-kiro models --omp-json` writes account, region and failure category to stderr, leaving stdout for model JSON. If all profile lookups fail, check the network, trusted CA and login rather than deleting the account database.

Multiple profiles are never resolved by arbitrarily picking the first. Inspect and compare them inside OMP (HTTP transport only):

```text
/kiro-profiles
/kiro-profile
/kiro-profile <exact-profile-name-or-arn>
```

`/kiro-profiles` lists reported profiles, marks the current selection, and queries each profile's plan, used/remaining credit pools, limits, reset dates and on-demand settings. If any region fails, you can inspect the partial report but it cannot replace the last complete catalog or change the saved selection. A failed usage lookup stays explicitly unavailable; it is not displayed as zero and does not hide other profiles. Listing does not change the selected profile. These are metadata requests, not model generation.

A Kiro profile is a service context associated with an AWS account and region, not an OMP configuration profile. Different profiles can return different usage, subscription settings and model access. The usage API reports values for the requested ARN, but does not establish whether pools are independent or shared across an organization. Do not add the displayed limits together or assume switching grants extra credits. Enabled on-demand usage can incur charges; these commands never enable it, purchase credits or change a subscription.

`/kiro-profile` accepts an exact ARN or unique exact name; ambiguous names are rejected. Since 0.5.1, without an argument in an interactive host (OMP TUI, or Passession over RPC), it opens a selection dialog with one option per profile: name, region and account, with `(current)` on the saved selection; profiles that would share a label also show their ARN. Picking a profile runs the same selection as passing its ARN; cancelling or picking the current profile changes nothing. Hosts without interactive UI (print mode, `--no-ui`) list profiles as text instead. Switch only after the current turn finishes; the picker refuses to open while a turn is running. The preference is saved only for that account. OMP history is retained. If metadata refresh fails after a switch, the new selection remains saved and the command reports that separately.

Use OMP's `/model` to pin a session. The saved preference applies to direct single-profile operations only, not pinned models or `kiro-http/…`, which [pools every listed profile](#kiro-http-account-pool).

To use different profiles in different sessions at the same time, pick a pinned model provider instead; see [Multiple accounts and pinned profiles](#multiple-accounts-and-pinned-profiles). Pinning never changes the saved selection.

Standalone commands support the same inspection and selection:

```bash
npx github:emotionbug/omp-kiro auth profiles
npx github:emotionbug/omp-kiro auth profiles --usage
npx github:emotionbug/omp-kiro auth profiles --usage --json
npx github:emotionbug/omp-kiro auth profile
npx github:emotionbug/omp-kiro auth profile --profile "$PROFILE_ARN"
```

`auth profile` without `--profile` reports the saved selection without choosing one. `auth profiles` lists profiles even when one is already selected; `--usage` compares quotas without switching. `--auth-file` chooses the managed store and `--json` returns non-secret structured results, including `complete: false` when some regions failed. Both names and ARNs require a complete catalog; `login --profile "$PROFILE_ARN"` can select an explicitly assigned ARN after authentication. Selection uses a compare-and-swap guard so lookup cannot overwrite a concurrent login/logout or profile change. Token refresh can update credentials during metadata queries, but listing and comparison never choose a profile. Rotated credentials are saved before profile discovery so a later discovery failure cannot discard the rotation.

### Credential storage and migration

All accounts use **`$XDG_CONFIG_HOME/omp-kiro/accounts.sqlite3`** (otherwise `~/.config/omp-kiro/accounts.sqlite3`, including on Windows). Each account has independent credentials, profiles, model caches and refresh coordination. Use the same absolute `OMP_KIRO_AUTH_FILE` or `--auth-file` for login, OMP and Passession.

**First use:** close older clients before upgrading. Opening `accounts.sqlite3` imports the old `auth.sqlite3` (or `auth.sqlite`) as `default` and `accounts/<name>.sqlite3` as named accounts. Configured old filenames resolve to `accounts.sqlite3` in the same directory. A custom file with the old schema is upgraded in place. Successfully imported files are removed after commit, without backup. An unreadable or busy account is left in place for retry at the next startup; other accounts remain usable. Existing accounts, including signed-out ones, are never overwritten by migration.

Run `omp-kiro accounts` to inspect the result without contacting Kiro. Missing or partial profile lists are fetched during automatic discovery or `omp-kiro models`, never guessed from the previous selection. During account discovery each profile or model lookup has a 10-second limit and no automatic retries, so one offline account cannot stall the others indefinitely. For manual recovery, run `omp-kiro auth profiles --account <name>` and then `omp-kiro models`.

```bash
npx github:emotionbug/omp-kiro auth status --json
npx github:emotionbug/omp-kiro auth logout
```

Status never prints tokens. On POSIX the credential file is mode `0600`, with newly created directories mode `0700`; on Windows use a private user directory and appropriate ACLs. Refreshes persist rotation with compare-and-swap. Login replacement or logout clears the old catalog in the same transaction, and an older refresh cannot undo either operation. Logout changes only this plugin's store, not CLI or other service sessions.

Refreshes of a given account share an in-process operation and a renewable SQLite lease across processes. Waiters can cancel at any time; a lease that stops renewing can be taken over after it expires. If refresh is permanently rejected (for example `invalid_grant`, a revoked social login, or missing refresh state), the account remains listed as signed in but unusable until a new login replaces it. No future command tries to refresh that dead grant.

Version 0.2 read CLI SQLite directly; 0.3 is a clean cutover. To migrate an existing social login explicitly instead of authenticating again:

```bash
npx github:emotionbug/omp-kiro auth import-cli
# Non-default source, read-only:
npx github:emotionbug/omp-kiro auth import-cli --database /absolute/path/data.sqlite3
```

Import copies into the managed store and does not modify the source DB. Copied refresh credentials can still share the original service session's rotation/revocation lifecycle; a new standalone login is preferable for independent credentials. Native OIDC/keychain import is not implemented; use the standalone device flow. `OMP_KIRO_AUTH_DB` is no longer a runtime setting.

Update a linked checkout with `git -C omp-kiro pull --ff-only`, then start a new OMP session. Remove the plugin with:

```bash
omp plugin uninstall omp-kiro
```

### Multiple accounts and pinned profiles

Sign in to more than one account at once. Each account is a separate login with its own token refresh:

```bash
npx github:emotionbug/omp-kiro login --account work --provider identity-center \
  --start-url https://your-portal.awsapps.com/start
npx github:emotionbug/omp-kiro login --account personal --provider github
npx github:emotionbug/omp-kiro accounts
```

Use the same `accounts.sqlite3` for every login. No `default` account is required. Names use 1–32 lowercase letters, digits or inner hyphens; `http` and `cli` are reserved. `--account` works with `login`, `auth status`, `auth logout`, `auth profiles`, `auth profile` and `auth import-cli`; `login` and `auth import-cli` ask for it in a terminal and require it otherwise, while the other commands default to `default`. `accounts --json` lists every account and provider without credentials.

Every eligible account profile gets its own OMP model provider: `kiro-<account>-<profile id>`, where the profile ID is the ARN's final segment reduced to lowercase letters and digits, for example `kiro-work-ehga3grvqmuk/claude-sonnet-4.5`. If distinct profile ARNs in the same account reduce to the same ID, **none** gets that pinned provider. `/kiro-accounts` and `omp-kiro accounts` (including `--json`) identify the conflicting ARNs. A profile rename does not change the provider ID. Models are named `Kiro · <account> · <profile> · <model>`, even with just one profile. The separate `kiro-http/…` option always means automatic selection.

An API-key account contributes one profileless target, `kiro-<account>-key`, as well as its models in the pool.

Choosing such a model pins that session to the account and profile. Generation, `/kiro-status`, `/kiro-models`, `/kiro-usage` and Kiro web search then use that login's tokens with that profile ARN. Token refresh updates only that account and never changes its saved profile selection. `/kiro-model <id>` stays on the session's current pinned provider; use `/kiro-model <provider>/<id>` to change accounts or return to the `kiro-http` pool.

In a running session `/kiro-accounts` re-reads the database and registers added or changed providers. Signing an account out removes its providers. A session pinned to an account or profile that is no longer available fails instead of switching to another account.

### kiro-http account pool

Since 0.8.0, `kiro-http/<model>` uses every signed-in account profile that `omp-kiro accounts` lists, including the default account and `KIRO_API_KEY`. For each OMP session it picks a random profile that offers the model and has remaining credits, then keeps that profile for the rest of the session, so Kiro's prompt cache and signed reasoning stay with one account. Subagents are separate sessions and spread across profiles. Each answer records the profile that produced it (`kiroRoute`): a resumed session returns to that profile while it is still usable, and reasoning is replayed only to the profile that produced it.

Remaining credits come from `GetUsageLimits`. Unexpired monthly, trial, bonus and add-on credits count; on-demand (overage) usage does not, so the pool never picks a profile just because on-demand billing is enabled. A profile whose usage is unknown (for example after a failed usage request) is picked only when no profile is known to have credits. When a single profile offers the model, no usage request is sent.

Usage is cached for up to 5 minutes per profile in `usage-cache.json` beside the account database (mode `0600`, no credentials), shared by OMP processes using that store. A balance expires sooner if a credit grant expires or resets. A session keeps its profile without asking again; when a profile selection needs fresh usage, it makes one attempt with a 15-second limit.

If Kiro refuses a turn before any output for credits or request limits (HTTP 402, quota errors, hourly/daily/weekly/monthly request counts) or sign-in (HTTP 401/403, an unusable login), the pool records that refusal and can try another eligible profile within the same two-send budget. Once output has started or the response was metered, the turn is never moved. When no other profile can take it, OMP receives Kiro's own refusal. A new `login` or `auth import-cli` clears that account's cached entries.

On `kiro-http` (or a non-Kiro model), `/kiro-status` lists every account and this session's profile, `/kiro-models` lists the union of every profile's models, and `/kiro-usage` shows each profile's cached remaining credits. To use one account explicitly, including one with exhausted credits but enabled on-demand usage, pick its pinned provider.

## Passession

### OMP HTTP profile and built-in account usage

Authenticate and configure the OMP-backed profile from a local checkout. Built-in account usage requires Passession CLI and daemon **0.13.18+**, independently of profile setup:

```bash
npm ci --ignore-scripts
node auth-cli.mjs login --account personal --provider google
npm run setup:paseo -- --http --paseo-home "$HOME/.paseo"
paseo daemon reload --home "$HOME/.paseo"
paseo provider models kiro-omp-http --home "$HOME/.paseo"
paseo usage ls --refresh --home "$HOME/.paseo"
```

Setup installs the OMP extension and registers **Kiro HTTP (OMP)**: profile `kiro-omp-http`, extending `omp`, with `OMP_KIRO_TRANSPORT=http`, an absolute `OMP_KIRO_AUTH_FILE`, and model IDs such as `kiro-http/auto`. It does not query the Passession daemon or install an account-usage implementation. Kiro CLI is not needed for HTTP, but OMP remains the coding-agent harness. Setup does not reload or restart a daemon; the explicit configuration reload above does not restart it.

`--profile another-id` chooses a separate OMP profile; `--omp-command /absolute/path/omp` selects the executable. Existing matching OMP profiles retain unrelated environment, settings, models, and disabled state. Conflicting commands, auth paths, transports, and non-OMP profiles are rejected rather than overwritten. The old direct-native `kiro-http` profile and its history are not converted or deleted.

For private device setup in Passession, enter a local account name and, for Identity Center, the company access portal URL and issuer region. Approve the device code only on the verification page; do not enter passwords or tokens in the setup dialog. For multiple profiles, choose **No default** to use them all without setting a preference. A saved sign-in can still have no Kiro profiles or models. Check your organization's Kiro access in that case. If discovery failed instead, retry **Refresh models** without repeating sign-in.

### Usage for existing OMP sessions

No external plugin installation or external-plugin enablement is needed on Passession 0.13.18+. Built-in source `kiro` uses an existing managed HTTP login, including when an OMP session uses ACP. The external usage reader must support the shared account database; versions that only understand the previous layout cannot read migrated logins. Check discovery with:

```bash
paseo usage ls --refresh --home "$HOME/.paseo"
# A specific agent's account scope:
paseo usage ls --agent AGENT_ID --refresh --home "$HOME/.paseo"
```

Usage fetches read credentials only: they never rotate tokens, write authentication, purchase credits, or change billing. Expired credentials require an explicit login or an OMP metadata operation that refreshes authentication before refreshing usage again. The OMP `/kiro-usage` command remains available independently of Passession's built-in source.

For the default Kiro usage source, Passession uses the effective `KIRO_API_KEY` and `KIRO_API_REGION` in the daemon's environment for global usage and in the agent's launch environment for agent-scoped usage. Set the appropriate environment to match the key used for generation. An override does not apply to named accounts; their usage uses the same saved credentials as generation.

The standard **Usage** panel displays account credits, plan, reset/expiry dates, and on-demand usage. Monthly, trial, bonus, and purchased pools remain separate; duplicate purchase projections are not added twice. **Account quota is not per-turn token usage**: missing reported token/cost fields are not an estimate of account credits or a claim of free usage.

Pinned providers appear in the model list of Passession's built-in **OMP** provider, so each agent can pick an account and profile from the model picker or keep it in an agent profile. Rerun HTTP setup to add both pooled and pinned IDs to a `kiro-omp-http` profile.

### Auth alignment and migration

`--auth-file /absolute/path/accounts.sqlite3` sets the HTTP OMP profile's store. **Global discovery follows the daemon process's** `OMP_KIRO_AUTH_FILE`, absolute `XDG_CONFIG_HOME`, and `HOME`, not the setup shell or profile. **Session discovery uses only that OMP session's environment**, including its `OMP_KIRO_AUTH_FILE`; it does not fall back to the daemon's account selection. With a custom store, align login, the OMP profile, and the daemon's launch environment explicitly. Setup never copies tokens into Passession config or changes the daemon's launch environment.

The obsolete external native usage implementation is no longer distributed here. Passession's daemon migration retires its `omp-kiro` plugin registration in favor of built-in source `kiro`; it does **not** delete the old plugin's source checkout or saved plugin settings, managed authentication, OMP profiles, or session history. Setup leaves those old plugin records/settings untouched and does not enable other external plugins. Do not remove a running old daemon's executable before completing your planned daemon upgrade; updating this checkout is not itself a daemon rollout.

For subsequent OMP extension updates, update the linked checkout and start a new OMP session. Keep the checkout in place while OMP links it. No native usage build or external plugin reload is required.

### OMP-backed ACP profile

```bash
npm run setup:paseo -- --paseo-home "$HOME/.paseo"
paseo daemon reload --home "$HOME/.paseo"
```

Select **Kiro (OMP)**. ACP setup retains the existing OMP-backed behavior and does not configure account usage. Passession 0.13.18+ discovers built-in usage separately through managed HTTP authentication. Rerun ACP setup to add newly discovered models. `--profile another-id` selects a separate ACP profile.

`PI_CONFIG_DIR` selects an isolated OMP configuration; `--omp-agent-dir` / `PI_CODING_AGENT_DIR` select agent state, not the plugin installation. `PASEO_HOME` can replace `--paseo-home`. Setup preserves the selected OMP environment.

## Kiro commands

Available in OMP, including OMP-backed Passession sessions:

| Command                 | Operation                                                    |
| ----------------------- | ------------------------------------------------------------ |
| `/kiro`                 | Local help and transport information                         |
| `/kiro-login`           | HTTP only: sign in to a local account through native device verification dialogs |
| `/kiro-status`          | HTTP login status without refreshing (every account on `kiro-http`); ACP metadata handshake |
| `/kiro-models [filter]` | Live transport-specific model catalog; in manual discovery mode, refresh OMP's pooled and pinned registrations |
| `/kiro-model <id>`      | Change the session model on the current pinned provider; specify `<provider>/<id>` to switch providers |
| `/kiro-usage`           | Managed HTTP account quota, credits, and reset dates (each profile's cached credits on `kiro-http`) |
| `/kiro-cost [count]`    | HTTP only: local request credits, cache hits and retries for the current session branch |
| `/kiro-profiles`        | HTTP only: list profiles and compare their reported quotas   |
| `/kiro-profile [name-or-arn]` | HTTP only: change the current account's saved preference (picker without an argument) |
| `/kiro-accounts`        | HTTP only: list local accounts, profiles, and provider collisions; refresh added or changed providers |
| `/kiro-reset`           | ACP only: close this connection, retaining OMP history       |

On a pinned model, `/kiro-status`, `/kiro-models` and `/kiro-usage` report that account; on `kiro-http` or a non-Kiro model they report the [account pool](#kiro-http-account-pool). `/kiro-profiles` and `/kiro-profile` act on the pinned account, or `default` when not pinned. API keys have no profiles.

These commands do not start model generation. ACP and HTTP can be logged into different accounts; ACP `/kiro-usage` explicitly identifies the separate managed HTTP login. Only the human-invoked `/kiro-login` starts sign-in. The commands do not purchase credits, enable overage billing, change host tool trust, or delete history. OMP's existing `/model`, `/compact`, and other host commands are not replaced.

## Transport and limitations

### Persistent ACP/MCP

1. Start one isolated Kiro child, ACP session, and token-addressed loopback MCP relay per stable OMP session ID.
2. Send the initial OMP system instructions and conversation as a serialized transcript. Kiro's workspace tools are disabled; ACP filesystem/terminal requests are denied.
3. Return requested tools to OMP while leaving the corresponding MCP requests pending. OMP applies its own policy and executes the tools.
4. Answer those pending MCP requests with the actual matching OMP results, continuing the same Kiro prompt.
5. Send only new messages for subsequent user turns. Changed history, system instructions, tool schemas, model, or cwd causes a clean reset rather than stale context reuse.

Without an OMP session ID, the adapter uses a bounded short-lived session. Active invocations have a ten-minute deadline; inactive sessions expire after fifteen minutes. Shutdown, explicit close, and confirmed aborted assistant completion dispose the relevant connection. A completed model call's signal does not cancel a suspended tool handoff. ACP transcript replay is not identical to native system/user/assistant role reconstruction.

### Direct HTTP

Generation uses the current Kiro runtime HTTPS endpoint; model discovery uses the management endpoint. OMP tools become native tool specifications, assistant tool uses, and actual tool results.

History from other providers can carry tool-use IDs Kiro rejects: after a switch from Codex within one session, its 91-character `call_…|fc_…` IDs caused HTTP 400 `ValidationException: Invalid tool use format`. IDs outside 1–64 `A–Z`, `a–z`, `0–9`, `_` or `-` characters (the Bedrock tool-use ID format, also enforced by OMP's built-in Kiro provider) are sent as a deterministic replacement, a sanitized prefix plus a SHA-256 suffix, identically for the tool call and its result. Valid IDs, including Kiro's own, pass unchanged.

OMP can continue an agent without a new user message, for example with its todo reminder (a developer message appended after the last answer). Before 0.8.1 the transport rejected such a turn with `Kiro HTTP turn must end with a user message or actual tool results`. It now builds turns like OMP's built-in Kiro provider: trailing developer messages become the current user input, and a transcript that ends on an answer, or starts with one, gets an opening or current user turn of `Please proceed with the task.` Every tool call is sent with exactly one result in the following user turn: a result found later in the transcript moves there, and a missing one becomes an error result (`No result provided`, or `aborted` after an interrupted answer). Duplicate results are dropped. A result whose call is gone entirely (for example after compaction) is kept as a `<stale-tool-result>` user note when no other call is waiting for results, and dropped otherwise. Answers with neither text nor tool calls are left out.

Since 0.4.8, system-prompt arrays are joined and prepended once to the first wire user input. Developer instructions retain their role labels and conversation positions instead of being moved ahead of earlier turns. The feature-gated top-level `systemPrompt` field is not sent: it caused HTTP 400 `ValidationException: Improperly formed request` on the live Identity Center account. Instructions are preserved as an explicit text projection, **not upstream-enforced system/developer channels**; host tool permission decisions remain authoritative.

The transport decodes checksum-validated AWS event-stream frames, assembles interleaved tool argument fragments or object snapshots, and forwards text, native reasoning, reported usage, errors, and cancellation. OMP performs approved tool execution; the transport never executes tools, replaces the selected model, or falls back to ACP. Requests use the regional Kiro hosts and Kiro CLI 3.2.0 SDK identity where applicable, always sending `x-amzn-codewhisperer-optout: true`.

HTTP models advertise image input when the service's `supportedInputTypes` contains `IMAGE`. Kiro receives JPEG, PNG, GIF and WebP attachments from current-turn user messages and tool results; tool-result images are labeled `(see attached image)`, and history keeps only the marker `(image omitted from history)`.

Repeated successful text reads (`read`, `read_file`, `read_files`) with identical arguments and results can use `[Read already in context]` when the full earlier result is still present in the same request. This preserves tool IDs and the original OMP history. Changed content, errors, images and truncated reads are not substituted.

Each tool result is limited to 800,000 UTF-8 bytes with an omission marker. A conversation budget of 850,000 bytes per 200,000 context tokens counts serialized history and current content; when it is exceeded, tool results are cut to 25,000 bytes, oldest historical results first, then current ones. If this cannot fit, the provider reports context overflow without sending the oversized request. Kiro's token-context rejections trigger compaction rather than transport retries, even when returned with HTTP 429. HTTP 413 without token-overflow evidence is a payload rejection; reduce attachment or request bytes instead.

**Reasoning display:** HTTP `reasoningContentEvent.text` streams through OMP's thinking blocks, separately from the answer. With adaptive thinking, the adapter requests `thinking.display: "summarized"` when advertised. OMP's `hideThinkingSummary` requests `"omitted"` when supported and never requests a visible summary. It does not disable reasoning. An omitted OMP effort uses the model's native Off control or its lowest mandatory effort; direct transport callers can omit effort to keep native defaults.

**Output limit:** When the selected profile advertises `max_tokens`, an explicit positive `maxTokens` is bounded by the schema's minimum, its maximum, the model's output limit and Kiro's 64,000-token ceiling. This includes reasoning tokens. No limit is sent for models that do not advertise the field.

Signatures are stored as thinking metadata, never displayed. Opaque redacted content is stored as `redactedThinking`, without decoding it or inventing a “Reasoning hidden” message. Ordinary answer tags such as `<thinking>` remain answer text. Whether a readable block is available depends on the model/service; effort alone does not guarantee one.

On follow-up requests, only the last reasoning phase of an eligible `kiro-cli-http` assistant message can replay as native `reasoningContent`: signed text or a nonempty opaque blob. The producing and requested Kiro provider (default or pinned) and model must match, including any advertised upstream model. An unsigned latest phase, a failed/aborted turn, or a later ineligible assistant message does not inherit an older signature. Signed phases are never concatenated. Failed-attempt signatures and opaque replay data are invalidated; already displayed text can remain as an unsigned phase.

Other native response handling:

| Event | Handling |
| --- | --- |
| `initial-response` / `metadataEvent` | Merge reported token fields and request IDs. `MAX_TOKENS` and `MODEL_CONTEXT_WINDOW_EXCEEDED` end partial answers as `length`. Truncation, `CONTENT_FILTERED` and explicit refusals never release buffered tools. |
| `meteringEvent` | Sum `credit`/`credits` frames in `usage.credits.cost`. Even zero, invalid amounts and unknown units prevent replay. |
| Native error variants / exception frames | Periodic request-count and overage limits are not transient throttles. Native `retryAfterMilliseconds` and `x-amzn-kiro-ratelimit-retry-after` are milliseconds; the longer native/HTTP retry delay wins. |
| `toolResultEvent` | Reject server-side tool results rather than impersonating actual OMP-executed results. |
| `contextUsageEvent` | Map the reported occupancy percentage against the selected profile's context window as `usage.contextTokens`, independently of token counts. |
| Code references and document citations | Not injected into answer text. |

`PAUSE_TURN`, model-handoff compaction requests, unknown stop reasons, and `TOOL_USE` without actual calls fail explicitly rather than claiming completion. Automatic paused-turn resumption/model handoff is not implemented.

For direct transport consumers, `onReasoning({type, block, delta?})` emits `start`, `delta`, and `end` for readable phases, and `redacted` for opaque blocks. The transport updates the stable block before a delta callback and closes readable phases on text/tool boundaries, completion, error, cancellation, and retry.

Tool names are dispatched by OMP, not the transport. A complete tool call whose name OMP did not advertise in the request is returned unchanged: OMP routes names it serves outside the advertised list (for example `xd://` device tools called by name) or answers `Tool … not found` so the model can correct itself. The Kiro backend rejects history tool uses whose names are missing from the current tool specifications, so later requests send such history entries under the native Kiro CLI `dummy` placeholder and add that placeholder specification only when one is needed. Arguments, IDs, and results are preserved.

**HTTP retry limits:** A generation call can send at most twice, including the first send, transient recovery and any profile switch. OMP never auto-continues an interrupted response after text, reasoning, tool output or metering starts. A transport cutoff after a validated terminal stop and complete metered output can still return that output. Otherwise a billed failure keeps its reported credits and partial text without requesting a new answer. Standalone transport callers may opt into `continuePartial` or `onRestart` for unmetered failures only.

`OMP_KIRO_HTTP_MAX_ATTEMPTS` accepts 1–5 (default 2). Use `1` to disable retries. Values above 2 can extend non-generation operations only. Remove any previous `unlimited` setting. **A lost response may already have been processed before any metering reached the client. Even one retry can incur a second charge.** Each new model step after tool execution is a separate generation call.

Transient failures include DNS/connect errors, socket drops, idle timeouts, HTTP 408/429/500/502/503/504 and selected temporary framed errors. `OMP_KIRO_HTTP_RETRY_BASE_MS` and `OMP_KIRO_HTTP_RETRY_MAX_MS` control exponential backoff (0–30000, both default to 30000). A longer server `Retry-After` extends the abortable wait. The per-attempt idle timeout defaults to 45 seconds (`OMP_KIRO_HTTP_IDLE_TIMEOUT_MS`: 1–300000).

Cancellation, TLS failures, quota and sign-in refusals, malformed data and incomplete tool calls are not transient retries. OAuth retries only proven DNS/pre-connect failures; refresh also retries explicit 429/503 rejections. Ambiguous single-use credential exchanges are never replayed. Device polling and expiry remain separate. Generation reloads expiring credentials but rejects an unexpected change of account, profile or region.

**Compiled Bun CA handling (0.4.4):** every default HTTP client (login/refresh, catalog, generation, usage, and backend search) passes `NODE_EXTRA_CA_CERTS` explicitly through Bun's supported fetch `tls.ca` option. Because explicit `ca` replaces Bun's defaults, the approved bundle is combined with `node:tls`'s builtin Mozilla `rootCertificates`; certificate-chain and hostname validation remain enabled. No Bun installation, global fetch patch, hostname override, or TLS bypass is required. Node and other non-Bun runtimes keep their normal fetch behavior, including Node's startup CA loading; an injected `fetchImpl` remains authoritative.

The Bun bundle must be a readable regular UTF-8 PEM file containing only certificates and whitespace, between 1 byte and 4 MiB. Empty, oversized, unreadable, or malformed bundles fail closed before a network request; diagnostics never include the configured path or PEM contents. Parsing is shared and cached for the current immutable bundle path, including failures. Publish a new hash-named path and restart the host when approved roots change; do not overwrite a cached bundle. Waiting for CA loading honors caller cancellation and cannot start a request after cancellation.

**Clean EOF limitation:** A stream without final text or tools is an error unless the caller explicitly allows an empty response and Kiro signals a normal stop. A clean EOF between valid frames after visible text or complete tools can still look like completion even when text was cut short.

**Manual discovery for offline startup:** set `OMP_KIRO_DISCOVERY=manual` for the HTTP extension. OMP can start without making any Kiro request, including when it restores a session, lists cached models, or probes its registry. Startup loads only the real model metadata already saved for the current login and its profiles. With no such metadata, run `/kiro-login` or explicitly run `/kiro-models`; they discover models and update OMP's catalog immediately. A fresh OMP process using the same auth store can then select or resume those models without fetching its catalog at startup.

For an explicit refresh without an OMP session, run `omp-kiro models` (or `node auth-cli.mjs models` from a checkout). Add `--account <name>` or `--profile <exact-name-or-arn>` to scope the refresh; `--profile` alone targets `default`. If discovery is partial, use an exact assigned ARN to scope the refresh: a name may be ambiguous across regions. Scoped output shows the matching pinned selectors when available. `--json` groups models by provider; hosts needing an OMP model list may use `--omp-json`. The managed metadata is stored per account and profile in `accounts.sqlite3`; a replacement or logout invalidates that login's saved rows. The metadata is not a credential, proof of current service availability, or a guarantee of quota.

In a Passession build that supports live catalog refresh, picking a newly listed account model also reloads its saved metadata into the open OMP session if needed. The picker does not sign in, contact Kiro, or substitute the pooled model when the named route is unavailable.

Automatic discovery is the default. The single-account `OMP_KIRO_MODEL_CATALOG_FILE` option is no longer supported. Unset it and use `OMP_KIRO_DISCOVERY=manual` for offline startup; run `omp-kiro models` while online to populate the cache.

### Managed backend web search

In HTTP mode, the OMP extension registers one `web_search` override using the host's extension-tool contract; it does not delegate to OMP's native external search provider. Queries contain 1–200 Unicode characters.

The search client sends authenticated JSON-RPC `tools/call` requests for `web_search` to the selected Kiro runtime's `/mcp`, using the selected OAuth bearer and profile header, or the API key and `tokentype: API_KEY`. Returned source URLs, snippets, dates, and `maxVerbatimWordLimit` are retained. It does **not** open or fetch those URLs, follow redirects, or fall back to Exa, Brave, or direct website retrieval. This is backend search, **not arbitrary-URL full-page fetch**. The observed remote tool inventory advertised `web_search` only, not `web_fetch`; the plugin does not invent that capability. Account/organization web-tool policy can reject search independently of model catalog access.

The target machine still needs approved Kiro service/proxy/gateway access and any login/refresh access its credentials require. Kiro's service performs the web search; external result websites need not be reachable from the search client. This restriction describes this search implementation, not a network sandbox for other host tools or user-configured MCP servers.

### Shared limits

- **Attachments:** ACP remains text-only. HTTP handles current-turn images as described above. Thinking blocks are not forwarded as conversation text.
- **Reasoning output:** HTTP displays native readable reasoning and preserves eligible signed/opaque history as described above. ACP reasoning forwarding remains unchanged. Live generation entitlement and readable-summary availability are not guaranteed by catalog access.
- **Usage:** HTTP keeps a reported token total, otherwise sums the reported input, output and cache buckets. Without token counts, OMP receives `usage.tokensMissing` rather than a claim of free usage. Context occupancy and credits remain separate.
- **Planning limits:** ACP supplies no numeric limits, so it uses conservative 128,000-token context and 16,000-token output metadata. HTTP uses the live advertised limits, with conservative defaults for missing fields.
- **Trust:** these are unsandboxed host plugins. ACP launches Kiro; HTTP uses the separate managed credential store. The selected host owns tool permission decisions.

A successful model listing only proves catalog access. Authentication, quota, or service restrictions can still prevent generation. Monthly quota errors are surfaced as errors; reinstalling or logging in again does not restore quota.

## Development and verification

```bash
npm ci --ignore-scripts
npm run check
npm run lint
npm test
```

**Long-context prices.** The **Update Kiro context pricing** workflow checks [Kiro's cost table and two-tier pricing note](https://kiro.dev/docs/models.md) daily and on manual dispatch. It opens or updates one review PR only when prices, thresholds or models change. It never merges changes. For forks, enable **Settings → Actions → General → Workflow permissions → Allow GitHub Actions to create and approve pull requests** to use the default token.

Run `npm run update:pricing -- --check` to compare without writing or `npm run update:pricing` to refresh the snapshot. Review model IDs against Kiro's catalog and check both rates and the token boundary. Incomplete or contradictory documentation and disappearing models stop the update without replacing the snapshot. Confirm retirements manually before removing entries. These rates are for reviewing price tiers, not for calculating billed credits.

Historical 0.5 native-plugin tests covered scoped accounts, read-only SQLite, expiry/rejection, precise quota pools, and duplicate purchase projections with controlled HTTP peers. An isolated Linux Passession 0.13.13 smoke verified that former plugin's setup, persisted enablement across reload, Kiro source discovery, and expired-login reporting with byte-identical authentication storage. That executable and its tests are now removed; these observations do not verify the new built-in source or a daemon upgrade.

The Node suite covers child/HTTP handoffs, cancellation/process cleanup, synthetic SQLite credentials, refresh races, event framing, model routing, setup profile preservation/version prerequisites/configuration errors, and Kiro-only search requests that never fetch source URLs. Retry cases include fake-time fixed 30-second cadence beyond the old three-attempt limit, cancellation during sleep, longer Retry-After, repeated committed-text continuation with completed tools retained exactly once, credential refresh/identity checks, and safe single-use auth phases. Synthetic transient fixtures use explicit fast finite policies unless deliberately exercising the unbounded default with fake timers. Tests do not use account prompt quota.

Historical OMP RPC verification exercised command output, 22 live models, and a real session model change without generation. Earlier direct-native provider and external usage-plugin checks do not qualify Passession's built-in usage; those external implementations are no longer shipped here.

Live independent Google/GitHub device initiation and pending polling, plus Builder ID registration/device initiation, succeeded without browser approval. The actual standalone CLI also obtained a live verification link with Kiro absent from its `PATH`, then cancelled cleanly without saving credentials. A controlled CLI-to-OMP smoke exercised approval responses, private persistence, refresh rotation, actual Bun consumption, and logout. Successful new production approval/token issuance and enterprise approval interactions remain unverified; they require user approval and service entitlement. Real inference with an existing managed Identity Center login is verified below.

A live authenticated Kiro `/mcp` smoke completed naturally with ten real search results, preserving source attribution; its tool inventory exposed only `web_search`. That is live search evidence, not successful model generation, arbitrary-page fetch, or complete Windows package qualification.

For 0.4.4, [isolated CI](https://github.com/emotionbug/omp-kiro/actions/runs/40170019535) passed Node 22/24 syntax/type/lint/test/package checks and three real Bun 1.3.11 CA-boundary cases: approved trust, rejection of untrusted chains and mismatched hostnames, malformed/unreadable bundles, and caller cancellation. [Complete Windows package qualification](https://github.com/emotionbug/kiro-cli-internal/actions/runs/40178277860) passed the actual ZIP's account-bound cold startup, compiled OMP Full access writes, two 30-second recoveries without repeated completed tools, Kiro-only search/citations, usage, ConPTY TUI, unauthenticated Chrome shell, owned shutdown, and complete file integrity. Browser authentication interactions and real-provider generation are not inferred from those controlled fixtures. No local user OMP/Paseo process was started or stopped for these checks.

**Real-provider generation verified for 0.4.8:** the installed Windows OMP 18.16.0 executable used `kiro-http/claude-opus-5.5` with `OMP_KIRO_TRANSPORT` absent and `OMP_KIRO_COMMAND` pointing to a nonexistent executable. A custom system-prompt request returned its exact requested marker; the default OMP system prompt and default tool catalog also succeeded. A separate default-system run executed the real `read` tool exactly once on an isolated synthetic file, returned the actual tool result upstream, and produced the exact unpredictable file content as its final answer. No operational daemon restart or existing-session termination was required. This establishes text generation and a real read/result continuation, not every model, tool, instruction-priority guarantee, or account-policy branch. See [protocol findings and evidence boundaries](docs/reverse-engineering.md).

## License

Apache-2.0. This integration originated in the Paseo checkout; the source license notice is retained in [LICENSE](LICENSE).
