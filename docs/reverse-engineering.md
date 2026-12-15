# Kiro protocol analysis

This record separates runtime observations, static reconstruction, and unverified generation behavior. Credential values, authorization headers, refresh-token values, and account/profile identifiers are excluded.

## Linux CLI 3.10.3 and OMP 19.6.1

The [stable manifest](https://prod.download.cli.kiro.dev/stable/latest/manifest.json) identified [3.10.3 for Linux x86-64](https://prod.download.cli.kiro.dev/stable/3.10.3/kirocli-x86_64-linux.zip). The ZIP matched SHA-256 `046d199839e8b3f29b354b7f28ca3c863996d386a76b6c4f48a68248350096d1`; the extracted `kiro-cli` ELF was `b5f3ebc3dc2343016535152ecf1f8a40127c0940e23b82e2f604250865146070`. Isolated `--version` reported 3.10.3 (`ev_1810c3d99642c7264d78398f7bd2c8e186e0b961dc13ec06fe211b2a8af6a143`). `acp --help` supports v2/v3 and marks `--agent` as v2-only (`ev_de782fb453101b33e0cdad57583d6ac738f7afca1717ce86ef0564e91c589f32`). The relay depends on that option.

Static evidence: the ELF's Zstandard archive at byte 6244712 contains `@kiro/agent` 0.66.168. Its `dist/server/acp-server.js` SHA-256 is `3de5ada64dfe8abde5117a88b57d382538d007be069a5ffb9b801eee81b9f3e0` (selected source excerpts: `ev_027bcfc5f9dfb397c0392732350f4e71de1c2e1698430e39442b3decccaf8d0b`). These are direct source observations, not a complete semantic graph or a live generation capture.

- `buildRequestCommand` and `convertToGenerateAssistantMessages` (line 5464) set `agentMode` and the conversation identity. Ordinary chat selects `vibe` (line 11122). Both Smithy request definitions (lines 2743 and 10825) bind `agentMode` to the **header** `x-amzn-kiro-agent-mode`. `agentTaskType` and `rootConversationId` belong inside `conversationState`. [OMP's transform](https://github.com/can1357/oh-my-pi/blob/0ba1ad185a1dc7a8950b5afb99832c53c71d184b/packages/ai/src/providers/kiro/transform.ts) instead includes `agentMode` in the JSON object. This adapter uses the SDK binding. The presence of both service models does not establish which endpoint every engine uses.
- `jKt` (line 2770) builds effort/type fields from the model schema. It does not unconditionally add `display` or `max_tokens`. Those options follow the [documented model controls](https://kiro.dev/docs/models/effort/) and the selected profile's schema. OMP's off/floor policy is distinct from omitting CLI defaults.
- `T5r` (line 5461) separates reasoning, text, tools, metering and stop details. `j5r` (line 5464) requires matching model provenance for signed or redacted replay. `processChunkStream` (line 5522) distinguishes incomplete tool input at `max_tokens`. The adapter withholds the entire buffered batch on truncation rather than executing a subset.
- `Rmn` (`sumUsageByUnit`, line 16489) adds metering entries by unit. `Kmf` (line 18076) reads purchases from `overageCredits`. [OMP's usage projection](https://github.com/can1357/oh-my-pi/blob/0ba1ad185a1dc7a8950b5afb99832c53c71d184b/packages/ai/src/usage/kiro.ts) prefers a populated `addOnMetadata.addOns` list and otherwise uses the legacy list, not both.

## Original 2.28.0 targets

The launcher invokes `kiro-cli-chat` for ACP. Exact installed Linux x86-64 artifact SHA-256 values:

- `kiro-cli`: `a629287174f294b52ec011300e08487afff36c6e00ff746b63ac85fceba9ba91`
- `kiro-cli-chat`: `ae5e172a905bd0078e9d2faded43837d05bd684615572af9917702fc349bbd4d`

Initial REA string requests timed out at the MCP receive boundary; Rizin was unavailable, so those initial observations used read-only byte scanners and sanitized metadata probes, not decompilation or intercepted generation traffic. A subsequent focused Ghidra 12.1.4 pass completed for both artifacts after disabling GCC Exception Handlers, Decompiler Switch Analysis, Stack, and Decompiler Parameter ID. The later native findings below have their own Evidence IDs; omitted exception, indirect-flow, and calling-convention analysis remains a limitation.

## Persistent ACP/MCP

REA metadata observation `ev_f31208f66d435b49634e7381a0c62589aaa564d9475ef409f86ba16164446f47` launched an isolated bridge agent, issued `initialize`, `session/new`, and an already-current `session/set_model`, then cleaned up. No generation prompt was sent.

Observed:

- Kiro CLI Agent 2.28.0, ACP protocol version 1.
- HTTP MCP support; SSE not advertised.
- HTTP MCP initialize/initialized/tools-list discovery during session creation.
- Selected bridge mode and 22 model IDs.
- A native ACP session ID suitable for later calls.

Keeping that session and its in-flight prompt alive while OMP executes tools is the adapter design. Real-provider tool continuation was not observed because generation quota was known exhausted. Controlled child/HTTP peers exercised the state machine, including parallel calls, buffered text, cancellation, resets, and resource cleanup.

An actual OMP/Paseo runtime smoke verified one child across an OMP tool handoff and a subsequent user turn. The first ACP prompt was 8,903 characters; the second was 207; the tool continuation required no new prompt. These fixture sizes establish removal of replay/startup work in that scenario, not a production latency or billing benchmark.

The smoke also exposed mutable enumerable OMP runtime metadata on tool objects. Session reconciliation now fingerprints only the name/description/input-schema projection actually exposed through MCP, not the complete live tool instance.

## Direct HTTP and the model-catalog discrepancy

The original exploratory request used an old Q-service route and `origin=CLI`, returning two models. Further analysis found the current management target and `KIRO_CLI` origin. The current management route still returns two models with `CLI`, but all 22 with `KIRO_CLI`. The old routing is not retained as a fallback.

Current artifact-backed routing:

| Operation      | US East endpoint                                            | Target/origin                                                                                  |
| -------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Model metadata | `https://management.us-east-1.kiro.dev/`                    | `KiroControlPlaneBearerService.ListAvailableModels`, `KIRO_CLI`                                |
| Account quota  | `https://management.us-east-1.kiro.dev/`                    | `AmazonCodeWhispererService.GetUsageLimits`, `KIRO_CLI`, `resourceType: AGENTIC_REQUEST`       |
| Generation     | `https://runtime.us-east-1.kiro.dev/`                       | `AmazonCodeWhispererStreamingService.GenerateAssistantResponse`, native user origin `KIRO_CLI` |
| Social refresh | `https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken` | JSON refresh request                                                                           |
| Backend search | `https://runtime.us-east-1.kiro.dev/mcp`                   | InvokeMCP JSON-RPC `tools/list` / `tools/call`, remote tool `web_search`                      |

The artifact also contains EU Central management/runtime counterparts. That region is statically supported, not runtime exercised here. Other profile regions fail explicitly.

Key evidence:

- Current management target/origin: `ev_1f530371ada582fa6c197676af8ac351418b4a7ba43ae38e34c14f9368af40e1`.
- Current endpoint families: `ev_33000c28378bf8039eba78919eec6bdccc97bf2b947d73ee3018cd44745ccd7d`.
- Current runtime plus unchanged generation target/header markers: `ev_096b23345c503b53b3ecdac6136ad8c178abb4841718e0ecc3c2fc9bc18327d9`.
- Correct authenticated management request, HTTP 200, 22 models and token limits: `ev_6afec8dbc15e3ab3eb5e07d5395a12be54653d339b0694f873fccc5ec366ec16`.
- Independent comparison of the actual exported ACP and HTTP implementations: `ev_028b099c76f813cbb73de386e256c9bb50da5c2d690f08ea025d9b8a7bb33451`; `acpCount=22`, `httpCount=22`, identical sorted IDs, both set differences empty, exit 0.

The capture's executable digest binds the caller's Node harness, and process trees are sampled. Network packets were not captured; authenticated request/status/schema observations came from the explicit harness. These limitations do not imply generation was exercised.

## Managed backend search and retry boundaries

Live REA observation `ev_cdd8e8ace141aea7d01c57401c240620479781c4fd9a99f431c91bb148edef94` exercised the authenticated Kiro `/mcp` backend with no model-generation request. The process exited naturally with status 0 in about two seconds and returned ten real search results. `tools/list` advertised `web_search` only; no remote `web_fetch` was observed. This establishes a working backend search path for that account/environment, not arbitrary-URL full-page fetch, all account-policy branches, or Windows package qualification.

Static canonical AWS SDK 1.0.45 schema evidence `ev_ce7668f08601a63eee8a88a2743928102734e20de3a8ce0b4a26947fcf9af55c` establishes that InvokeMCP's `profileArn` is bound to `x-amzn-kiro-profile-arn`, not a JSON body field. The client sends bearer authentication, that profile header when present, and JSON-RPC `tools/call` with `name: web_search` and `arguments: { query }`. This narrow wire-binding claim is not full SDK reconstruction.

The implementation accepts 1–200 Unicode code points, caps each search response at 1 MiB, preserves source URLs/snippets and source-specific `maxVerbatimWordLimit`, and rejects malformed/mismatched RPC responses. HTTP requests go only to the supported regional Kiro runtime `/mcp`; redirects are disabled. Returned source URLs are data, never follow-up HTTP targets. There is no Exa/Brave/direct-website fallback or invented `web_fetch`. The target therefore needs approved Kiro runtime/auth connectivity (including any deployment proxy/gateway and trust roots), not direct connectivity to result websites. Other workspace/MCP tools are outside that client's network boundary.

Public OMP 18.12.6 source was reviewed for the extension contract: `ToolDefinition` takes `parameters` and `execute(toolCallId, params, signal, onUpdate, ctx)` returning `content` plus `details`; the injected `pi.zod` facade supports `refine`, `describe`, and strict objects. The HTTP extension registers a single essential `web_search` with read approval. OMP's registry replaces same-named built-ins, rather than exposing two search tools; this implementation never calls the replaced native tool. The legacy 0.4 Paseo direct provider marked search read-only, retaining Plan-mode access. Static contract review and controlled tests are not an actual new OMP-to-production search execution; JSON schema emission cannot encode the Unicode/blank refinement, so runtime validation remains authoritative.

Retry ownership changed in 0.4.2: the HTTP transport, not OMP's bounded host retry loop, owns outage recovery. Default `maxAttempts: null` means unbounded until abort, with a fixed 30000 ms delay after failures. Explicit 1–5 attempt policies and configurable short backoff remain available for bounded deployments/tests. Longer Retry-After extends the abortable delay beyond the backoff cap. Catalog/search/usage and OMP command wrappers have no shorter default total deadline; per-request response-data timeout remains separate.

Actual OMP generation opts into `continuePartial: true`. A failed published fragment is appended to local wire history after moving the prior current input/tool results once; a new continuation input preserves model/origin, tool schema, workspace context, and conversation identity without copying old toolResults. Future fragments append to the same host assistant message. Repeated partial failures create further continuations, not original-prompt/committed-output replays. This is implemented recovery behavior, not artifact evidence that the production service will always continue without textual overlap. The legacy 0.4 Paseo direct provider instead used `onRestart(info)` to replace provisional text. Tool calls remain buffered until a complete validated response; no host tool execution or entire tool turn is wrapped in retry. A lost response may represent already-billed upstream work; retry/continuation can incur another cloud charge, and no exactly-once inference claim is made.

Transient classification includes offline ENOTFOUND/EAI_AGAIN, proven connect failures, socket drops/timeouts, HTTP 408/429/500/502/503/504, and selected temporary framed errors. TLS/certificate/protocol failures, cancellation, authentication/permission/quota rejection, malformed frames/JSON, and incomplete tools are terminal. Auth safely retries DNS/pre-connect failures; refresh also retries explicit 429/503. Neither a lost/timeout single-use token response nor OIDC's polling loop replays ambiguously consumed credentials. Login/device expiry remains authoritative. Generation reloads expiring credentials during a long outage and rejects changed profile/account/issuer identity. Retry status metadata contains only attempt/limit/delay and never enters answer text.

An event-stream clean EOF between valid frames is an unresolved transport edge: there is no authenticated terminal marker in this reconstruction. After at least one event and complete buffered tools it may be accepted as completion even if text is truncated; partial frames and stream exceptions are detected separately. Search responses must still form complete JSON. The current account's known exhausted generation quota prevented new live generation probes; it was not spent re-confirming that failure. Latest source changes await isolated CI, not local checks under severe memory pressure.

Source contract for cold/offline startup (0.4.3): when the host explicitly supplies `OMP_KIRO_MODEL_CATALOG_FILE`, the async OMP extension registers authoritative static rows from genuine account-bound metadata before model resolution and omits `fetchDynamicModels`. This prevents host offline/background discovery from replacing account rows with an authoritative empty dynamic set or starting detached live discovery. Refresh requires `models.cmd` plus extension/session reload; `/kiro-models` remains an explicit live query. The legacy 0.4 direct-provider catalog/session startup used the same helper and checked the exact selected ID. Read-only managed auth establishes identity even when expired, without refresh/network/CLI side effects. The bounded version-1 snapshot contains only fetched metadata and a SHA-256 account binding, not tokens. Profile-preserving token renewal is accepted; without a profile ARN, refresh-token rotation (or access-token rotation without refresh) requires refreshed metadata. Missing/malformed/mismatched snapshots fail closed with `models.cmd` guidance. Empty remains empty, and no TTL-generated model or credential fallback exists. Without an explicit snapshot, startup/dynamic discovery retain live discovery and its 30-second transient retry/cancellation contract. Generation continues to use managed auth refresh and its existing account-change guard. Packaged readiness and real Windows/OMP proof remain the host integration's responsibility, not evidence of live generation acceptance.


## Native HTTP effort controls

Original 2.28.0 `chat --help` advertises `--effort` (`ev_7154e54bc63fa824e0de864e81790cb72e6ffc45710817ffa28bdf2d0e2a3127`). This is an original CLI feature, not a setting invented by the adapter. Official [reasoning effort documentation](https://kiro.dev/docs/models/effort/) describes model-specific schemas, the non-selectable internal `default`, and the distinct `output_config.effort` / `reasoning.effort` paths.

Native function `FUN_0940f0c0` at `0x940f0c0` in the exact `kiro-cli-chat` artifact is the relevant legacy request serializer (`ev_ba8ced858fa9b8619e7386992d55bf8427afda632c83255f4b9eb9d267abc7ac`). It sets `AmazonCodeWhispererStreamingService.GenerateAssistantResponse` and, when the optional document is present, writes root `additionalModelRequestFields` through its document serializer. Its same-object serialization also writes optional `profileArn`. This proves the existing legacy target's native wire placement; it does not substitute KAS/V3-only captures or prove a live generation entitlement. The dossier's bounded value-flow facet is truncated; these claims are from its available pseudocode and exact literal references, not a complete call-graph reconstruction.

The native model type includes `additionalModelRequestFieldsSchema` (`ev_d57afaaea186adb354a0b91bdc3cd9e316f0b7168d258c2c77d99a9404e2bac2`, `ev_20f57846b8bc2e682169ec1a14be7903621c5a527f1a7bc4725a97f52e1571bc`). Read-only management probes for the currently selected managed account returned eight models without that field for both `KIRO_CLI` and `AI_EDITOR` origins (`ev_8f6a5c8c2f4c0dad7f787865fd01a4d75c2df01a4202f40aacbc70635d3f1022`, `ev_bd1864b16a9513e156086a734ed050d8a4b28c6d54f071ac38865de66f13f9a4`). That is an account/catalog observation, not a claim that all Kiro models lack effort.

The adapter now retains genuine native schemas in live discovery and account-bound snapshots, registers only their selectable effort vocabulary with OMP, and serializes the selected host `reasoning` value under the schema-declared path. It does not fabricate support for schema-less models, treat output limits as thinking budgets, or force unsupported effort through a prompt. OMP-backed Passession profile rows carry the same advertised options so their explicit model list does not mask runtime capabilities. ACP controls are unchanged.

Controlled verification passed 51 effort/HTTP/catalog/setup tests and lint on nine changed JavaScript files. The actual installed OMP 18.18.8 RPC process loaded an isolated account-bound fixture catalog, exposed the exact Claude/GPT-shaped effort ladders, hid controls for a default-only schema, and changed session effort from `high` to `low`. These are local fixture/model-control observations, not live model generation or production UI qualification.

The legacy event dispatcher at `0x93d6ba0` recognizes `reasoningContentEvent` and calls parser `0x9452c20`, which recognizes `text`, `signature`, and `redactedContent` (`ev_06bb265266e5b369694e08afe74cd1d87454aed22e2fdc01993cf2efb0e61e79`, `ev_b02c48f5692b12f4c6e2e262753f3d9c9ee73f4fd06ad7d71e71003aac2c833e`). History serializer `FUN_09423540` writes an optional reasoning object, with `reasoningText: {text, signature?}` or `redactedContent`, not a KAS-style array (`ev_69ac1cae6c7443ad92f4983bd7020f606aca1b1c30c1f4009f27f6b6e394d808`). Signature serialization is optional. Those earlier observations establish the wire shape, not backend mandatory-echo enforcement or complete event accumulation. The subsequent implementation and its narrower replay policy are documented below.

## Native HTTP reasoning and response events

The installed Windows CLI 3.3.0 ships `@kiro/agent` 0.66.102 (`gitHead abbb9bc5af8243809d1b88ec73e262da6a175259`). Its `dist/server/acp-server.js` SHA-256 is `37ad677e768131aafcb4c40c4dce271104489f2aaa8b9ce2c34d194213e4de1c`; `tui.js` SHA-256 is `bc437bb57543b4128f5fd16b8a9ddb8baa27ebc705d5cfb3dade723296ae758e`. These are direct static inspections of the shipped JavaScript, not live inference observations. Whole-bundle REA semantic analysis was incomplete because of memory/client-timeout limits; it is not the authority for the code-path claims below.

- `parseBedrockChunkEvent` (`hhr`, source line 5292) extracts native reasoning text, signature and redacted content separately. The model stream (line 5295) carries these as distinct additional kwargs; the execution accumulator (line 5385) appends text but replaces the complete signature. ACP emits `agent_thought_chunk` (line 17542); the TUI's handler `x8r` maps it to a thought (line 527). Readable output and opaque replay data are different surfaces.
- `$dl` (line 5295) forwards signed text or decoded opaque data only when its recorded model matches the target. The adapter mirrors that same-model restriction, using OMP message provenance, and conservatively omits all failed-attempt reasoning. Only the latest reasoning phase can supply the native scalar; a later unsigned phase or ineligible merged assistant turn never inherits an older signature. This is not a guarantee that every backend requires or accepts replay.
- `buildAdditionalModelRequestFields` (line 3101) builds schema-derived effort/type controls. Requesting `thinking.display: "summarized"` in the adapter is based on the actual model schema and [documented thinking configuration](https://kiro.dev/docs/models/effort/#configuring-thinking-behavior), not a claim that the inspected CLI always sends that field. Without an advertised adaptive/summarized pair, the adapter does not synthesize these settings.
- The SDK `ChatResponseStream` union (line 3856) declares assistant, reasoning, code-reference, tool-use, tool-result, metadata, metering and context-usage events, document citations, and four error variants. Its `StopReason` enum includes uppercase `END_TURN`, `MAX_TOKENS`, `MODEL_CONTEXT_WINDOW_EXCEEDED`, `TOOL_USE`, `CONTENT_FILTERED`, `PAUSE_TURN` and `UNKNOWN`. The runtime also recognizes `COMPACTION_REQUIRED_FOR_MODEL_HANDOFF`.
- Metadata token fields are merged without resetting earlier reported buckets. Explicit credit metering is kept separately from dollar costs. Since 0.7.0, context occupancy is mapped as a percentage of the advertised context window, independently of the reported token-counter fields. Code references and document citations have no matching generic OMP content field here and remain unrendered. Server-side tool results are rejected rather than represented as host-approved execution.
- Native throttle schema binds `retryAfterMilliseconds` to `x-amzn-kiro-ratelimit-retry-after`; neither is HTTP `Retry-After` seconds. Both native carriers and the standard header are supported, choosing the longest valid delay. Native daily/monthly count-limit reasons terminate instead of retrying indefinitely.

Comparison: [`julesreyn/kiro-for-omp` at ef13db0](https://github.com/julesreyn/kiro-for-omp/tree/ef13db0f9857f29f5b6fbce8ff67c5608f69f342) displays dedicated native reasoning and also heuristically parses answer tags. It discards signatures/opaque history and can produce a timer-driven hidden-reasoning marker. This adapter deliberately uses only actual native reasoning events, does not parse answer tags, and creates no synthetic hidden marker.

Verification: 71 focused effort/HTTP/provider tests passed, with zero failures or skips; lint passed on the six changed JavaScript files. Tests cover actual CRC-framed response decoding, same-model signed/opaque follow-up history, phase indices, abort/retry isolation, native terminal reasons, refusal/tool suppression, quota classification, metering and retry units. Installed OMP 18.18.5 also loaded the real extension in an isolated temporary agent directory and printed the supplied native summary plus both answer segments under `--print-thoughts`, without displaying the signature or opaque payload. Only HTTP `fetch` was replaced for that host smoke, using disposable credentials/catalog and framed fixtures; no authenticated production generation was performed. Clean-EOF ambiguity and live readable-summary availability remain unverified.


## Original service-profile flow

These are service/account profiles identified by an ARN, not OMP context profiles. `FUN_012fdba0` reads persisted `state["api.codewhisperer.profile"]`, deserializes `AuthProfile` with `arn` and `profileName`/`profile_name`, and returns absent after retrieval/deserialization failure (`ev_086d6c2109c56b34b31e038854248cf6352b7ff8adc4e572a26985241b4b3962`). `FUN_012fd880` clones an ARN from the mutex-backed session profile cache (`ev_a3f0322affc94ea2938325f941b89a4212d3ba3b723fe0895bec66093690a544`).

Static reconstruction of entry `0x18b3af0`: an eligible cache miss triggers `list_available_profiles`; the first returned profile is installed in the in-memory cache if it is still empty, then its ARN is returned. Empty results produce the administrator-access error. This lazy path establishes in-memory caching, not a demonstrated persistent-state write (`ev_7efbfb9c358e47559c23c8f50709bd5435f8b2c071e24798adfe7429df9e9be1`).

Static reconstruction of entry `0x193fe40`: explicit selection lists assigned profiles, with a device-flow-related branch excluding profiles that disallow that sign-in method. A caller-controlled automatic branch selects the sole profile; otherwise the picker starts at the saved ARN's matching index, or zero. Selection/default handling stores the selected profile under `api.codewhisperer.profile`; the normal store branch then deletes `api.selectedCustomization` (`ev_0ba933fae9d7d28587513fdd29109ac8e93e3b558a5d622d599585de3364fe56`, `ev_a2ad61816071d2b8ed67d3d7d70c7b4bf99892b9399148898a37ee21de6eee3b`, filter `ev_481a0941380b84ea512e985992b144e9a723557b7f4dfdb7f5c234c2f20de5cc`). The automatic flag's source-level name and the policy field's exact wire name were not recovered. These entries required bounded original-ELF assembly inspection because Ghidra did not expose their literal xrefs.

The model serializer `0x94e7590` and usage serializer `0x930fb10` both support optional `profileArn` (`ev_54c7a0cbb2ff271a8a1cbcfdd5660f9ca9790f1649f3bf210d118432b8058355`, `ev_ac86a7664f8b4407bebea7b9b37349bdcad75d46ea4326288f1a4ed92e9dcd6b`); the legacy runtime serializer above does too. Their boundaries are observed, but the complete common-resolver-to-each-builder dataflow remains unrecovered.

Controlled replay separately established that an empty isolated login rejects `profile`, a valid synthetic social login rejects the command as IAM Identity Center/External-IdP-only, and a synthetic IDC DeviceCode login attempts profile listing. Network-blocked fixtures and an ineffective standard `AWS_ENDPOINT_URL` override did not prove runtime selection or persistence. No real login/profile change or generation was performed. The original CLI database and OMP's separate managed HTTP auth store are not automatically synchronized.


## Account quota and slash commands

Exact-artifact field/operation observations `ev_a4ba2eac9fff89e034422fdaa2030ab44b4e115dd3d552dfae759c4697ce1926` and `ev_f00d13779f98fee27ce93ad7438858f87d1b98baa9331b46a447e18e8ff6b6a7` identified current usage, bonus, trial, add-on, and overage structures. The quota operation retains an `AmazonCodeWhispererService` target even though model discovery uses `KiroControlPlaneBearerService`; that does not imply the old Q hostname is correct.

Live read-only `ev_73f9529862dccd2a9c3641a0bdd025c99e7eb58df0cd0d213f4b027db43f49d2` and `ev_69b10794b2389df79bec3dc01c07ded0845f8b5c6d3d6a60555a3bbd4585df88` received HTTP 200 from the current management route. Requests disabled email inclusion; the observing harness suppressed account/profile identity and credentials. These were explicit HTTPS harness requests, not intercepted CLI traffic.

The live response returned the same purchased credit pool in both `addOnMetadata.addOns` and `overageCredits`. They are alternative projections, not extra allocations. Precision fields supersede rounded integer fields. Monthly, trial, bonus, purchased, and on-demand amounts are distinct; a service overage cap is not assumed to be spendable quota. Reset/expiry dates come from authoritative Unix-second fields. Unknown quota shapes and missing dates fail explicitly, not as zero/free usage. Live paid-account purchase/base branches were observed; optional trial/bonus and EU-region branches have controlled coverage, not live-account proof. No purchase, overage configuration change, or generation was performed.

Packaged guide observations `ev_993885c4ee305f3280c07117c053efeafaa078189acebfaaac850748d148c0ad` and `ev_9ab0f259df5ee2cd1617aa0e35b4aa39a373ba879495846c70a98f58c2615f52` show engine-specific slash inventories. Some `/help` variants invoke an AI help agent. Consequently the integration implements local help and explicit account/model queries instead of forwarding arbitrary slash text to Kiro. OMP keeps its own history, compaction, tool-trust, and model machinery; ACP reset closes only the current bridge connection.

Current integration contract: Passession 0.13.18+ owns built-in usage source `kiro`; this repository retains the JS usage normalization/client for OMP `/kiro-usage`, managed login, and ACP/HTTP model transports. Profile setup installs only the OMP extension and profile; it does not inspect daemon versions, install/enable external plugins, or reload/restart the daemon. Built-in account usage reads managed HTTP credentials without refresh/write; global discovery follows the daemon environment and session discovery follows only the OMP session environment. The daemon migration retires the old external `omp-kiro` registration without deleting its source checkout, saved settings, authentication, profiles, or history. This is a source/setup contract, not a new runtime observation.

## Authentication acquisition and storage

### Current social device protocol

Exact-artifact social strings identify `/oauth/device/authorization`, `/oauth/device/poll`, and the current `https://app.kiro.dev/signin` portal:

- Device schema/path markers: `ev_45b3e7289ec3115102f8323912181ede782965d10a0e1fad70de96b948ee355c`.
- Portal/PKCE/redirect markers: `ev_8880d65d9498d3ca58fe82ec5078c5830c0f66cbd25374ea41f614735d576241`.

Live safe initiation at the fixed desktop-auth service:

- Google: `ev_bb35ca579b3ff67c0aaccc920b9fb8277133ce6eb4bfd60d42294faf11ced9c6`.
- GitHub: `ev_173b9e8db290744ad9e60ac3f713241ef6b43c9b66d3da9614712c501e157ffb`.

`POST /oauth/device/authorization` with public `clientId: kiro-cli` and `loginProvider: Google|Github` returned HTTP 200. Observed fields were deviceCode, userCode, verificationUri, verificationUriComplete, expiresInMilliseconds, and intervalInMilliseconds. Observed expiry was five minutes and interval five seconds. A poll to `/oauth/device/poll` using the private device code returned HTTP 200 `authorization_pending`. No approval was performed; codes/tokens were not emitted.

This is a distinct social-device API, not the AWS OIDC device grant. Default standalone social login uses it without spawning CLI, opening a callback port, launching an OS browser, or reading a keychain.

### Current social portal and PKCE

Current portal release `7f6e24453bd10337` was inspected without authentication. Vendor JS SHA-256 was `510fd367579e0d01265758872d627b7234ff392bfec8f3f727a3683dc2f67d71`; DeviceLogin JS was `0211cc81f6bb515650645986aff762a9d0509474dedc1277ba79179936709c7c`.

`ev_284471afa0c76e1a9fa81c69514c6d323b0270f509445162bac7eb334328b93e` and `ev_e8419528d0d42872156813d71c0564378447d40d95b29b0b72662362e699dad4` support the portal's required state/code_challenge/S256/redirect_uri/redirect_from fields and provider selection. The current portal accepts loopback HTTP(S) and approved Kiro HTTPS origins, not arbitrary custom URI schemes. It sends Google/GitHub results to the loopback `/oauth/callback` with provider, state, and code; the local client retains its verifier for exchange.

The implementation's optional loopback/manual modes validate exact redirect, state, provider, duplicates, and S256 PKCE. Manual mode binds no port and accepts a full private callback URL from the user. The device page can be feature-disabled by account; no fallback is silently selected.

Successful new social approval and credential issuance remain unexercised against production. Pending response fields and token-exchange validation were observed; approved response decoding is protocol reconstruction. If an acquired response lacks lifetime, the implementation obtains authoritative expiry through the verified refresh endpoint rather than inventing one.

### Builder ID / IAM Identity Center

Static `ev_484e93766f0781f85c25b0bf02310bc37886579f085a7bcac08b082ec35187ee` and `ev_d7d69eacd631639c9c4433d596f9842907f2a45bd2dab66706704bdc8aba6b49` identify current AWS SSO OIDC operations, device/refresh grants, default Builder ID portal, registration fields, and issuer-region metadata.

Live independent REA probe `ev_13ea00fbbca7a06c8bc0caca60a49794b232bb87b08b3bb198a3a9df9c76b83e` observed:

1. `POST https://oidc.us-east-1.amazonaws.com/client/register` with public client registration → HTTP 200.
2. `/device_authorization` with that registration and Builder ID portal → HTTP 200; ten-minute expiry, one-second minimum interval.
3. `/token` with the device grant after waiting → HTTP 400 `authorization_pending`.

The exact current CLI clientName/scope vector was not recovered. The implementation uses the live-accepted `Kiro CLI` name and three historical public CodeWhisperer scopes. This proves service acceptance of initiation, **not exact equality with every current CLI registration request or enterprise entitlement**. Primary supplementation: [public Builder ID implementation](https://github.com/aws/amazon-q-developer-cli/blob/15cc8f3cd18c4272925ce1c7053268eedff1ea0a/crates/chat-cli/src/auth/builder_id.rs), [scope constants](https://github.com/aws/amazon-q-developer-cli/blob/15cc8f3cd18c4272925ce1c7053268eedff1ea0a/crates/chat-cli/src/auth/consts.rs), [AWS regional OIDC endpoints](https://docs.aws.amazon.com/general/latest/gr/sso.html#awsssooidcservice_service).

Issuer region is not inference-runtime region. At this initial capture, enterprise approval, successful live OIDC issuance/refresh, and inference acceptance of newly issued OIDC credentials were unexercised. Subsequent Windows Identity Center profile and real-generation observations are recorded below.

### Managed store, refresh, and migration

The HTTP transport now uses a separate owner-only SQLite store. Login acquisition returns credentials in memory; only the parent storage layer persists them. No OS keychain or CLI installation is required. Compare-and-swap guards refresh and pending-login races; logout writes a tombstone so an older pending operation cannot restore credentials.

The managed path is `$XDG_CONFIG_HOME/omp-kiro/auth.sqlite3`, defaulting to `~/.config/omp-kiro/auth.sqlite3` on both POSIX and Windows. An absolute `OMP_KIRO_AUTH_FILE` overrides it; login `--auth-file` and the later host must identify the same store. A portable package must supply its intended private path explicitly, not rely on implicit discovery beside its executable.

CLI SQLite is now an explicit read-only social-import source, not an implicit runtime fallback. Original schema/field evidence remains relevant to import:

- Schema: `ev_b5150013c85f00f6d05176da76be6b079927bff62e222a2e6b5a8ae3538b1809`.
- Token field names/provider/region only: `ev_dd9d1e9bd5d421bce92556ddfda6c7d6a5ed8bf90413be23688beccbdbd2bef5`.
- Successful Google refresh: `ev_7df5062c6a3e65de90711e61c9d4035047dda8bb073871a07b393746fe04bff8`; HTTP 200 with accessToken, expiresIn, profileArn, and refreshToken. Only schema predicates were emitted.

### Standalone command verification and environmental boundary

REA `ev_b5c79e19cf4db6f70409982243383b57b06fc35867c645e63e6bd53773b8190b` ran the actual new authentication CLI with a `PATH` excluding the local Kiro executable. It received an official live Google verification link, then was intentionally cancelled with SIGINT, exit 130; no credential file was created and no approval attempted. The observing harness suppressed actual verification codes/URLs and emitted predicates only.

A separate controlled real-HTTP/CLI smoke exercised initiation → pending → approved credential decoding → private store → refresh rotation → actual Bun-hosted OMP use → logout. It used synthetic credentials and a local upstream fixture, not production approval.

The user-reported environment-specific native CLI failure was not rerun. No specific root cause is asserted. Device acquisition removes local callback, browser-launch, and keychain dependencies; it still requires outbound HTTPS, provider feature availability, user approval, and applicable organization policy.

## Historical 0.4 Paseo runtime evidence

This section records the former JavaScript direct-provider integration. The subsequent 0.5 external native usage plugin was also retired when account usage moved into Passession's built-in source in 0.13.18. Coding agents stay in OMP. These historical observations do not establish current built-in usage compatibility.

The former provider imported implementation modules from `server/` through the old Paseo runtime compiler. Its direct sessions defaulted to `full`; explicit/restored `ask` and `plan` remained authoritative. That provider and its runtime-specific tools are no longer distributed.

Actual isolated-daemon observation `ev_a2720ad1c9461378778134522fdcbb8b408b48f4a4ce9692ac48fb24bde41186` loaded the directory plugin, wrote a real workspace file through a controlled HTTP tool call, returned its actual result, denied a separate write, and approved the real injected `paseo/list_agents` MCP call. Metadata commands produced no additional generation. All account credentials and upstream generation were synthetic; non-loopback external requests were blocked.

An initial actual refresh exposed changing user IDs and missing query user rows. After correction, `ev_e99ce981599d92f28869eff93ab4243e19ca72c28907d44cdc23e60719735519` proved exact deep equality of all ten provider timeline items, including four user rows and stable tool IDs, across SDK refresh. Query commands stayed out of native generation history. Core-generated envelope timestamps and envelope turn IDs are not preserved by current Paseo rehydration; no exact-envelope claim is made.

The former rendered Usage panel displayed controlled Kiro Pro quota and fractional credit balances. The installed 0.4 plugin separately returned the actual 22-model catalog and real account quota without restarting the daemon or calling generation. Its SDK usage fetches read but never refreshed/wrote the managed login. Its `PluginAgentSession` lacked `usageSession()`, so those observations established global quota only, not current built-in session-scoped integration.

## Generation reconstruction and its limits

The direct transport maps native conversation history, tool specifications, assistant tool uses, and actual tool results. It decodes AWS event-stream prelude/header/payload framing with both CRCs. The original reconstruction normalized system-prompt arrays into a top-level string and placed labeled developer instructions there; the live 0.4.8 observations below supersede that instruction mapping.

Artifact `system_prompt`/`systemPrompt` observations established field names, **not server acceptance or account feature availability**. At the original capture, successful inference and real generated event sequences were not exercised because that account's monthly quota was exhausted. No generation request was made to re-confirm that error. A different managed Identity Center login subsequently exposed the rejected field and enabled real generation verification below.

The older public generated AWS SDK supplements native conversation/tool/event framing, not current endpoint/origin selection:

- [Generation operation](https://github.com/aws/amazon-q-developer-cli/blob/15cc8f3cd18c4272925ce1c7053268eedff1ea0a/crates/amzn-codewhisperer-streaming-client/src/operation/generate_assistant_response.rs)
- [Conversation serialization](https://github.com/aws/amazon-q-developer-cli/blob/15cc8f3cd18c4272925ce1c7053268eedff1ea0a/crates/amzn-codewhisperer-streaming-client/src/protocol_serde/shape_conversation_state.rs)
- [User context/tool serialization](https://github.com/aws/amazon-q-developer-cli/blob/15cc8f3cd18c4272925ce1c7053268eedff1ea0a/crates/amzn-codewhisperer-streaming-client/src/protocol_serde/shape_user_input_message_context.rs)
- [Event stream serialization](https://github.com/aws/amazon-q-developer-cli/blob/15cc8f3cd18c4272925ce1c7053268eedff1ea0a/crates/amzn-codewhisperer-streaming-client/src/event_stream_serde.rs)

Earlier controlled HTTP fixtures, synthetic SQLite credentials, and the actual Bun-hosted OMP plugin exercised native payload mapping, fragmented framed responses, actual OMP file writes, returning real tool results, follow-up output, and usage handling. Those observations establish adapter integration only; production generation evidence starts in the 0.4.8 section below.

## Windows IAM profile resolution (0.4.7)

The installed Windows x64 Kiro CLI reported version 2.35.1. REA bound its PE image with SHA-256 `6f8898ee80578e2a22848fe06fc109c6b0afd1ef48a555a103b05baec548abdc`. Native decompilation was unavailable because Ghidra was not configured; the following are ordinary process/API observations, not decompiled control-flow claims.

- The CLI's non-secret identity metadata identified its existing Google login. An isolated ACP initialize/session-new handshake returned eight models and was closed without a generation prompt.
- The separate managed Identity Center login had valid credentials issued in `ap-northeast-2`, but no `profile_arn`. The current management model request failed with HTTP 400 `ValidationException: Invalid profileArn`.
- Authenticated `KiroControlPlaneBearerService.ListAvailableProfiles` at the current US East management endpoint, with `origin: KIRO_CLI`, returned HTTP 200 and one `profiles` row containing `arn` and `profileName`. No pagination token was returned. Credential and profile identifier values were excluded from diagnostics.
- Using that assigned ARN in memory allowed the same Identity Center account to retrieve 21 model IDs, including the current Claude 5.5 and GPT 5.6 families. This separates the SSO issuer region from the Kiro service region and does not establish that the Google and enterprise accounts have identical entitlements.
- After the shared authentication fix, the actual OMP 18.16.0 executable loaded the 0.4.7 extension with `OMP_KIRO_TRANSPORT` absent, ambient extensions disabled, and `OMP_KIRO_COMMAND` pointing to a deliberately nonexistent executable. It returned all 21 `kiro-http` models without invoking Kiro CLI. The selected profile is persisted with compare-and-swap for subsequent HTTP operations.

Controlled regression cases cover unresolved OIDC metadata, one-time persistence, concurrent initialization, identical cross-process resolution, login/logout races, pagination and explicit profile selection, invalid catalogs, and retaining refresh rotation when profile discovery fails. No production generation, purchase, permission grant, CLI logout, or operational-daemon restart was performed.

## Windows real-generation validation (0.4.8)

The user reported HTTP 400 `com.amazon.kiro.runtimeservice#ValidationException: Improperly formed request` for `kiro-http/claude-opus-5.5`. Controlled live requests used the same managed Identity Center account and selected model, synthetic text only, and bounded cancellation:

- A minimal direct HTTP prompt returned `PASEO_KIRO_HTTP_OK`.
- Adding workspace context alone succeeded.
- Adding a standard read-tool declaration alone succeeded.
- Adding the top-level string `systemPrompt` alone returned the reported 400. This isolates that field for this account; it is not evidence that every account rejects it or that model discovery implies generation permission.

The independent [native-context compatibility findings](https://firlab.app/kiro-provider/reference/protocol#_7-native-context-decision) also describe feature-gated `GenerateAssistantResponse.systemPrompt` support. That third-party report supplements, but does not replace, the live observations above.

The shared request builder now retains system instructions once before the first supported user input and keeps labeled developer instructions at their original conversation positions. It does not discard instructions, manufacture an assistant acknowledgement, switch endpoint/model/account, retry a validation error, or fall back to ACP. This is legacy text projection, not a claim of upstream-enforced role priority. Tool approval remains enforced by the host.

Actual installed OMP 18.16.0 verification used the default HTTP plugin with no transport environment setting, a deliberately nonexistent Kiro CLI command, and ephemeral sessions:

1. A custom system-prompt run returned exactly `OMP_OPUS_55_HTTP_OK`.
2. A run with the default OMP system prompt and default tool catalog returned exactly `OMP_DEFAULT_TOOLS_OK`.
3. A default-system run with only the read tool enabled executed that real tool once against a temporary file containing an unpredictable marker. The first assistant response ended in `toolUse`; the next ended in `stop` with exactly the file's actual contents. Both responses reported `claude-opus-5.5`.

Syntax, type, and lint checks passed. The HTTP/auth/catalog regression run passed 62 tests with one platform-specific private-file-mode check skipped on Windows. Regression coverage includes instruction ordering without host-history mutation, retained tool-use/result associations, instruction-only input rejection, and instructions retained once across repeated response continuations. No interactive login, native CLI account change, operational-daemon restart, or existing-session termination was performed.

## Stream `error` exceptions and unadvertised tool names

Two OMP sessions on `kiro-http/claude-opus-5.5` ended with `stopReason=error`: one with `Kiro error: Encountered unexpectedly high load when processing the request, please try again.` after published text, the other with `Kiro requested a tool not supplied by OMP.` after a tool call. Both were adapter classification failures, not host failures.

- [Event stream deserialization](https://github.com/aws/amazon-q-developer-cli/blob/15cc8f3cd18c4272925ce1c7053268eedff1ea0a/crates/amzn-codewhisperer-streaming-client/src/event_stream_serde.rs) maps `:message-type: exception` with `:exception-type: error` to `InternalServerError` (the `InternalServerException` shape, retryable as a server error). The adapter formatted that member name as `Kiro error`, so its transient `InternalServerException` rule never matched and the published text was not continued. 0.5.2 mapped the union's error members only when they arrived as `:event-type` variants; the exception-frame form still kept the raw name. The installed Kiro CLI 2.28.0 `kiro-cli-chat` artifact also contains its retry classifier's literal high-load message followed by `ServiceUnavailableException` and `Service overloaded error detected`.
- [Conversation invariants](https://github.com/aws/amazon-q-developer-cli/blob/15cc8f3cd18c4272925ce1c7053268eedff1ea0a/crates/chat-cli/src/cli/chat/conversation.rs) state that a history tool use absent from the current tool list causes a backend validation error, and rewrite such names to the [`dummy` tool](https://github.com/aws/amazon-q-developer-cli/blob/15cc8f3cd18c4272925ce1c7053268eedff1ea0a/crates/chat-cli/src/cli/chat/tools/tool_index.json). The installed 2.28.0 artifact contains the same dummy description.
- OMP's agent loop resolves a returned call by advertised name, `customWireName`, then the host's fallback resolver (`xd://` device mounts called by top-level name); otherwise it returns a `Tool … not found` result with suggestions. Rejecting unadvertised names in the provider pre-empted that contract and discarded the turn.

The transport now maps union error member names through the same table for both frame forms, returns unadvertised tool calls to OMP, and projects their history names to `dummy` with the native placeholder specification only when needed. Malformed/incomplete tool calls and CRC/frame errors remain terminal. These are static source/artifact findings plus controlled fixtures; no live overload or unadvertised-tool generation probe was spent.

## Foreign tool-use IDs (0.8.0)

An OMP session switched from Codex to `kiro-http/claude-opus-5.5` received HTTP 400 for every turn on two accounts. Its 49 historical tool calls were all paired with results, but every ID was a 91-character Codex Responses composite `call_…|fc_…`, which the transport forwarded verbatim as `toolUseId` on both the history tool use and its result.

A controlled live probe on the managed login of the development machine sent two minimal `claude-haiku-4.5` requests that differed only in that ID: a history tool use of the built-in `read` tool, its result, and a one-word instruction.

- 91-character ID containing `|`: HTTP 400 `com.amazon.kiro.runtimeservice#ValidationException: Invalid tool use format.`
- The same ID replaced by a 49-character `[A-Za-z0-9_-]` value: completed normally.

OMP's own built-in Kiro provider (`packages/ai/src/providers/kiro/transform.ts` at oh-my-pi `051aa02e0b`) normalizes tool-call IDs to 1–64 `[a-zA-Z0-9_-]` through its shared `transformMessages` pipeline before building `toolUseId`. The probe did not separate length from character set; the transport applies both bounds. A valid ID passes unchanged; any other ID becomes its first 47 characters with invalid characters replaced by `_`, plus `_` and 16 base64url characters of its SHA-256, applied identically to the tool use and its result so pairing survives and distinct sources do not collide.

## Turns OMP continues without user input (0.8.1)

A long `kiro-http/gpt-6.2-astra` task with two subagents and one open todo ended with `Kiro HTTP turn must end with a user message or actual tool results.` The request builder rejected every context whose last non-developer message was not a user message or tool result. OMP continues agents without user input: at oh-my-pi `051aa02e0b` its todo tracker (`packages/coding-agent/src/session/todo-tracker.ts`) appends a `developer` reminder after the final answer and schedules a continuation, so the context ends `assistant`, `developer`.

OMP's built-in Kiro provider (`packages/ai/src/providers/kiro/transform.ts` at oh-my-pi `051aa02e0b`) never rejects that shape. `toTurns` groups the transcript repaired by `transformMessages` into alternating turns that open and close on a user turn; an empty user turn is sent as `Please proceed with the task.`, and assistant turns with neither text nor tool calls are skipped. `transformMessages` pairs each surviving tool call with exactly one result, pulling a later real result forward or synthesizing `No result provided` (`aborted` after an errored or aborted turn), drops duplicate results, and keeps a result whose call no longer exists as a `<stale-tool-result>` user note when no call is waiting.

The transport now applies the same transcript repair and turn shape before its own projection (developer labels, reasoning replay, placeholder tool specifications, ID mapping). No live generation request was spent on this change; controlled fixtures cover a trailing reminder, a trailing answer, a leading answer, late, missing, duplicate and stray results, and a dropped thinking-only aborted turn.
