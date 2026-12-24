# Changelog / تاریخچهٔ تغییرات

## Unreleased — relay hosts, API bridge, About tab, two-step model picker, Psiphon and AgentRouter removed

### Removed — v1.15.25

- **The Vercel rewrite relay is gone.** It was a Vercel project holding only an external
  rewrite to opencode.ai, with no Function in the path. It turned out to run on Vercel's
  Fluid compute and to be heavily limited there, so the option was removed at the owner's
  request. Gone with it: `relays/vercel-rewrite.mjs` and its doc, the deploy card
  and region list, the server-side deploy, test, recycle and delete branches, four
  translation keys and two style rules. `PLATFORMS` is Vercel, Netlify and Railway.
  A relay list saved by an older version drops its `vercel-rewrite` and
  `vercel-rewrite-test` entries on load, the same way leftover Cloudflare entries were
  dropped, instead of keeping routes that can no longer be tested or deleted. The three
  tests that used a rewrite relay as their subject now use a normal Vercel relay, and a
  new test loads a mixed store and proves only living platforms survive (it fails on the
  old filter).

### Fixed — v1.15.24

- **The relay Test uses the model the chat session actually uses.** The test used to
  always send a synthetic `deepseek-v4.1-flash-free` probe, so a relay that chat serves
  fine with the selected model and reasoning variant could report a 429 from a limit
  on that fixed probe model. The test now reads the most recently updated engine
  session's model, resolves its reasoning variant to the provider's `reasoning_effort`,
  and sends that through the relay. The notice after a test names the model and variant
  used, so the result is reproducible. Unit test added in `tests/relay-test.test.mjs`.
- **The relay Test no longer borrows the chat path's spent-address list.** On a 429 the
  chat path marks the exit address "spent" and asks the relay to avoid that address
  (`x-relay-avoid`). The test inherited that list, so on a pool the chat had already used
  up it could get the relay's "rotate" answer without the provider ever being asked —
  reporting a limit the test itself never measured — and it also wrote its own findings
  back into the chat path's book. The test now sends no `x-relay-avoid` and does not
  write spent addresses: its verdict is that relay's real answer on that moment, a real
  429 shows 429 and a healthy relay shows healthy. Five rotation tests were rewritten to
  assert the isolation (no avoid header, no spent writes, truthful verdicts).

### Fixed — v1.15.23

- **A relay under test is no longer shown Ready before its result.** The user saw
  every relay turn *Ready* first and then flip to 429: the test's reachability ping set
  `status = "healthy"` and saved it, and the model call that follows answers seconds
  later. A relay now reads *Testing…* from the moment its test starts until the model
  has answered (a new `testing` status, written twice: once at the start, once with the
  result), and the row shows the address the model call actually left from — during the
  test the row keeps its previous address instead of changing as the ping and each
  instance rotation report theirs. While a test (single or collective) runs the Relays
  page refreshes every second, so *Testing…* is visible in real time; the chat header
  counts relays under test neither healthy nor limited and says "Testing relays…" when
  every relay is.
- **A test that ends on the relay's own "address used up" answer is a limit, not an
  error.** When every rotation was used up the last answer is the relay's 409
  `x-relay-rotate` answer; the old code recorded `HTTP 409` as a model error. It now
  reads `HTTP 429` with "Every address this relay could get is rate limited".
- Tests: four new cases in `tests/relay-test-rotation.test.mjs` (22 total), each proven
  to fail on the previous code. Verified live in the panel with a real test: the row read
  `Testing…` for the whole run (the old code showed `HTTP 429`/the ping's address during
  it) and the address changed only when the result arrived.

### Fixed — v1.15.22

- **The relay Test judges a relay the way chat uses it.** A relay is a function: the
  test wakes a fresh instance, and the provider's free tier limits by exit address, so
  one cold attempt could answer HTTP 429 while a chat request, which on a 429 moves to
  another instance and tries again, was served by the same relay. The test used to stop at
  that first 429 and show a working relay as limited. `probeRelayInference` now does what
  the chat path does, on that one relay only: up to the configured number of rotations
  (`relayRotations`, default 4), marking a 429 address as used up so the relay skips it.
  The banner says how many instances were tried, and a relay is reported healthy only
  when a model really answered. What belongs to the user's routing is not touched: the
  primary route, cooldowns and statistics stay as they were. Proven live on the user's
  own relays (Osaka: 3 and 5 instances tried, each address answering 429; Tokyo: 5).
- **The relay's own "address used up, rotate" answer is followed, not reported as a
  model error.** A fresh instance that lands on an address the panel already knows is
  used up is answered by the relay itself (HTTP 409 with `x-relay-rotate`) without calling
  the provider; the old test recorded that as "the model did not answer (HTTP 409)".
- **A model call that times out is no longer shown as an unreachable relay.** The ping a
  moment earlier proved the relay is reachable, so the relay now reads *Untested* with
  "the model did not answer (no HTTP status)" instead of *Error*.
- **A request the caller cancels is no longer counted against the relay.** Stop button,
  closed tab or a client timeout makes the panel cancel its own upstream call; the chat
  path recorded that as `unreachable: This operation was aborted`, and on a long request
  that walked the pool a whole pool of healthy relays turned red. It also never settled:
  it went on to recycle the relay and send again on a signal that was already aborted.
  Now the cancelled request returns at once and the relay keeps its status. Found live:
  15 of the user's 19 relays showed *Error* with that text while all of them answered.
- Tests: `tests/relay-test-rotation.test.mjs` (16 cases, in `npm run test:relays`) with a
  scripted function relay — a limited first instance that the next one answers, the avoid
  list, the 409 rotate answer, the rotation limit, a non-429 upstream failure, a timeout,
  an address kept as used up, routing/statistics untouched, a cancelled chat request.
  Nine of them fail on the old one-shot test and the cancel case fails on the old chat path.
- Not changed, reported as found: Vercel *Deployment Protection* answers the relay's URL
  with a login page, so the relay code never runs and Test reports HTTP 401 "Protected
  deployment". Three of the user's relays are in that state; they were deployed into a
  Vercel team scope (their URLs carry the team suffix) while the sixteen working ones are
  in the personal scope. And the used-up address book lives in memory only, so it is lost
  on a panel restart.

### Fixed — v1.15.21

- **Vercel region list: replaced invalid `tpe1` (Taipei) with Vercel's real `yul1`
  (Montreal).** Vercel has 19 compute regions (`vercel.com/docs/regions#region-list`)
  and `tpe1` is not one of them, so any batch deploy that selected all regions failed on
  that one entry with `Invalid region selector: "tpe1"`. `VERCEL_REGIONS` in the page
  (used by both the normal Vercel relay and the rewrite relay) now lists Vercel's 19 real
  regions with `yul1` (Canada — Montreal) in place of `tpe1`.
- **Server-side Vercel region validation.** `deployVercel` and `deployVercelRewrite` in
  `server/relay-manager.mjs` used to check only the shape of the region code (`^[a-z]{3}\d$`),
  which let an invalid code travel all the way to Vercel before failing. An unknown code
  is now refused locally before anything is uploaded, in English or Persian; an empty
  region still defaults to Frankfurt (`fra1`). Added `tests/relay-deploy-region.test.mjs`
  (8 tests, wired into `npm run test:relays`) and confirmed it fails on the old shape
  check.

### Changed — v1.15.20

- **The Relays page is a dashboard now.** Same actions, new layout:
  - **Header.** Back link, title, a one-line subtitle, the *Relay system* switch with its
    On/Off state, and one primary button, *+ Deploy Relay*. Messages are slim bars with a
    *Details* toggle; they are green for good news, amber for warnings and red for errors.
  - **Health strip.** Total relays, Healthy/Ready, Rate-limited/Error and Active route.
    Each card is also a filter for the pool.
  - **Three tabs.** *Relay Pool* (the list), *Routing & Failover* (the settings, in cards
    of at most 840px) and *Deploy Relay* (a 2×2 grid of provider cards with their
    trade-offs and how many relays of each are deployed).
  - **Pool rows.** One compact row per relay: tick box, status dot, name, region, provider,
    egress IP in monospace, colour-coded ping (green under 300ms, amber under 1000ms, red
    above), status badge and the actions (primary star, Test, on/off switch, more menu).
    Clicking a row expands it to the full URL with a copy button, the full error and the
    metadata. The direct connection is pinned on top. A toolbar offers search (name,
    region, IP, URL), status pills, a provider filter, *Refresh* and *Test all*.
  - **Bulk selection.** A bar appears only when something is ticked: select all matching,
    enable or disable the selected relays, delete the selected ones. *Delete all relays*
    moved to the toolbar's `…` menu and to a Danger zone card on the Routing tab.
  - Every delete asks in an in-page dialog instead of the browser's `confirm()`.
- **Fixed: "Clear limit" also disabled the relay.** The old button sent the opposite of
  the relay's enabled flag together with the limit reset, so clearing the limit of a
  running relay silently turned it off. Enabling and clearing are two actions now, and a
  relay whose limit was cleared reads *Untested* instead of *Healthy* (it is healthy only
  when a model answers through it).
- **Fixed: the statistics table broke every relay name.** Beside the events card the
  table was too narrow, so each name wrapped over three lines. It is full width now and
  the events list sits under it.
- **Persian.** Eight region names (Osaka, Taipei, Dublin, São Paulo, Cleveland, Washington,
  Portland, San Francisco) and the ten token instructions of the deploy dialogs were
  shown in English; all translated. Unused strings and 85 unused style rules of the old
  layout were removed.
- Checked in the panel in Persian and English: an 89-step browser audit of every action
  (search, filters, selection, switches, primary route, test, menus, dialogs, copy,
  routing settings, deploy cards, header switch, back link) with no page error, and the
  collective test, the Clear-limit path and the message colours each proved separately.
  No real relay was deleted and no setting was left changed.

### Added — v1.15.19

- **Collective relay test.** The pool bar has a *Test all relays* button. Every relay
  gets the full test (reachability plus a real model call), three at a time; the button
  shows "Testing x of y…" while it runs, and the summary reports how many relays are
  healthy, how many are reachable but model-limited and how many failed, naming the ones
  that are not healthy. The summary is a warning unless every relay is healthy. It
  replaces the small *Test all* button in the card header, which tested one relay at a
  time and only reported a count. Checked in the panel in Persian on the 18-relay pool
  (18 relays in about 15 seconds).

### Changed — v1.15.18

- **The relay Test button runs a real model call.** The test used to check reachability
  only — the model list through a rewrite relay, or the relay's own ping — and reported
  "healthy" while every model call through that relay was rate limited. After the
  reachability check the test now sends one real completion through that relay
  (DeepSeek 4.1 Flash when the engine offers it, otherwise another DeepSeek or the
  first OpenAI-compatible opencode model) and reports the answer. The relay is healthy,
  and a limit on it is cleared, only when a model answered; a 429, 5xx or unreachable
  model call fails the test and puts the provider's reason on the card and in the
  banner. `npm run test:relays` now also runs `tests/relay-test.test.mjs` (6 tests with
  a fake relay and provider). Verified live: the same rewrite relay that passed the old
  test answered HTTP 429 from the model through the new one.

### Added — v1.15.17

- **Bulk relay deletion.** Relay cards in the pool have a tick box, and a bar above the
  list offers Select all, a live selection count, *Delete selected (n)* and *Delete all
  relays*. One request deletes several relays; each takes the single-delete path
  (`deleteRelayById`): the deployed project, site or service is removed on the provider
  first, and the relay leaves the list only after the provider agreed. They go one after
  another, so a provider refusal keeps that one relay listed (and selected, for a retry)
  while the rest are still deleted. The response reports every relay — deleted on its
  platform, only removed from the list (no saved token), or failed with the provider's
  reason — and the panel shows those counts. Both actions ask for a confirmation that
  names the count and says the copy on the platform goes too. Deleting every relay
  switches relay routing off. New route `POST /app/relays/delete-batch` (`{ ids }`) and
  `npm run test:relays` (6 tests: temp relay store and a fake provider, so the real
  relay list and cloud accounts are never touched). Checked in the panel in English and
  Persian with every confirmation cancelled, and the route with an unknown id.

### Added — v1.15.16

- **The API bridge honours client `tools` (harness mode).** When an OpenAI or Anthropic
  request carries `tools`, the bridge calls the OpenAI-compatible provider behind the
  chosen model directly (base URL and key from the engine model row) and returns the
  provider's `tool_calls` / `tool_use` blocks to the client, with
  `finish_reason: "tool_calls"` / `stop_reason: "tool_use"`. The client runs its own
  tools and sends the results back; `tool_use` becomes assistant `tool_calls`,
  `tool_result` becomes `role: "tool"`, and system prompts, `tools` and `tool_choice`
  are translated for the provider. A request without `tools` keeps agent mode (the
  engine runs its own loop and returns the final answer). Models whose provider is not
  OpenAI-compatible chat (responses-API packages) answer with `400 tools_not_supported`
  instead of silently dropping tools. Verified with `npm run test:harness` (fake
  provider, both protocols, streaming and non-stream, tool-result follow-ups) and live
  through the panel API (harness dispatch on both endpoints, 400 for non-callable
  models, direct provider errors surfaced unchanged). Harness mode follows the relay
  routing: while a relay is active the engine model rows point at the panel's relay
  gateway, so the direct provider call goes through it like an engine request.
- New module `server/api-harness.mjs` (request conversion, direct provider call,
  streamed tool-call aggregation) and `npm run test:harness` (14 tests with a fake
  provider: no network, no quota).

### Fixed — v1.15.16

- **A streaming harness request reports an early provider failure with the provider's
  real HTTP status.** A `stream: true` request used to commit a 200 SSE response before
  the provider had answered, so a rejection (429 free usage, 401, 5xx) arrived as an
  error event inside a successful stream and the client's own retry logic never saw it.
  The response is now committed when the provider accepts the request; a rejection
  inside a 15 s grace window answers with the real status and a JSON error on both
  protocols. Past the window the stream is committed anyway (heartbeats, in-band error),
  so a slow provider never leaves the client without bytes. Verified live through the
  panel API: both protocols answered HTTP 429 with the JSON error body.

### Added — v1.15.15

- **Skills can be attached to API requests.** `skills` / `skillIds` on an OpenAI or
  Anthropic request body (ids like `opencode`, `report`, `browser`, or `{ id }` objects) are
  passed to the engine prompt as `PromptInput.SkillAttachment`, the same way the panel's
  skill chips work. Verified live: the engine records the skill content on the user message.
- MCP servers configured in Settings → MCP servers stay engine-global, so their custom
  tools are already usable by API sessions.
- Note: at that point harness-side `tools` sent in the request body were still not
  honoured (the engine has no per-prompt tool registration). Harness mode added in
  v1.15.16 implements standard function calling.

### Fixed — v1.15.14

- **The API bridge no longer forwards the engine's internal tool calls.** On a tool-using
  question the engine's own agent loop (files, shell, ...) emitted `session.tool.*`
  events, which the bridge forwarded to the API client as `tool_calls` and ended with
  `finish_reason: "tool_calls"`. Clients then tried to call a tool they did not have and
  retried in a loop — the same answer repeated and never stopping. Tool events are now
  swallowed; text/reasoning blocks are keyed per `assistantMessageID` so multi-step turns
  do not collide; answers end with `finish_reason: "stop"` (`end_turn` in Anthropic) and no
  `tool_use` block is sent.
- **The bridge reads the final answer from the newest assistant message.** The engine's
  `/api/session/{id}/message` list is newest-first (idle, final assistant, tool-call
  assistant, user). The helpers took the last array element, which on a tool-using turn is
  the tool-call message — the non-stream reply was empty with a bogus `tool_calls`. They
  now pick the assistant message with the largest `time.created`.

### Fixed — v1.15.13

- **The API bridge ignored the requested agent too.** The engine ignores `agent` in a
  prompt body the same way it ignores `model`; the bridge now calls
  `POST /api/session/{id}/agent` before prompting. `reasoning_effort` (low/medium/high) is
  mapped to the model's engine variant when one exists.
- **API model names match the chat picker.** The API / Connect **Test model** dropdown
  shows `DeepSeek V4.1 Flash 1214 Free — opencode/deepseek-v4.1-flash-free` instead of the
  bare id; `/v1/models` carries the same display name in `name`. Requests may use the
  display name, the full id, the bare id, or a `:variant` suffix.

### Fixed — v1.15.12

- **The API bridge ignored the requested model.** `runCompletion` passed the model in the
  engine's prompt body, but the engine ignores that and answers with the session's own
  model (its default, `big-pickle`). The bridge now calls
  `POST /api/session/{id}/model` right after creating the session, so the requested model
  (e.g. `deepseek-v4.1-flash-free`) really answers. Verified live: the response `model` is
  now `opencode/deepseek-v4.1-flash-free`, not `opencode/big-pickle`.
- **Model lookup accepts more forms.** `resolveModel` now matches the full id
  (`opencode/deepseek-v4.1-flash-free`), the bare id (`deepseek-v4.1-flash-free`), the
  display name (`DeepSeek V4.1 Flash 1214 Free`) and a `:variant` suffix
  (`opencode/deepseek-v4.1-flash-free:max`); `/v1/models` lists each model's reasoning
  variants (`low`/`high`/`max`).

### Removed — v1.15.11

- **The Cloudflare relay is removed from the project.** A Worker relay reached opencode.ai
  (200 models, streamed) but every location exits from the same shared Cloudflare address
  that opencode.ai sees, and the free quota is not per-IP, so it was not useful for OpenCode
  traffic. Removed: the `Deploy on Cloudflare` card and deploy dialog (account ID, region
  grid), `CLOUDFLARE_REGIONS`, `deployCloudflare`, the Cloudflare delete branch, the
  `canCarryTarget` exclusion, `app/server/relays/cloudflare-worker.js`, the related CSS and
  i18n keys. `PLATFORMS` is now Vercel, Vercel rewrite, Netlify and Railway. Existing
  `relays.json` files drop any leftover Cloudflare entries on load; a deploy request for
  `cloudflare` is refused with the new platform list.

### Changed — v1.15.10

- **The General tab no longer shows the compact API bridge block.** The `ApiBridge` component
  was removed; the API / Connect tab is the single place for the switch, URLs, key and
  snippets.
- **Anthropic Base URL is the origin, not `/v1`.** OpenAI SDKs append `/chat/completions`
  (so the OpenAI base ends in `/v1`); Anthropic SDKs append `/v1/messages` themselves, so
  `ANTHROPIC_BASE_URL` is `http://127.0.0.1:5178`. The Claude Code snippet was updated to
  match; the endpoint itself was unchanged and verified with a live call through the origin.

### Fixed — v1.15.9

- **A finished reply no longer leaves the composer stuck on "Writing the response…".**
  - `session.execution.succeeded` / `failed` / `interrupted` now clear `busy` directly in
    `handleEvent` (not only through the 50 ms reducer batch), so a lost event or a message
    snapshot in flight can no longer leave the Stop button showing after the reply.
  - The 4-second `/api/session/active` poll now runs while the tab is hidden too, and a
    stale "running" answer is ignored: a `runGeneration` counter changes on every run
    start/end, and `lastTerminalEventAt` blocks a flip back to busy within 5 s of a
    terminal event. A late `session.status: busy` event is guarded the same way.

### Added — v1.15.8

- **API bridge core rewritten as a harness-agnostic SSE formatter** (`server/sse-format.mjs`):
  a block state machine (one reasoning/text/tool block open at a time, stable `id`/`model`/
  `tool_call_id` per response, no contradictory `content: ""` on reasoning chunks, tool
  arguments streamed once as valid JSON, exactly one `finish_reason` + usage + `[DONE]`),
  40 ms micro-chunk buffering flushed at block change, and error translation (`429` /
  `FreeUsageLimitError` / auth / timeout / 5xx).
- **New endpoints:** `POST /v1/messages` (Anthropic Messages, stream and non-stream, full
  `message_start` → `content_block_start`/`delta`/`stop` → `message_delta` →
  `message_stop`), `GET /health` (panel/engine version, relay state, uptime). Auth accepts
  both `Authorization: Bearer …` and `x-api-key`; CORS + `OPTIONS` answered; 50 MB body
  limit; SSE heartbeat every 15 s.
- **Streaming is fed by the engine event stream** (`/api/event`) with reasoning/text/tool
  blocks in order; client abort closes the upstream stream and interrupts the session.
- **Settings → API / Connect tab:** both Base URLs, API key copy, live **Test connection**,
  and snippets for ZCode, Claude Code, Cursor/Cline, Open WebUI and cURL.
- **Tests:** `tests/sse-format.test.mjs` (11 cases) and `tests/bridge.test.mjs` (5 cases,
  fake engine over real HTTP).

### Changed — v1.15.8

- **Harness file safety:** atomic writes for `writeTextFile`, `writeBinaryFile`, `writeJson`
  and `files.edit`; `files.search` / `files.edit` reject an invalid regex with a clean error.
- **Relay gateway abort:** `forwardViaRelays` accepts an AbortSignal, wired from the
  gateway handler so a dropped client cancels the upstream request.
- **Bind address:** `OPENCODE_CHAT_HOST` (default `127.0.0.1`) lets the panel listen on
  another interface; `hostAllowed` accepts that address.

### Changed

- **The Vercel rewrite deploy dialog is a multi-region grid again.** The single dropdown
  added in v1.15.6 was slow to use, so the dialog is back to the same 19-region checkbox
  list as the normal Vercel relay: tick any number of regions, **Select all (19)**,
  **Regions without a relay**, **Clear**, and a **Has relay** marker on regions that already
  have a rewrite project. One press of Deploy creates the selected regions one after
  another, with the batch progress list and the **Stop after this item** button, so
  choosing all 19 regions deploys all 19.
- **Batch deploys give each region its own project name.** A batch deploy used to send the
  same name for every region, so Vercel put every region into one project and later
  regions collided. A batch deploy now sends the name prefix and the server appends the
  region code plus a short random tail (`opencode-rewrite-cdg1-7459`), so each region is
  its own project and a repeat run does not collide with the last one. A single deploy
  still uses the exact name you typed. This applies to the normal Vercel relay and the
  Vercel rewrite relay.

### Added

- **The Vercel rewrite relay is a real relay now.** It was an isolated experiment
  (`vercel-rewrite-test`) excluded from routing; it is now the `vercel-rewrite` platform:
  in the relay pool, selectable as the primary route, part of failover, deleted on Vercel
  when deleted here, and reporting its exit address in the pool. Entries written by the old
  build are migrated to the new platform id on load.
  - Measured on a real Vercel Hobby account on 2026-12-16: `/inference/v1/models` answers
    `200` with `165,871` bytes, streamed in 15 chunks over about 150 ms; the deployment has
    zero Functions and the response carries `server-timing: gateway;dur=0, total;dur=0`;
    opencode.ai's own `429 FreeUsageLimitError` body came back through the rewrite, so its
    TLS check accepts this path.
  - Only CDN Requests and Fast Data Transfer are metered; Fast Origin Transfer stays at zero,
    which is the 10 GB Hobby cap that paused the normal Vercel relay.
  - The exit address opencode.ai sees is a Vercel egress address near the edge that received
    the request, not the deployment region: `fra1` and `iad1` projects both exited from the
    same Oregon pool (three AWS addresses seen, changing request to request). Called from a
    Railway relay in Virginia the exit was Virginia; from one in San Jose it was San Jose.
    The dialog still allows deploying several regions in one run, with a note that they may
    share one egress pool.
  - `canCarryTarget` allows it only for `opencode.ai`; `canRotateRelay` is false and
    `recycleRelayById` refuses with an explanation; the Rotate button is not shown.
  - The Test button reads the exit address from opencode.ai's own `/cdn-cgi/trace` (no ping
    exists — there is no code running).
  - The experimental modal and its `vercel-rewrite-test` card are gone; the deploy flow is
    the normal deploy dialog with a `Deploy on Vercel (rewrite)` card.
- **The rewrite-test relay is removed on Vercel when deleted.** `removeDeployedRelay` treated
  every `TEST_PLATFORMS` entry as "not a deployed relay", but the external-rewrite experiment
  creates a real Vercel project, so deleting it in the panel left the project running on
  Vercel. The rewrite test now stores its deployment name as `projectName` and is deleted
  through the same `DELETE /v9/projects/{name}` call as the normal Vercel relay, using the
  Vercel token.
- **Netlify is documented as a backup, with its limits measured.** The card badge now reads
  `Backup • one region, buffered` and the deploy dialog states the three limits instead of
  calling it "compatible with everything".
  - **Buffered.** The relay collects the whole upstream body (`Buffer.concat`) and returns it
    in one piece. Measured locally by running the real `relays/netlify-relay.js` behind a
    small harness and proxying a six-second drip: all 20 bytes arrived in the same
    millisecond, so there is no progressive delivery.
  - **Streaming is not reachable on the API path.** Netlify streams only for a function that
    returns a `Response` with a `ReadableStream` body, which needs the modern runtime. The
    file-digest upload (`PUT /deploys/{id}/functions/{name}?runtime=js`) produces a Lambda
    compatibility function (`provider: aws_lambda`) that only understands `exports.handler`:
    every ESM layout tried against a real account answered `502`, including a plain
    `new Response("ok")` with no streaming at all. A whole-site zip that would go through
    post-processing did not register the function, and a `"draft": true` deploy stayed in
    `uploading`. Streaming was therefore not delivered, and the UI says so.
  - **One region.** Functions run in `cmh` (US East, Ohio). `config.region` is documented as
    Pro and Enterprise only, and even then a function runs in exactly one region, so several
    exits cannot be had from this platform.
  - **No ping, no rotation.** The function has no `x-relay-control` handler, so the panel
    cannot read its exit IP and does not offer the rotate button.
  - Verified working: 164,543 bytes forwarded from opencode.ai with HTTP 200, 401 for a wrong
    key, and `127.0.0.1` / `localhost` refused as targets.
  - All eleven test sites were deleted; the account is back to zero sites.
- **Deleting a relay deletes it on the provider.** Delete used to drop the entry from the
  panel only, leaving the Worker, Netlify site, Vercel project or Railway service running
  and still counting against the account. It now calls the platform first.
  - Cloudflare: `DELETE /accounts/{id}/workers/scripts/{name}`. Netlify: the site.
    Vercel: the project the deployment belongs to (the deployment name is now stored as
    `projectName`). Railway: `serviceDelete` through GraphQL.
  - The platform credential is stored per relay (`apiToken`) as well as in `savedTokens`,
    because with "remember" off there used to be no way to authenticate a later delete —
    the Worker became unreachable and could never be removed from the panel. The store lives
    in the user's own config directory, never in the repo.
  - A refusal (expired token, wrong account) removes nothing and keeps the relay with the
    provider's message, so a failed delete is retryable rather than orphaning a billed
    resource. A 404 counts as success, since the resource is already gone.
  - The confirmation dialog and the result notice both say whether the platform copy was
    removed, and name the reason when it was not.
  - Proven on a real account: deploy → delete → the Worker answered 404 from the Cloudflare
    API and the account was back to its original two Workers; with "remember" off the delete
    still worked; with a broken credential the delete was refused and the relay stayed.
- **Cloudflare relays can pick their exit country.** A Worker runs wherever the caller is,
  so before this every Cloudflare relay reported one address. Cloudflare accepts a
  `placement` hint in the deploy metadata that pins the Worker to a cloud region, and that
  is what moves the address a provider sees.
  - 34 locations, in `CLOUDFLARE_REGIONS` on both sides: AWS (18), GCP (9) and Azure (7).
    Each was deployed on a real account and its exit country read back from a destination
    outside Cloudflare's network, so the label matches reality. The UAE, Bahrain and Qatar
    hints are deliberately absent: all three exit from Mumbai.
  - The dialog shows the list as a checkbox grid like Railway and Vercel, and one press of
    Deploy creates one Worker per ticked location. Names are `<stem>-<short region>-<6 hex>`
    so two deployments never collide and stay readable in the dashboard.
  - The server rejects a region it does not recognise before touching the API, and
    Cloudflare itself answers `unsupported Cloud Region` for anything unknown, so the list
    cannot drift silently.
  - The Worker's ping now reports its address through an external echo (ip-api, then
    httpbin) instead of `cloudflare.com/cdn-cgi/trace`. Cloudflare-to-Cloudflare traffic
    never leaves the network, so the old probe reported one shared edge address no matter
    where the Worker was placed.
  - Verified end to end: three locations deployed through the real server code, Cloudflare
    stored `placement.target[0].region` for each, the exit addresses resolved to US, SG and
    NL, and all three forwarded 164 KB from opencode.ai with HTTP 200.
  - **Known limit, documented in the UI:** placement moves the exit only for destinations
    outside Cloudflare. A provider that is itself on Cloudflare (opencode.ai is) sees the
    same address in every region.
- **A container relay host: Railway.** Vercel runs a relay as
  a serverless function and throws the instance away; Railway runs a container that stays
  up, so it gets a different path built on the same relay contract.
  - The relay is a new `app/server/relays/node-service-relay.js`: a small always-on Node
    server that reads `PORT`, streams the answer through, and reports
    `x-relay-runtime` / `x-relay-instance` / `x-relay-egress` like the Bun relay does. It
    sets Bun's cipher list on the outbound `node:https` call, so OpenCode Free accepts it.
  - **Railway** is created through GraphQL (project, service, domain) and the relay is
    uploaded as a gzipped tar to the same REST endpoint the Railway CLI uses, so no git
    repository is needed. Both token types work: a workspace token (`rlwy_wksp_…`) is
    already scoped so no workspace is named, and an account token (`rlwy_acct_…`) needs a
    workspace id, which is read from `me` — the query that answers "Not Authorized" for a
    workspace token, so it is only attempted when no id was supplied.
  - **Railway falls back to an existing project.** The free plan caps projects (two in
    practice) and refuses `projectCreate` with "resource provision limit exceeded", so a
    fresh workspace at the cap could not deploy at all. The order is now: the project the
    caller named, then a tagged one, then any existing project (tagged for next time), and
    only then create one. Verified from a clean, fully capped workspace: a two-region batch
    created both services inside the existing project, and each relay reported its own
    country (`US`, `NL`).
  - **The panel says when it is running stale code.** `__config` now reports `staleCode`
    when `relay-manager.mjs` on disk is newer than the running process, and the Relays page
    shows a banner asking for a restart. A panel started before an edit keeps the old module
    in memory, which made a fixed bug look unfixed twice during this work.
  - **The banner can restart the panel itself.** The old `Update` button only re-read the
    relay state, so the banner never went away. It is now `Refresh`, and the banner carries
    a `Restart panel` button that posts `/app/panel/restart`: the server closes its
    listener, spawns `tools/restart-panel.mjs` detached, and exits. The helper waits for the
    old PID, stops the old engine watchdog (it would otherwise kill the engine the moment
    the old PID disappeared), starts `server.mjs` again on the same port and directory, and
    the page reloads itself once `/__ping` answers. The OpenCode engine is never touched, so
    no session is lost.
  - **Railway relays share one project, with nothing to type.** The free plan limits how
    many projects a workspace may own, so a relay is one service inside a shared project:
    the project is found by a tag this panel writes into its description
    (`opencode-chat-relay-pool`) and only a service is added, which is what makes a pool of
    several regional relays possible at all. No name is asked for, and the project is not
    found by a fixed name either — two different people deploying the same public release
    would collide on one. The service name carries the region (`relay-sin`), so services
    stay distinguishable inside the project.
  - **Railway regions are multi-select, like Vercel.** The five regions are a checkbox grid
    with Select all / Clear and a count, and one press of Deploy walks them in order,
    creating one relay service per region in the shared project, with a per-region progress
    list and a Stop button. Verified: selecting Amsterdam and Singapore in one batch created
    both services in the same project and each reported its own country (`NL`, `SG`).
  - **Railway region is selectable** (US East, US West ×2, Amsterdam, Singapore). The
    service is moved with `serviceInstanceUpdate` and a `multiRegionConfig` object. The
    plain `region` field is accepted and answers `true` but is never applied, and
    `serviceInstance.region` stays `null` even when the move worked — so the only reliable
    check is the deployed egress address. Verified: deploying with `ams` produced an exit in
    Amsterdam (`ipinfo.io` country `NL`) and `sin` produced Singapore. Multi-region (several
    regions in one service) is a Pro-plan feature; the free plan allows one region.
  - **Fixed a silent project-reuse failure.** The project lookup query declared a variable
    it never used, and GraphQL rejects that outright ("Variable `$workspaceId` is never
    used"), so the lookup always failed, every deploy tried to create a new project, and
    Railway answered "You are creating projects too quickly" or "Free plan resource
    provision limit exceeded". The query declares no variables now, and a refused
    `serviceCreate` names the project and says to delete an old relay service first.
  - Rotation on the container host restarts the service through the platform's own API and
    falls back to letting the process exit, which the host treats as a crash worth
    restarting. `Rotate container IP` is offered for it like it is for Vercel.
  - `app/server/relays/` gained `Dockerfile` and `package.json` for the container image.
- **About tab.** Settings now ends with an `About` tab showing the developer links
  (Telegram, YouTube, GitHub, website), the panel and engine versions, and the MIT licence
  line. Icons are inline SVG, so the tab needs no network request and the CSP stays as is.
- **API bridge (OpenAI compatible).** A compact block in Settings → General turns on a
  local OpenAI-compatible endpoint so another harness (Cline, Continue, a script) can use
  the models that are already configured in the panel. It shows the base link
  (`http://127.0.0.1:<port>/v1`), the bearer token, a copy button for each, a `New key`
  button and an on/off switch.
  - `GET /v1/models` returns the engine's models in OpenAI shape.
  - `POST /v1/chat/completions` accepts `messages`, an optional `model` (either
    `provider/model` or the bare model id) and `stream: true` for SSE.
  - The token is generated on first start, stored in `app/data/api-bridge.json`
    (git-ignored and excluded from release archives) and compared in constant time.
  - The bridge is off until switched on; while off every request answers 503. It listens
    on loopback only, still enforces the Host allowlist, and runs each request as one
    engine session that is deleted afterwards, so provider keys never leave the machine.
  - When the engine ends a turn with an error instead of text (a spent free quota, a
    provider that refused the key, an unreachable model) the bridge now reports that error
    with its own status, type and code — `429 rate_limit_error` for a spent quota — instead
    of answering 200 with an empty message.
- **Vercel relay test (external rewrite) — experimental.** A separate entry, labelled as a
  test and never used for live traffic, that deploys a Vercel project whose `vercel.json` is
  nothing but an external rewrite to OpenCode. The normal Vercel relay is a Function, and
  Vercel meters "data sent between the CDN and Vercel Functions" as Fast Origin Transfer on
  both input and output — 10 GB on Hobby, which a chat relay exhausts in days. An external
  rewrite is proxied by the CDN/router with no Function in the path, so the answer does not
  pass through compute.
  - It has no control channel: no ping, no instance id, no egress report, and no way to
    rotate the exit address on a 429 (rotation would only work between several such
    projects). It is therefore excluded from request routing, from the primary-route picker
    and from rotation, and `Test` on it runs a probe instead of a ping.
  - `app/server/relays/VERCEL-REWRITE-TEST.md` records the rationale, how to measure it and
    the exact list of edits needed to remove it in one piece.

### Fixed

- **Railway relay and project names are random, and no longer collide.** The batch sent
  `opencode-relay-iad` and the server appended the region again, so the second deploy of a
  region failed with "A service named … already exists". Now the client sends only the
  stem, the server builds `<stem>-<region>-<6 hex>`, and a new project is named
  `opencode-relay-<8 hex>`. Railway derives the public domain from the service name, so
  every relay URL is random too. Verified: six calls to each helper produce six distinct
  names and no name contains the region twice.
- **A daily limit is no longer reported as a plan cap.** Railway also caps new accounts at
  25 services per day; the error now names both limits and says to delete an old relay or
  wait for the daily reset.

- **Thirteen strings fell back to English in Persian mode**, and one was mojibake. The
  Relays page (title, empty state, routing policy, "Healthy routes"), the update fallback
  (`Loading updateâ?▌` → `Loading update…`) and `Project name (optional)` had no Persian
  translation. All are translated now; a check over every `t("…")` call in the UI reports
  zero missing keys.
- **Nineteen translation keys left over from removed features** were deleted with them.

- **Railway's deploy dialog no longer says "Vercel".** The batch row read "Building and
  testing on Vercel…" and the button "Deploy N relays to Vercel automatically" even when
  deploying to Railway, because both strings were hard-coded. They now take the platform
  name, and the page description lists Railway alongside the other hosts.

### Removed

- **The Leapcell card and the "add an already deployed relay" card are gone.** Leapcell
  stopped accepting new sign-ups, so its guided manual setup could not be used by a new
  user, and a card that only explains why it cannot work is noise. The manual URL form is
  gone too: it asked for a relay URL and access key that only the panel itself could have
  produced, so it duplicated the deploy buttons. Removed with them: `leapcellBundle`,
  `leapcellZip`, `addCustomRelay`, the `/app/relays/leapcell`, `.../bundle.zip` and
  `/app/relays/add` routes, both modals, both cards, the saved `leapcellToken`, their CSS
  and 29 translation keys. The Relays page now offers exactly Vercel, Netlify, Cloudflare,
  Railway and the rewrite test.
- **Comments removed from the source.** Full-line comments were stripped from the relay,
  server and relay-manager files so the code reads as plain code; Persian comments from the
  original author and functional directives (`eslint-disable`, `@ts-*`) were kept, and the
  remaining code is byte-identical apart from comments.

- **Render and Zeabur are no longer relay hosts.** Render refuses service creation through
  its API with HTTP 402 until a payment method is added, even on the free plan, so a
  one-click deploy cannot work for a user without a card. Zeabur stops accepting new
  sign-ups and is shutting down on 2026-12-31. Both deployers, their cards, help text,
  region list, saved-token slots and CSS are gone; Railway is the remaining container host

- **The local Psiphon tunnel route is gone.** `psiphon-manager.mjs`, the bundled client
  binaries and server list in `app/server/psiphon/`, `PsiphonTunnelPanel.tsx`,
  `styles/tunnel.css`, every `/app/relays/psiphon/*` endpoint, the `psiphon:` route ids and
  all tunnel wording in the UI, README and documentation were deleted. The relay pool now
  contains only the direct connection and the cloud relays (Vercel, Netlify, Cloudflare,
  Railway).
- **The AgentRouter provider preset is gone.** It was removed from the relay provider list,
  the default provider URL map, the engine routing sync and the model-limits catalog.
  Any provider configured manually under that name keeps working.

### Changed

- **The app's own folder is no longer a default project.** The launchers used to pass their
  own directory as `--dir`, so a fresh install opened `opencode-chat` itself as the active
  project. No workspace is passed now: the panel starts with no project selected, the
  Projects dialog shows an empty list, and the folder picker opens in the home folder. A
  folder becomes a project only when the user adds it. An explicit `--dir` (or a folder
  dropped on the launcher) still works.
- **The model picker is two steps: provider first, then that provider's models.** The old
  popup listed every model of every provider in one long, flat scroll. It now opens on a
  short provider list with a model count per provider, and clicking a provider shows only
  its models behind a back button. The provider of the current model is listed first and
  marked with a check. Typing searches providers on the first step and also matches model
  names (the matching provider appears with its hit count); inside a provider the same box
  filters that provider's models. `Escape` steps back one level before closing, and the
  arrows flip in RTL.
- **The relay source viewer is gone.** The Relays page no longer has a
  "Relay source code for manual deployment" section with the three relay scripts; the
  deploy buttons are the way to put a relay in place, and the source files stay in the
  repository for anyone who wants them.
- The app no longer ships any third-party executable, so `app/THIRD_PARTY_NOTICES.md` no
  longer carries the GPL-3.0 Psiphon notice.

## v1.15.0 — 2026-12-03

### Added

- **Two platform release archives.** `release:pack` now produces
  `opencode-chat-v1.15.0-windows.zip` and `opencode-chat-v1.15.0-linux.zip` instead of one
  mixed archive. Each contains exactly one launcher, `LICENSE` and `app/`, so a download is
  never larger than the platform it targets.
- **Linux and macOS launcher** (`Start-OpenCode-Chat.sh`). It mirrors the Windows launcher:
  it checks Node.js, offers to install `@opencode/cli` and the app dependencies through a
  `[Y/n]` prompt, rebuilds the frontend when `app/src` is newer than `app/dist`, and starts
  the server detached. Terminal output is English only; when it runs without a terminal it
  uses `zenity`, `kdialog` or `notify-send` for prompts and errors.
- **Per-session harness instruction.** Every new session receives an instruction entry that
  states the panel is a chat harness and the session location is only a workspace, so the
  model no longer proposes to redesign or customize OpenCode Chat when the location happens
  to be the app's own folder. Sessions restored from browser storage are seeded before
  their next prompt.

### Changed

- The Linux archive stores `Start-OpenCode-Chat.sh` with the executable bit set, so it runs
  straight after extraction.
- Engine errors now point at `@opencode/cli` (the v2 engine) instead of the retired
  `opencode-ai` package.
- Chrome discovery in the system and catalog tools, and in every bundled test, includes the
  Linux and macOS paths instead of hard-coding a Windows executable path.
- The git tool error no longer names "Git for Windows" on other platforms.

## v1.14.1 — 2026-11-14

### Fixed

- **New chat:** the sidebar button passed its React click event as the optional project
  directory. In the minified production build this surfaced as
  `e.startsWith is not a function` and no conversation was created. The handler now
  ignores non-string overrides, and the button calls `onNew()` without the event.
- Version bumped to **1.14.1**.

## v1.14.0 — 2026-11-13

### Added

- **One routing policy for all three route types:** the direct connection, cloud relays
  (Vercel, Netlify, Cloudflare) and regional Psiphon exits now share a single route pool.
  A new **Routing policy and rotation** section selects one primary route — automatic,
  direct, any enabled cloud relay, or a specific tunnel region such as `psiphon:US` — and
  keeps the automatic rotation and 429/error failover controls in the same place.
- **Direct connection as a first-class route:** a direct-connection card is always shown
  above the cloud relay list, even when relays are active. It reports availability and the
  last HTTP status, can be selected as the primary route, and joins automatic rotation and
  failover whenever **Allow direct connection** is on.
- **Per-region primary selection for the tunnel:** every ready Psiphon region has a
  **Select as primary** action. The selected region shows a **Selected primary relay** pill
  and is tried before cloud relays and direct for subsequent requests.

### Changed

- **Saving zero tunnel regions is allowed.** Save is enabled whenever the selection is
  dirty, including when every region was unchecked. Saving an empty selection stops active
  clients, clears a tunnel primary that pointed at a removed region, and shows the empty
  state instead of refusing to save.
- Selecting a primary route turns automatic rotation off; enabling automatic rotation
  clears the fixed primary. Selecting direct automatically enables the direct route, and
  disabling direct clears a direct primary.
- A primary route that is temporarily unavailable — for example a tunnel region while it
  reconnects — is preserved while the request fails over. The fallback route becomes the
  primary only when the selected primary is part of the current candidate pool or no
  primary is selected.
- The relay header and pool counts now include the direct connection, and the page
  description names all three route types.
- Release archives now contain only the launcher, `LICENSE` and `app/`. Documentation and
  screenshots stay in the GitHub repository and are not bundled in the download.

### Fixed

- The direct connection is no longer hidden while relay routing is active.
- Requests can fail over in both directions between direct and cloud relays: a 429, 5xx or
  network error on one route moves to the next healthy route, including direct as either
  the source or the destination of the failover.
- A stale tunnel or direct primary is not shown as selected after its route is removed.
- The bundled Git tool finds a user-level Git install through `%LOCALAPPDATA%` instead of
  a hard-coded machine-specific path.
- Version bumped to **1.14.0**.

## v1.13.0 — 2026-11-13

### Added

- **Test a region before connecting it:** every region in the tunnel picker now has a
  compact ⚡ control. It starts a temporary local client for that region with its own data
  directory and SOCKS port, waits for the tunnel, sends a real request through it and
  reports the ping and exit IP. Unreachable regions show the reason inline. The temporary
  client and its data are removed afterward, and the region selection is not changed.
- The probe is serialized so two tests cannot start at once, has a 45-second connection
  timeout, and is cleaned up by Disconnect/Exit as well. A new
  `POST /app/relays/psiphon/probe` endpoint exposes it to the panel.

### Changed

- The region rows keep their existing compact size: the test control fits inside the row
  and the result replaces the ⚡ with a colored check or cross, so cards do not grow.
- The region hint now explains the ⚡ test control.
- Version bumped to **1.13.0**.

## v1.12.0 — 2026-11-13

### Added

- **Local multi-region tunnel route:** the Relays page now runs the official Psiphon
  client once per selected region (up to 18), each with its own data directory and local
  SOCKS port. Every region becomes a route in the relay pool with a real exit IP, latency
  and daily request stats, and can be tested or renewed independently.
- **Two routing modes:** spread requests round-robin across the connected regions, or pin
  all traffic to one region. Region changes and mode changes apply to the running clients
  immediately.
- **Used-up exit handling:** a 429 marks the exit for its provider scope (`OpenCode`,
  `Kilo`, or other), used-up addresses are skipped, and a region can reconnect for a fresh
  address at most 3 times per hour. Renewal runs in the background so a rate-limited
  request fails over to the next region instead of waiting for a minute-long reconnect.
- **Tunnel panel in Relays:** region picker, spread/pinned mode, enable and auto-start
  switches, skip-used-up and auto-renew toggles, server-list update, connect/disconnect,
  per-region status cards, tests, renewal counts and error details, translated to Persian
  and English and responsive on mobile.
- **Server integration:** new `/app/relays/psiphon/*` endpoints, engine URL sync while the
  tunnel is part of the active route pool, clean startup/shutdown of every client process,
  and a graceful fallback when the client is missing or unsupported.
- **Third-party notice:** the bundled unmodified client binaries and signed server list
  ship with their GPL-3.0 license and a source/attribution notice in
  `app/THIRD_PARTY_NOTICES.md`.

### Changed

- The relay header, master switch, connection chip and sidebar badge now include tunnel
  regions in their capacity and health counts.
- The relay stats table adds one row per tunnel region and includes them in the totals.
- The OpenCode service hint no longer says it needs a cloud relay; the local tunnel route
  is also supported.
- `undici` is now an explicit runtime dependency for SOCKS5 agents.
- Version bumped to **1.12.0**.

### Fixed

- A tunnel 429 or connection error no longer blocks the request while the region
  reconnects; the request moves to the next ready region (or returns the last response)
  and renewal finishes in the background.
- Deleting a tunnel route is rejected because tunnel regions are managed by their own
  panel; use Disconnect or remove the region instead.

## v1.11.0 — 2026-11-13

### Added

- **Custom providers settings tab:** a separate, full-width section in Settings for adding
  any OpenAI-, Anthropic- or Responses-compatible endpoint. Each provider has a Base URL,
  an API format (`Anthropic messages`, `Chat completions`, `Responses`), an optional API
  key, an enabled switch and a model list with **Fetch models**, **Add model**, per-model
  context/output limits and delete. Enabled providers are written to the engine config and
  their models appear in the model picker immediately; disabled ones stay in
  `app/data/custom-providers.json` but are removed from the engine. The list endpoint never
  returns saved keys, and a new provider cannot reuse an engine provider ID.
- **Model-limit catalog refresh:** edits to `app/data/model-limits.json` are picked up by
  the running server (mtime check) instead of requiring a restart.

### Changed

- OpenCode Zen free-model limits now match the official catalog at
  `https://opencode.ai/inference/v1/models`: `big-pickle`,
  `mimo-v2.6-flash-free`, `deepseek-v4.1-flash-free` and `glm-5.3-flash-free` are
  **200,000 context / 32,000 output**; the paid `deepseek-v4.1-flash` remains
  **1,000,000 / 384,000**. All other free-model rows were rechecked against the same
  catalog.
- Release archives exclude the local `custom-providers.json` file so provider keys are
  never shipped.
- Version bumped to **1.11.0**.

### Fixed

- Model rows in the custom-provider editor no longer lose focus after the first typed
  character.
- Confirmation and error messages stay visible after saving or deleting a provider.
- The model-limits updater no longer overwrites the free variants with the manufacturer's
  full-model specs, and its OpenCode note no longer contains `undefined`.

## v1.10.0 — 2026-11-13

### Added

- **Multi-project workspace manager:** the single-line workdir field is replaced by a
  **Projects** entry in the sidebar. It opens a modal that lists every project, marks the
  active one, and can open a folder picker with breadcrumbs, drive roots, Home/Desktop/
  Documents/Downloads shortcuts, multi-select checkboxes and a manual path box. Several
  projects can be added at once, switched between, and removed; the list is stored in
  `localStorage` and new chats start in the active folder. Duplicate or re-escaped paths
  (`C:\\Project\\…`) are collapsed to one entry on load and save.
- **Permission modes in the composer:** a **Plan / Ask / Auto / Full** picker next to the
  attach button. Each mode is sent to the engine as a per-session permission ruleset
  (`PATCH /api/session/:id`), so it applies only to that chat. Rules cover native actions
  (`edit`, `shell`, `execute`, `subagent`) and the local tool hub, so MCP file tools cannot
  bypass Plan or Ask. The picker follows the active session's ruleset and updates when the
  permission list changes elsewhere.
- **Attach any file:** a **+** button opens the file dialog for images, PDFs, text,
  Markdown, CSV, JSON, archives and more. Non-image attachments show as chips with name
  and size. `/app/upload` now accepts any file type up to 40 MB.
- **Folder endpoints:** `GET /app/folders` lists a directory with parent, drives and quick
  places; `GET /app/folders/check` validates that a path is an existing directory.

### Changed

- Sidebar workdir editor removed in favour of the Projects modal.
- Version bumped to **1.10.0**.

### Fixed

- Duplicate project rows caused by double-escaped Windows paths are normalized when the
  project list is loaded and saved.

## v1.9.0 — 2026-11-13

### Added

- **Bundled local tool hub (20 MCP tool groups, 264 actions):** files and folders,
  PDF/DOCX/XLSX/PPTX documents, web search/fetch/crawl, Chrome automation, image
  editing/OCR, CSV/JSON/statistics/charts, SQLite, video/audio/TTS, persistent memory,
  Windows computer control, shell/Python/Node, code analysis/tests, Git/GitHub, SSH/DNS/
  Docker/Kubernetes, maps/weather, SEO, email/Slack/Discord/Telegram/webhooks/SMS,
  persistent tasks and workflows, translation, and a catalog of everything installed.
- **Automatic registration:** at startup the hub is merged into the OpenCode config as
  `opencode-chat-tools` with `codemode: false` and an allow rule, preserving existing
  servers, permissions and JSONC comments. The server is reconnected after registration
  so the model sees the direct tool catalog even if the engine was already running.
- **Settings → Tools:** connection status, config path, tool/action browser with search,
  runtime requirements, **Refresh status** and **Reconnect** actions, backed by
  `GET /app/tools`, `POST /app/tools/register` and `POST /app/tools/status`.
- **Friendly MCP tool cards:** tool names such as `opencode-chat-tools_files` render as
  **Files** with the action and target in the summary.
- **Catalog build helper:** `node scripts/build-tool-catalog.mjs` regenerates
  `data/tool-catalog.json` from the tool definitions.

### Changed

- `puppeteer-core` and `zod` are runtime dependencies now, so packaged installs keep
  browser and MCP support without dev dependencies.
- Version bumped to **1.9.0**.
- Documentation now covers the local tool hub, optional provider environment variables,
  and the Settings → Tools reconnect path.

### Fixed

- **Long question forms:** the question card is capped to the viewport and its body
  scrolls internally, so the question header and Submit/Skip buttons stay visible.
  Options use a responsive grid instead of one tall column; six typical questions fit
  at 100% zoom on a 1366×768 screen and the composer stays on screen. Works in English
  LTR, Persian RTL and narrow windows.
- **RTL mobile drawer:** a closed sidebar no longer leaves a visible strip on the left
  side of the screen.

### Notes

- Core capabilities run locally with no API key. External connectors (email, chat,
  GitHub, paid image/video/STT providers, SSH, Docker, Kubernetes) return a clear
  configuration error when their dependency is absent. Git, Docker and Kubernetes are not
  bundled with the app.

## v1.8.0 — 2026-11-13

### Added

- **Point zoom and pan in the image editor:** the editor now zooms from 100% to 800%
  toward the exact image pixel under the pointer. Use the mouse wheel or trackpad,
  pinch on touch screens, the **− / + / Fit** controls, or the `+`, `-` and `0`
  shortcuts. The hand tool, Space-drag, middle-drag and Alt-drag pan the enlarged
  image. Drawing, text placement and saving keep their exact coordinates at every
  zoom level, the page never scrolls while zooming, and panning is clamped so the
  image cannot be lost off-screen. The view re-clamps on window resize or rotation.

### Changed

- **Cleaner project layout:** `Start OpenCode Chat.cmd` is now the only file at the
  top level, next to the folders. Application code lives in `app/` (with
  `src/components/`, `src/lib/`, `src/styles/`, `server/`, `server/relays/`, `data/`,
  `tests/` and `tools/`), documentation in `docs/`, generated archives in `release/`
  and workflows in `.github/`.
- The launcher, local server, build check, model-limits updater, release packager,
  npm scripts and GitHub workflows were updated for the nested layout.
- Source releases now preserve the same top-level layout, so the extracted archive
  opens with the launcher and folders exactly as the project does.

## v1.7.0 — 2026-11-13

### Added

- **Built-in image editor:** clicking an image in a message (or an image attached to the
  composer) opens a full annotation panel with pen, text, rectangle, ellipse and arrow
  tools, a color palette, stroke width, undo/redo, clear, download, and **Save to chat**.
  Edited message images are added to the composer as a ready-to-send attachment; edits to
  an existing attachment replace it in place.
- **Visible Exit control:** the Exit button in the sidebar now has a red power-button
  treatment with a proper icon and label, so it is easy to find at the top of the panel.

## v1.6.0 — 2026-11-13

### Added

- **Exit button in the panel:** the new power button at the top of the sidebar stops the
  server and the OpenCode engine together and shows a “stopped” screen, so the whole app
  can be closed from the browser.
- **Silent Windows launcher:** `Start OpenCode Chat.cmd` now starts the server detached and
  hidden, waits until it is ready, then closes its own console window. The app keeps
  running in the background until **Exit** is pressed.

## v1.5.0 — 2026-11-13

### Added

- **Queued-message tray above the composer:** sending a follow-up while the model is
  reasoning or running tools now shows a compact card with the pending text. By default
  the message waits for the current run and is delivered automatically; **Send now**
  steers it into the running turn immediately, and **Cancel** removes it from the queue.
  The tray supports multiple pending messages and file attachments.

### Changed

- **Relay routing is opt-in:** the relay system starts disabled. It activates only after
  the user turns on **Enable relay system** *and* at least one relay exists. Existing
  installations are migrated once to the disabled state; direct connections remain the
  fallback.

### Fixed

- **No orphaned engine after closing the launcher window:** the server now owns the
  OpenCode engine lifecycle. A detached watchdog stops the registered engine and its
  process tree if the console process disappears, and graceful exits (Ctrl+C, SIGTERM)
  stop the service before shutting down. Duplicate server instances never touch the
  primary instance's engine.

## v1.4.0 — 2026-11-13

### Added

- **Bilingual interface (English / Persian):** English is now the default language. A
  language toggle in the sidebar footer and a selector in **Settings → General** switch
  between English (LTR) and Persian (RTL) instantly.
- **Persian translations for the whole UI:** App shell, sidebar, composer, model and agent
  pickers, tool and question cards, Markdown, limits, providers, relays, settings and
  update panels.
- **Language-aware server messages:** Relay, upload, config and update errors follow the
  client's `accept-language` header, with English as the fallback.
- **RTL styling:** Persian font stacks, logical text alignment, RTL-aware code blocks and
  relay tables.
- `LICENSE`, `.editorconfig`, a bilingual README and GitHub-ready ignore rules.
- **Small source releases:** `npm run release:pack` builds a clean ~200 KB ZIP without
  `node_modules`, `dist`, caches or screenshots; a GitHub workflow attaches it on tags.
- **Self-updating launcher dependencies:** the Windows launcher runs `npm install` when
  `node_modules` is missing or `package-lock.json` is newer, then builds only when needed.

### Changed

- Document language and direction are applied before first paint from the saved `oc-lang`
  preference.
- The project is prepared for publishing on GitHub (clean source tree, no generated files
  tracked).

## v1.3.0 — 2026-11-13

### تازه

- **ظرفیت واقعی مدل‌ها:** فایل `model-limits.json` به‌عنوان مرجع محلی اضافه شد؛ برای
  ۱۳۷ مدل از ۱۷ پرووایدر، پنجرهٔ زمینه و حداکثر توکن خروجی بر اساس مستندات رسمی
  پرووایدر/سازندهٔ مدل ثبت شده است. سه مقدار تأییدشده که موتور اشتباه گزارش می‌کرد
  اصلاح شدند: `glm-5.3-flash-free` → ۱٬۰۴۸٬۵۷۶ / ۱۳۱٬۰۷۲،
  `deepseek-v4.1-flash-free` → ۱٬۰۰۰٬۰۰۰ / ۳۸۴٬۰۰۰ و
  `mimo-v2.6-flash-free` → ۱٬۰۴۸٬۵۷۶ / ۱۳۱٬۰۷۲ (به‌جای ۲۰۰٬۰۰۰ / ۳۲٬۰۰۰).
- **همگام‌سازی خودکار هنگام استارت:** سرور در هر راه‌اندازی مقادیر موتور را با کاتالوگ
  مقایسه می‌کند و فقط مدل‌های متفاوت را در بخش
  `providers.<provider>.models.<model>.limit` فایل `opencode.json` می‌نویسد، سپس موتور
  را بدون ری‌استارت reload می‌کند. اگر آپدیت موتور مقدار پیش‌فرض را برگرداند، استارت
  بعدی دوباره اصلاح می‌کند.
- **تب «ظرفیت مدل‌ها» در تنظیمات:** جدول مدل‌های تحت پایش، وضعیت هماهنگی با کاتالوگ،
  منبع/یادداشت هر مقدار و دکمهٔ «اعمال روی موتور» برای اصلاح دستی.
- **اعمال محلی کاتالوگ در رابط کاربری:** چیپ مصرف زمینه حتی پیش از نوشته‌شدن فایل
  پیکربندی، اعداد درست کاتالوگ را نشان می‌دهد.

### بهبود

- ابزار `tools/update-model-limits.mjs` برای بازتولید کاتالوگ از فهرست مدل‌های OpenCode
  و models.dev، با حفظ مقادیر تأییدشدهٔ دستی.
- نوشتن تنظیمات با `jsonc-parser` انجام می‌شود تا کامنت‌ها و قالب فایل حفظ شوند؛
  همگام‌سازی با قفل داخلی از نوشتن هم‌زمان جلوگیری می‌کند.

## v1.2.1 — 2026-11-13

### رفع باگ

- **خطای کاذب «پورت اشغال است»:** بررسی «قبلاً در حال اجراست» روی `/__config` با مهلت
  ۸۰۰ میلی‌ثانیه انجام می‌شد، ولی همان مسیر منتظر پاسخ موتور می‌ماند (تا ۳ ثانیه). وقتی
  موتور کند بود، بررسی شکست می‌خورد و برنامه می‌گفت پورت را برنامهٔ دیگری گرفته — در
  حالی که خودش صاحب پورت بود. حالا نسخهٔ موتور در پس‌زمینه تازه می‌شود، `/__config`
  هرگز منتظر موتور نمی‌ماند و یک مسیر سبک `/__ping` اضافه شده که بررسی از آن انجام
  می‌شود.
- **مهاجرت خودکار پورت:** اگر پورت ۵۱۷۸ را برنامهٔ دیگری گرفته باشد، پنل خودش یک پورت
  آزاد بعدی را انتخاب می‌کند و آدرس واقعی را در کنسول چاپ می‌کند، به‌جای آنکه از کاربر
  بخواهد `PORT` را دستی تنظیم کند. مسیر رله‌ها هم بعد از تغییر پورت دوباره همگام
  می‌شود.
- **خروج تمیز:** در حالت «قبلاً در حال اجراست» پروسه با کد ۰ خارج می‌شود و پنجرهٔ کنسول
  بی‌مورد باز نمی‌ماند.
- **بنر تکراری:** با مهاجرت پورت، بنر راه‌اندازی دو بار چاپ می‌شد؛ حالا شنوندهٔ
  `listening` فقط یک‌بار ثبت می‌شود.
- **JSON نامعتبر در تنظیمات رله:** بدنهٔ خراب به‌جای خطای ۵۰۰، پاسخ ۴۰۰ با پیام
  درست می‌گیرد.

### تغییرات

- **بیلد خودکار در لانچر:** اگر فایل‌های `src/` جدیدتر از بیلد باشند، لانچر خودش دوباره
  بیلد می‌کند. بررسی با یک اسکریپت کوچک Node انجام می‌شود تا اجرای برنامه به
  PowerShell وابسته نباشد.
- **بازطراحی ظاهری:** عمق محیطی با هالهٔ شعاعی، سطوح شیشه‌ای (blur + هایلایت لبهٔ
  بالا)، کارت‌های بنتو برای پیشنهادهای شروع با آیکون دسته، نوار فرمان شناور با هالهٔ
  فوکوس، نشان‌های `<kbd>` برای میان‌برها، و LED سبز پالسینگ برای نشانگر اتصال رله.

## v1.2.0 — 2026-11-13

### رفع باگ

- **کانفیگ JSONC:** خواندن و نوشتن `opencode.json` حالا کامنت‌ها و ویرگول‌های انتهایی را حفظ می‌کند و بازگردانی baseURL پس از غیرفعال‌کردن رله‌ها درست انجام می‌شود.
- **احترام به `allowDirect`:** وقتی رله‌ها فعال‌اند ولی هیچ رلهٔ مناسبی برای مقصد وجود ندارد، با `allowDirect=false` درخواست مسدود می‌شود و بی‌صدا مستقیم نمی‌رود.
- **پولینگ OAuth و دستور:** خطای موقت شبکه دیگر پولینگ را متوقف نمی‌کند؛ تلاش مجدد خودکار انجام می‌شود و خطا پس از بازیابی پاک می‌شود.
- **اعتبارسنجی رلهٔ دستی:** فقط `https://` مجاز است؛ `http://` صرفاً برای `localhost` و آدرس‌های loopback. آدرس‌هایی مانند `file://` رد می‌شوند.
- **گیت‌وی رله:** query string و hash آدرس بالادستی در URL محلی گیت‌وی حفظ می‌شوند.
- **فایل‌های استاتیک:** asset گم‌شده با پسوند به‌جای `index.html` پاسخ ۴۰۴ می‌گیرد؛ مسیرهای SPA همچنان به index برمی‌گردند.
- **به‌روزرسانی موتور:** بستن صفحه در میانهٔ `opencode upgrade` پروسه را نمی‌کشد و نصب نیمه‌کاره باقی نمی‌ماند.
- **پنهان‌سازی کنسول موتور:** به‌جای اجرای مکرر PowerShell، یک حلقهٔ بلندمدت اجرا می‌شود.
- **دکمهٔ کپی:** نتیجهٔ واقعی کلیپ‌بورد await می‌شود، مسیر جایگزین دارد و در صورت شکست «کپی نشد» نمایش می‌دهد.
- **رویدادهای reducer:** پشتیبانی از `session.message.content.updated`، `session.step.*`، `session.tool.input.*`، `session.tool.progress` و `session.retry.scheduled`.

### تغییرات

- **نام‌گذاری پروژه:** همهٔ ارجاع‌های نام قدیمی در اسکریپت‌های رله، کامنت‌ها و رابط کاربری با `opencode-chat` جایگزین شد. متغیرهای محیطی جدید `OPENCODE_CHAT_RELAY_TOKEN` و `OPENCODE_CHAT_ALLOWED_HOSTS` هستند؛ رله‌های از قبل مستقرشده با نام قدیمی همچنان کار می‌کنند و استقرارهای جدید از نام جدید استفاده می‌کنند.

### سازگاری

- OpenCode core v2.2.5 آزمایش شده است.
- Node.js 20+.

## v1.1.0 — 2026-11-12

### تازه

- **مدیریت کامل پرووایدرها و Integrationها:** خواندن پرووایدرهای فعال و همهٔ Integrationهای موتور، اتصال با کلید API، OAuth، متغیر محیطی، ورود خارجی و دستور، نمایش فرم‌های شرطی و مدیریت credentialها (فعال‌سازی/حذف).
- **همگام‌سازی زندهٔ مدل‌ها:** لیست کامل مدل‌های OpenCode و به‌روزرسانی خودکار با رویدادهای `model.updated`، `models-dev.refreshed`، `provider.updated`، `credential.*` و `integration.updated`؛ مدل‌های Fast دیگر با مدل پایه ادغام نمی‌شوند.
- **ویرایش آخرین پیام:** دکمهٔ ویرایش فقط روی آخرین پیام کاربر، ویرایش در همان حباب، حفظ پیوست‌ها/ایجنت/مهارت‌ها و ارسال مجدد با مکانیزم revert خود هسته. در صورت خطا، متن ویرایش‌شده حفظ می‌شود و امکان بازگرداندن پیام اصلی وجود دارد.
- **بررسی به‌روزرسانی موتور:** بررسی نسخه از npm registry، نمایش «آپدیت در دسترس است» همراه با نسخهٔ فعلی و جدید، بررسی اجباری و مسیر نصب/راه‌اندازی مجدد سرویس.
- **چرخ‌دندهٔ تنظیمات:** دکمهٔ تنظیمات در کارت پایین سایدبار برای باز کردن مستقیم پنل تنظیمات.
- **نمایش شفاف تشخیص خودکار پرووایدر:** پرووایدرهای `activation: auto` با برچسب «در دسترس (تشخیص خودکار)» و اتصال‌های محیطی با برچسب «از محیط موتور» نمایش داده می‌شوند؛ همراه با هشدار که وجود کلید به معنای معتبر بودن آن نیست.

### بهبود

- نمایش بنر **تلاش مجدد خودکار** با شمارهٔ تلاش، پیام خطا و لینک اقدام پیشنهادی موتور.
- اعتبارسنجی فیلدهای الزامی و مقدارهای پیش‌فرض در فرم‌های تعاملی؛ جلوگیری از ارسال پاسخ ناقص.
- جلوگیری از باقی‌ماندن یا نشستن فرم‌های کهنه روی نشست جدید هنگام تغییر سریع جلسه.
- بازگرداندن کارت permission/form در صورت شکست درخواست پاسخ، تا کاربر دوباره بتواند تصمیم بگیرد.
- توقف کامل ارسال در صورت شکست آپلود تصویر؛ متن و پیوست‌ها در Composer باقی می‌مانند.
- نمایش خطای ذخیرهٔ shell در تنظیمات به‌جای نادیده‌گرفتن خطا.
- پیام موفقیت سبز برای export و undo، و اصلاح دانلود فایل Markdown (لغو دیرهنگام blob URL).
- اصلاح رندر code blockهای تک‌خطی و fenceهای بدون زبان؛ کد inline دیگر به‌اشتباه block نمی‌شود.
- نمایش پیام خطای شفاف‌تر برای وضعیت retry و مدیریت بهتر رویدادهای SSE پس از قطع/وصل.

### امنیت

- سخت‌سازی سرور محلی: اتصال فقط به loopback، allowlist برای Host، بررسی Origin و `Sec-Fetch-Site`، الزام JSON برای درخواست‌های تغییردهنده و هدر اختصاصی برای عملیات حساس update/restart.
- افزودن CSP، `X-Content-Type-Options: nosniff`، `X-Frame-Options: DENY`، `Referrer-Policy` و `Cross-Origin-Resource-Policy`.
- محدودیت اندازه برای بدنهٔ درخواست‌های API، تنظیمات و آپلود (413) و جلوگیری از مصرف بی‌رویهٔ حافظه.
- حفظ ساختار JSONC هنگام نوشتن تنظیمات OpenCode و حذف امن کلیدهای حذف‌شده.
- هیچ توکن یا کلید API به مرورگر ارسال نمی‌شود؛ دسترسی به موتور از طریق پروکسی احراز هویت‌شدهٔ سرور محلی انجام می‌شود.

### نصب و ارتقا

- بستهٔ ریلیز این نسخه **فقط سورس تمیز** است: بدون `node_modules`، `dist`، لاگ، کش یا اطلاعات محلی.
- برای ارتقا از نسخهٔ قبلی:

```bash
npm install
npm run build
npm run start
```

- یا فایل سورس را از حالت فشرده خارج کن و `Start OpenCode Chat.cmd` را اجرا کن؛ اولین اجرا وابستگی‌ها را نصب و برنامه را بیلد می‌کند.

### سازگاری

- OpenCode core v2.2.5 آزمایش شده است.
- Node.js 20+.
- Windows، Linux و macOS (لانچر دابل‌کلیکی برای Windows است).
