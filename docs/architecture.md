# Architecture

## Decision

Build a portable standalone service around the official Codex app-server protocol. The browser never scrapes terminal output and never connects directly to app-server.

```text
Browser
  -> reverse proxy with TLS and request limits
    -> Node.js API (codex-web-ui-api): login, projects, threads, turns, approvals, SSE
      -> SQLite: UI metadata, sessions, audit and bounded event journal
      -> root-created mode-0600 Unix socket
        -> selected runner identity -> codex app-server --listen stdio://
          -> configured CODEX_HOME
          -> allowlisted project roots
```

## Runtime ownership

- The API owns one bounded Unix-socket client. systemd starts the app-server under the configured,
  already authenticated runner identity and restarts each accepted connection independently.
- The API cannot read `CODEX_HOME` or the runner environment. In restricted mode the runner also cannot read
  the Web login/session environment or SQLite. In explicit host-admin mode the runner is root and can bypass
  host filesystem ownership by design, so Web/API isolation prevents accidental API privilege but is not a
  security boundary against a hostile root Codex turn.
- JSON-RPC requests are correlated by generated numeric IDs. Server-initiated approval and input requests are recorded as pending UI actions.
- A cold `thread/resume` repeats the selected sandbox, approval, model/reasoning and agent-limit settings before
  the first resumed turn. Runner mode never widens an explicit `read-only` or `workspace-write` selection;
  only `full-access` maps to Codex `danger-full-access`, including under the host-admin identity.
- The backend projects safe, normalized events to per-thread SSE streams. Reconnect uses the last event ID and the durable event journal.
- Chat schedules and their run history are stored in the Web SQLite database. A single server tick reserves
  each due occurrence and its queued turn in one transaction; the existing queue performs the Codex start,
  resource/limit checks and unknown-outcome reconciliation. The next due time is calculated only after the
  turn and its subagents are terminal, so missed intervals do not multiply. Pause/stop affect future starts,
  not an already running turn. Scheduled user input carries a `source: schedule` marker in the safe event
  journal, preserving one shared transcript across devices.
- The `chat_schedule` MCP tool is installed only for the server-managed Codex runner. It connects to a
  group-restricted Unix socket in the Web data directory and receives a thread ID from Codex's tool-call
  metadata. The API bounds the action to that chat, checks the current user command for mutations, and is the
  sole writer of schedules; the runner cannot write Web SQLite. Browser controls use normal session, Origin
  and CSRF checks. The socket is local to the host and is never an HTTP endpoint.
- Subagent lifecycle notifications are projected into a server-owned table keyed by the root chat and are
  published as safe SSE state snapshots. The projection includes public identity, hierarchy, model, effort,
  exact lifecycle state and timestamps, but never the delegated prompt or chain-of-thought. Every authenticated
  device therefore sees the same running and completed subagents after reconnect.
- Projects, thread metadata, authenticated sessions and the safe event journal are server-owned. After session
  authentication, each browser may keep a versioned, bounded IndexedDB mirror of normalized `SafeEvent`
  transcript pages for fast first paint and upward history navigation. That mirror is never authoritative:
  the selected transcript is reconciled with the server snapshot and then follows it through SSE. Cache reads
  fail closed on schema/version mismatch, attachment bytes and secrets are never stored, least-recently-used
  threads are evicted, and logout or an unauthenticated startup clears the origin-local mirror. Its backward
  page cursor tracks the contiguous page boundary rather than separately restored sparse turn events, so a
  targeted rail recovery cannot make later upward paging skip an unloaded range. Sparse restored turns use
  only otherwise-free cache capacity, and logout disables writes before clearing storage so an older timer or
  in-flight write cannot repopulate private history afterward. Active-turn
  steering is also written as a canonical user event so it remains visible after reconnect and on every device.
- After authentication, the browser first paints a bounded, account-scoped local navigation copy when present.
  `GET /api/navigation` then returns all saved active project/chat titles directly from SQLite without a native
  `thread/list` round trip. The authenticated server response replaces the local copy; native discovery continues
  independently and the periodic navigation refresh reconciles newly imported chats. Sign-out and rejected
  session startup clear the local navigation copy. A selected chat first reads a small persisted snapshot
  (recent safe events and conversation boundaries, pending interactions and queue state), visibly labels its
  runtime status as awaiting verification, then applies the authoritative detail refresh. Historical subagents
  remain on their separate request path; the full chat detail includes only active subagents needed for work
  state reconciliation. Older transcript pages retain the existing exclusive backward cursor.
- The thread projection stores the current active turn ID instead of asking the browser to infer it from a
  bounded event journal. A process restart clears that runtime-only projection before Codex is queried, so an
  old `inProgress` history row cannot create a phantom running task. Interrupt acceptance is journaled and
  broadcast as `interruptRequested`; the turn remains active until Codex emits its terminal notification.
- The single administrator's last model, reasoning effort, permission preset and approval policy are stored as
  one atomic server-side preference tuple. They follow the account between devices and are not reset when the
  operator switches projects. The selected model is sent on every new root `turn/start`, including a queued
  request when it is eventually dispatched. Active-turn guidance uses `turn/steer`, whose protocol has no
  model override, so changing the selector cannot replace an already running root turn or its existing
  descendants; the UI identifies the selection as applying to the next new task and its new subagents.
- Codex rollout files remain the source of truth for Codex conversation history. SQLite stores the local project registry, thread-to-project mapping, UI metadata, sessions, audit records and a bounded reconnect journal. The journal keeps the newest configured event window plus separately bounded windows of user prompts, completed visible agent messages, successful and unsuccessful turn terminals, and completed file changes. Command/subagent noise therefore cannot evict the most recent conversation boundaries. A bounded per-thread turn-navigation index is rebuilt from authoritative Codex history once per app-server generation and updated with every accepted local prompt; it restores navigation after reload without making the activity journal unbounded.
- First history hydration and post-restart prompt-navigation refresh obtain metadata without turns, then read complete native turns in bounded `thread/turns/list` pages, newest first. The server validates each page, rejects repeated cursors, duplicate turns and summary-only items, reverses the complete result into chronological order, and only then updates the safe journal and hydration marker. A failed or interrupted import leaves the marker unset and the existing safe journal readable. Metadata refreshes with an unknown active root turn use only a native metadata head. Exact quota and child reconciliation still have full `thread/read` paths; this is a remaining long-chat bottleneck, not a claimed full conversion to native pagination.
- Ambiguous queued-start reconciliation now searches exact native `userMessage.clientId` evidence through bounded `thread/turns/list` pages, instead of one full-history `thread/read`. The project cwd is checked against a metadata-only read before the scan. A manual "not found" or local-dismiss result additionally requires a complete scan and a second metadata read with the same native `updatedAt`; a changed or incomplete scan remains `readFailed` and never triggers a native retry. Background reconciliation acts only on a positive exact match and otherwise leaves the unknown row fenced.
- A project is a display name plus a canonical existing directory under an allowlisted root. Codex has no separate project entity; thread `cwd` binds execution to a project.
- Models and reasoning efforts come from `model/list`; the UI never hard-codes account availability.
- Persisted project and chat navigation remains readable when `thread/list` cannot reach Codex. Likewise, a
  selected unhydrated chat returns the latest bounded persisted safe-event page immediately and starts the
  existing single-flight native hydration in the background. The detail snapshot publishes its high-water and
  oldest cursors plus a truncation marker. It also carries a separately bounded conversation spine of recent
  prompts, completed visible agent replies, final answers and terminal states, including those older than the
  noisy activity tail. That spine does not change the contiguous backward-pagination cursor. SSE begins
  strictly after the snapshot while the UI can request
  older retained pages with an exclusive backward cursor. IndexedDB may paint already validated pages first,
  but the current server snapshot and later SSE events always reconcile that non-authoritative mirror. SSE
  attaches and replays without waiting for native hydration. Classified app-server request failures (`notSent`,
  rejected or ambiguous) and integrity failures such as a cwd mismatch leave the saved window visible with an
  explicit degraded state; failures are cached for 30 seconds to prevent hot retry, and the hydration marker
  stays unset so a later read can recover authoritative history. The browser loads history independently from
  attachments and optional runtime projections, so either auxiliary failure cannot hide the transcript. The
  detail projection carries a separately bounded list of authoritative unfinished approval, permission and
  user-input events; the browser pins those actionable cards outside its 120-event transcript cap until a
  matching terminal event resolves them.
- `GET /api/threads/:id/continuation-draft` is a read-only, authenticated projection over the bounded safe
  journal, visible queue previews and aggregate source-work state. It never reads raw native history, hidden
  reasoning, command output, audit data or attachment storage paths. The browser previews this bounded handoff,
  creates a normal empty thread in the same project only after confirmation and places the text in its composer
  without sending it. The source chat and its active, descendant, queued or ambiguous work are not interrupted,
  moved, retried or archived; warnings make those independent states explicit.
- `instructionSources` from thread start/resume and `skills/list` are visible in the Skills tab of the
  account/settings dialog so the operator can verify that `AGENTS.md` and required skills loaded. The browser
  may insert an enabled `$skill-name` reference into the composer, but never auto-sends that prompt.
- The backend reads account identity, rate limits and aggregate usage through bounded app-server methods. The
  public projection exposes only the authenticated account type, email and plan label; it omits account IDs,
  credits, authentication material and unknown upstream fields. Account usage preserves the bounded daily
  buckets needed to label today and trailing 7/30-day totals separately from the upstream lifetime summary.
  When Status names a registered selected thread, the backend performs a second `account/usage/read` with that
  exact `threadId` and exposes only an explicitly estimated aggregate of input, cached input, net-new input,
  output and total tokens. It does not expose billing-route groups or invent a historical reasoning-token split
  that the thread estimate does not provide. Account-wide and selected-thread failures degrade independently to
  `null` plus a static warning.
- For a selected registered thread, the server also maintains a bounded, content-free performance projection.
  `turn/started`, the first and last public agent-message delta timestamps, the matching
  `thread/tokenUsage/updated` last-turn counts and the terminal event produce time-to-first-output,
  output-stream duration, total turn duration and reported-output-token throughput. The first-output timestamp
  is the first public text fragment observed by the server, and throughput is an operational estimate over the
  first-to-last-fragment interval rather than an exact decoder benchmark. Streamed text is never stored for this
  measurement. A successful terminal event with an authoritative duration still creates a partial sample when
  the process missed `turn/started`; unavailable first-fragment or stream-duration fields remain `null`, while a
  later matching token-usage notification may complete the effective-throughput value. Interrupted, failed or
  zero-duration evidence remains unavailable. Status labels estimated output-stream throughput separately from
  effective whole-task throughput because tools and waiting can dominate an agentic turn, shows a loading state
  for the selected-thread read and refreshes an open projection after a terminal turn event.
- The Settings dialog offers a separate, account-bound and default-off automatic reset policy for earned Codex
  rate-limit resets. A native terminal limit error is only a wake-up signal: the backend closes account-wide
  task admission, performs a fresh detailed `account/rateLimits/read`, verifies the same ChatGPT account,
  `ordinaryUsageAllowed === false`, the resettable `rate_limit_reached` state and an available Codex reset,
  then persists one idempotency key before requesting `account/rateLimitResetCredit/consume`. It never spends a
  reset for API-key/Bedrock auth, workspace spend or credit limits, percentages, reset timestamps or sparse
  notifications. `reset` and `alreadyRedeemed` still require a same-account post-read with ordinary usage
  explicitly allowed before dispatch resumes; unavailable, malformed or ambiguous state remains fail closed.
  The browser receives only availability, count and bounded lifecycle status, never account or credit IDs.
- Paid-credit fallback is denied by a separate, server-enforced admission rule. Immediately before every new
  root `turn/start` and active-turn steer, the server reads the authenticated account and a fresh detailed
  rate-limit snapshot. A ChatGPT account whose applicable included Codex window is at 100% with
  `credits.hasCredits` is not
  allowed to issue the native request; an unavailable or malformed read also fails closed. Existing durable
  queued roots remain queued and cancellable, poll with a bounded backoff, and wake immediately on
  `account/rateLimits/updated`. The rule does not consume an earned reset from percentage evidence and cannot
  guarantee that an already running native turn, including one extended below the boundary by steer, will stop
  before crossing into credit-backed usage.
- The authenticated owner can replace the runner's Codex account through the official app-server device-code
  flow. The API exposes the short-lived verification URL and one-time code only in process memory, never reads
  `CODEX_HOME`, and never receives an access or refresh token. Starting the flow atomically closes task
  admission and is allowed only with no root turn, pending start or active subagent; cancellation, failure or
  confirmed timeout cancellation restores admission while preserving the previous account. An indeterminate
  cancellation stays fail-closed until Codex reports a terminal login result or the API process is restarted.
  Completion refreshes the bounded account projection without deleting Web sessions, SQLite chat history or
  Codex rollout files.
- The browser handles `/status` and `/skills` locally instead of sending them as model turns. `/status` opens
  the focused limits/usage/performance surface; `/skills` opens the settings dialog at Skills. Other text,
  including unknown slash-prefixed text and inserted `$skill-name` references, remains an ordinary Codex prompt.
- Completed agent messages are rendered as sanitized GitHub-flavored Markdown. Raw HTML is disabled, links
  receive safe navigation attributes and wide tables scroll inside their own mobile-safe container; model
  output is never executed as JavaScript.
- The public event projection preserves only the bounded `commentary`/`final_answer` phase of completed agent
  messages. An explicit `final_answer` is shown immediately, but it is labelled as an answer received while
  work continues until the same turn has a successful terminal event. Only then does the transcript promote it
  to the labelled final-answer boundary and collapse that turn's progress. Failed and interrupted turns keep
  distinct terminal labels and are never presented as successfully completed. For journal entries created
  before this phase was persisted, the last phase-less agent message of a successfully completed turn is
  treated as the compatibility final; explicit commentary is never promoted.
- Once a successfully completed turn has a final answer, its transcript projection keeps that turn's operator
  prompt and final answer; every other completed turn keeps its own pair too. Only commentary and execution
  activity are hidden. Active, failed, interrupted or final-less turns retain their progress and diagnostic
  events. After an app-server generation change, the server count-reconciles missed terminal answers, terminal
  turn state and file changes from the redacted native history into the durable journal without duplicating
  events already observed. Final answers, successful terminal turn markers and completed file changes each
  have their own bounded retention allowance; completed commentary and failed/interrupted terminals are also
  retained independently of technical activity. Native reconciliation may restore a previously pruned recent
  completed agent message once, but it never repeats a native action. A retained answer can still be summarized and expose its
  generated-file fallback. A compact server-persisted prompt rail navigates between calls without changing
  server state. When an older prompt predates the initial activity window and browser cache, selecting its rail
  entry first uses any currently loaded anchor and then performs one authenticated, navigation-entry-scoped
  reconciliation of retained transcript boundaries. The response pins that exact prompt even for repeated
  steering text, merges the recovered prompt/final/terminal boundary without duplicating events and re-targets
  the real prompt anchor. The read is capped, excludes commentary and deltas, and fails closed for unknown or
  cross-thread navigation entries. On narrow screens the same rail becomes horizontally scrollable.
- Relative Markdown links emitted by Codex are presented as generated project-file downloads. If a completed
  final answer omits a link, the transcript also presents completed file-change paths as authenticated project
  downloads. Both paths first check current availability through `HEAD` and use the same download component.
  A missing, moved, deleted or never-created path is rendered as unavailable in the transcript. Files up to
  16 MiB use a controlled `GET`, whose own response size is checked before buffering, so deletion or growth
  between the availability check and download produces bounded in-chat guidance instead of a browser
  download-manager failure or an unexpectedly large Blob. Confirmed larger or unknown-size files use the
  browser's streaming path after an explicit click. The canonical project checks remain authoritative: both
  methods resolve against the thread's registered canonical project directory, reject absolute paths,
  traversal, symlink escape, directories and files above 100 MiB, disable caching, and serve successful content
  with `nosniff`. `GET` reads only from the same file handle whose identity and canonical boundary were checked,
  closing path-replacement races. A query or fragment on a safe relative Markdown link is not part of the
  project path.
  External, root-relative and fragment-only links retain their normal link behavior.

## Voice transcription

- The browser records a short audio clip only after an explicit microphone action, decodes it locally and
  converts it to 16 kHz mono PCM16 WAV before sending one authenticated multipart request to the Web API.
  Stopping a recording never sends a Codex turn: only the final transcript is inserted into the composer for
  operator review and editing. Partial streaming is intentionally outside this first local-ASR slice.
- The browser stops a recording at the advertised duration. The API independently accepts only the canonical
  WAV shape within hard byte and decoded-duration bounds, rejects silent clips, and permits only bounded
  transcription concurrency/rate. Audio bytes are held only in memory and are never written to SQLite,
  attachment storage or logs.
- One recording receives one UUID idempotency key. A bounded ten-minute in-memory cache binds that key to the
  authenticated session and audio hash, shares an in-flight result and rejects conflicting replay; the same
  key is reused for the client's single network-error retry. The cache intentionally does not make
  transcription text durable.
- The Web API warms one CPU-only quantized Whisper pipeline before serving requests. The model and exact Git
  revision are pinned in configuration; a release-time provisioning step downloads the artifacts into the
  immutable release, records their byte lengths and SHA-256 hashes, and runtime verifies the complete file
  inventory before loading with remote models disabled. Production transcription therefore makes no external
  request and cannot download or substitute model files at runtime.
- The local pipeline runs inside the same host workload resource ceiling as the Web service and Codex runner;
  only one transcription may execute at a time. If the model is absent, corrupt or cannot be warmed,
  capabilities report transcription unavailable and the rest of Codex Web UI continues to work normally.

## Attachments

- The browser uploads each attachment before starting or steering a turn and receives only an opaque attachment ID plus safe display metadata. Uploads are scoped to their thread and stored beneath the bounded application-state directory; the original client path is never trusted.
- A start or active-turn steer may claim at most eight already uploaded attachments. Each attachment is limited to 20 MiB and the durable total is limited to 50 MiB per thread. Deleting or archiving a chat does not escape the thread boundary.
- PNG, JPEG and WebP images are signature-checked and passed to app-server as native `localImage` inputs. The UI renders them through an authenticated, thread-scoped content route. Clicking either a staged image thumbnail or a persisted message image opens the same in-app preview; the preview has an explicit close control and also closes on backdrop click or `Escape` without changing attachment state. Persisted message images retain an explicit authenticated original-file download, while staged browser blob previews do not expose a server download.
- Common text, source, PDF and office documents remain inert files in the Web API. Codex receives a backend-generated instruction containing only a server-verified internal path; the API does not parse, execute, unzip or embed their content.
- App-server `userMessage` notifications are not copied into the public event journal. The backend writes one canonical user event containing only text and safe attachment metadata, preventing duplicated messages and internal-path disclosure during streaming or history hydration.
- Fragmented agent-message deltas are not exposed because an internal path could span fragments and bypass per-event redaction. The UI receives the complete redacted agent message; other safe progress and state events continue to stream.
- Activity rows derive their short label only from the sanitized public item projection: command text, changed
  paths, public reasoning summaries, or the server/tool name. Command output may appear inside the row's
  disclosure; raw reasoning, tool arguments, credentials and hidden protocol fields are never rendered.
- Attachment IDs cannot be used across threads. Content responses use `nosniff`; non-image files are downloads rather than active browser content.
- Start and steer use the same claim lifecycle. The backend claims staged IDs before calling app-server,
  releases them only when it can prove no Codex request was accepted, preserves the claim on an ambiguous
  outcome, and binds successful files to the returned turn before publishing one safe user message.
- When this browser tab switches chats, it aborts its own in-flight uploads and removes only staged IDs that the same tab has received. It never infers ownership from another client's history. Claimed or sent attachments remain fail-closed and cannot be deleted through that cleanup path.

## Permission presets

- `read-only`: read project files and run non-mutating inspection.
- `workspace-write`: normal development inside the registered project.
- `full-access`: Codex `danger-full-access` semantics within the installed runner identity. This is bounded by
  the selected non-root account in `restricted` mode and is host-root authority in `host-admin` mode.

Restricted mode does not add sudo, root, Docker socket, product secrets, or deployment credentials. Host-admin
mode deliberately runs only the Codex app-server runner as root; the API remains non-root. The installed update
broker is not part of a Codex permission preset: it is a separate root-owned, socket-activated boundary that
accepts only `status` and `apply` for one fixed operator-staged release or one repository-reviewed runtime
target. Neither the browser nor the API can supply a URL, filesystem path, package name, version, systemd unit
or shell command.

Version discovery is deliberately outside that privileged broker. The non-root API reads only the fixed HTTPS
`@openai/codex/latest` metadata endpoint with redirects disabled, a five-second timeout, a 32 KiB response cap
and bounded semantic-version validation. Successful results are cached for fifteen minutes, failures for one
minute, and a background check runs at startup and every six hours. The authenticated browser may force the
same fixed check with an empty request but cannot supply a URL, version or package. Discovery never changes the
prepared candidate or reviewed runtime target and never makes an arbitrary npm-only CLI eligible for
activation.

Because the non-root API cannot traverse every valid host-admin project (notably `0700` paths below `/root`),
host-admin installs also use a separate read-only project-path broker. Its private socket accepts only an exact
canonicalization request from the API service identity. The broker reads the root-owned project allowlist,
opens the candidate without reading file content, resolves symlinks, checks stable inode identity, type and
canonical containment, and returns only the canonical path or a coarse error. It has no write path and is not
combined with the resource or update brokers.

## Portability

All executable source, database migrations, protocol snapshots, service templates, installer scripts and
required custom skills live in this repository. Host-specific absolute paths and credentials live only in
separate protected Web and runner environment files. The supported installer downloads exact, repository-pinned
Node.js, pnpm and Codex CLI artifacts, verifies committed digests, and installs them in immutable root-owned
version directories. Codex authentication is performed only as the explicitly selected runner through its
direct terminal. A fresh install defaults to `restricted`; `host-admin` must be named explicitly and cannot be
entered through a normal upgrade. Installation fails closed when the managed Codex CLI does not match the
checked-in compatible protocol snapshot.

The installer writes a bounded managed block into the runner's global `CODEX_HOME/AGENTS.md`, preserving other
content. It tells Codex that the Web UI runner is already executing on the physical target host and must use
local commands instead of SSHing to a loopback, current-hostname or same-host address. It also instructs Codex
to include project-relative Markdown links for user-requested deliverables created in the current project and
to link a requested archive when one is created, without exposing arbitrary host files. Immediately before the
final answer Codex must verify that each linked deliverable remains a regular file inside the current project;
otherwise it reports that the file was not saved instead of emitting a broken link. An explicit migration to
host-admin drains work, preserves SQLite, copies the complete Codex home without merging profiles, keeps a
root-only rollback source until health succeeds and then changes only the app-server runner identity/unit.
Because Codex persists absolute rollout paths in `state_5.sqlite`, migration and subsequent package activation
transactionally rebase stale `sessions/` and `archived_sessions/` rows from the explicitly allowlisted former
restricted-runner homes to the configured `CODEX_HOME` only when the corresponding copied rollout exists. The
allowlist includes both the packaged restricted profile and the retired server-agent profile used before the
standalone Web UI deployment. An unrecognized or missing rollout fails activation instead of silently orphaning
chat history.
Host-admin installation stores the canonical project allowlist separately for the path broker and enables that
broker before the API starts; restricted mode continues validating paths directly as its own runner-visible
roots.

Deployment secrets are kept in a root-owned `0600` environment file. systemd
loads it before changing to the unprivileged service identity, so the service
user does not receive file-read access. CPU, memory and process counts for the API and all runners are
aggregated in one workload slice. A separate root-owned, socket-activated resource broker accepts only a fixed
snapshot/apply protocol from the API service identity and can change only that slice. The default automatic
policy never allocates more than the parent cgroup/host permits and reserves at least one CPU plus 15% of RAM
(at least 1 GiB) for Ubuntu. Custom ceilings are validated against live capacity, staged while any root task or
subagent is active and applied only after the workload becomes idle. New work fails closed while a policy is
pending/degraded or live memory is unsafe. Exhaustion of an otherwise healthy execution-unit ceiling is handled
by the durable root-turn queue described below. Disk admission and a periodic guard stop work on low space
or database overflow, while an administrator-enforced filesystem quota or
dedicated bounded volume remains mandatory for a hard disk limit.
In host-admin mode these cgroup settings remain the normal operating defaults, but they are not a security
boundary against the root runner: a root task can deliberately reconfigure local systemd/cgroup state.
When the resource broker is configured, its effective root-turn/subagent ceiling is the only application
concurrency admission limit. `CODEX_WEB_MAX_CONCURRENT_TURNS` remains a fail-safe for local or test deployments
that run without the broker; it does not silently cap automatic or custom broker policy.
The effective agent ceiling is also passed to the pinned Codex thread configuration as `agents.max_threads`
when an idle thread is resumed, so descendants share the same concurrency limit; the cgroup remains the final
machine-level enforcement boundary. Automatic concurrency allows at most eight threads and budgets at least
one CPU core per concurrent root/subagent slot and reserves 2 GiB for the app-server plus 3 GiB per slot;
a custom value above that derived ceiling is rejected. New root starts additionally require at least 2 GiB
free in both the host and the workload slice as reported by the resource broker. These are admission guards,
not a guarantee against later growth: if the app-server unexpectedly disconnects, active roots and descendants
are marked interrupted and an explicit chat error is recorded. Unknown external actions are never replayed
automatically.

Ordinary saturation of the effective root-turn ceiling is a scheduling state, not an admission error. The API
persists the complete root-turn request in SQLite, including its idempotency key, runtime settings and attachment
references, and returns a queued projection to the client. The selected chat displays pending requests and their
current positions after reload. A live descendant does not serialize the whole chat: when the root thread has no
active root turn and another execution slot is available, the next root turn may start beside that descendant.
Both still count against the shared execution-unit ceiling. A single dispatcher starts the oldest eligible
request when its target root turn is idle and capacity is available; completion events and process startup both
trigger reconciliation. While any root turn or descendant remains projected active, a non-overlapping periodic
reconciliation pass also checks authoritative `thread/read` state, bounded to 32 active descendants per pass,
with a rotating cursor so later descendants cannot starve behind long-running earlier rows. A missed terminal
event therefore cannot leave the chat apparently running until another user action. If queued work remains past
a short grace period because persisted root or subagent activity may be stale, the dispatcher also performs this
bounded authoritative reconciliation before waiting.
Only a confirmed inactive native runtime releases the occupied projection; failed or mismatched reads stay fail
closed. Reconciliation is throttled so a confirmed-live task does not cause one-second native polling, and an
ineligible chat never prevents another eligible chat from using a free slot. Claiming and state transition are
transactional so a retry, refresh or concurrent dispatcher cannot start the same request twice. Account
switching, service draining, resource-policy changes and degraded-capacity conditions remain
separate fail-closed states. Guidance sent to an already running turn continues to use the explicit steer path;
the durable queue is only for new root turns.

When the account-bound automatic reset policy is enabled, every accepted root start also retains the immutable
execution settings needed for one attachment-free continuation. If that native turn terminally fails with a
Codex usage/rate-limit error, the backend durably records the account-wide quota fence and a continuation keyed
by the source turn before any queued follower can be dispatched. Concurrent failures share one reset attempt;
duplicate notifications and restarts cannot create another continuation or redemption key. After verified
recovery, continuations re-enter the existing dispatcher and remain subject to its archive, active-turn,
ambiguous-start and host-capacity gates. A lost `turn/start` result is still never retried blindly. Disabling
the policy prevents new attempts but cannot cancel a redemption already submitted upstream; that attempt is
reconciled with its original key.

The authenticated subagent projection exposes an addressable interrupt action for each active descendant. The
server verifies that the selected child belongs to the requested root, discovers its live turn through an
authoritative `thread/read`, and sends `turn/interrupt` only for that exact child turn. An ambiguous interrupt
does not optimistically mark the child terminal; normal lifecycle reconciliation remains authoritative.

An authenticated operator may normally cancel a request only while its durable row is still `queued`. The cancellation
removes the row and its exclusively claimed attachment records in one SQLite transaction, immediately releasing
the thread quota. The same transaction creates no-foreign-key file-deletion tombstones, so bounded idempotent
cleanup under the thread attachment lock survives a crash, retries after startup with fair exponential backoff,
and removes a tombstone only after the file is absent. Cleanup processes at most 16 due records per pass; failed
records yield to newer work and emit only finitely many audit milestones. A concurrent dispatcher claim wins over cancellation, so `dispatching`
and `unknown` rows cannot be cancelled through the ordinary cancellation route and active native work is never
interrupted by this operation.
Successful cancellation publishes a queue-change event so every device refreshes the remaining positions.
Ambiguous `needsReview` work stays fail closed until authoritative reconciliation.

If the API process loses the result of `turn/start`, the row is retained as visible `needsReview` work and is
never started again automatically. Recovery reads the authoritative Codex thread and matches the persisted
client message id: an existing native turn completes the queue record and attachment binding without another
side effect. Absence from a read is not proof that an earlier request cannot still be applied, so the ambiguous
outcome remains visible and fail closed; it cannot be retried or represented as cancelled. The operator can
request the same exact authoritative check immediately. A positive client-message match always adopts the
native turn atomically. After a fresh successful thread read finds no matching client message, a separate local
dismissal hides the queue card and permits archive without claiming that native work stopped. The durable
`unknown` row, its attachment claims and unknown idempotency tombstone are retained, background reconciliation
continues through a bounded hourly sweep, and the UI warns that a late native task may still appear. The
dismissed ambiguity fence also continues to block successful-completion notifications. The dismissal never calls `turn/start` or
`turn/interrupt`; failed reads cannot expose it. The card also offers a blank new chat in the same project so
unrelated work can continue without resending or stopping the uncertain task. New root turns and queued
followers for the affected thread remain held back by the durable ambiguity fence so a late native turn cannot
overtake a newer request; unrelated threads continue to use the available execution slots. Definite pre-send
failures and explicit upstream rejections return the request to the queue; only transport outcomes that can have reached
Codex enter `needsReview`.

## Initial API

- `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/session`
- `GET/POST/PATCH/DELETE /api/projects`; listing accepts an `archived` filter and
  `POST /api/projects/:id/archive`, `POST /api/projects/:id/unarchive` preserve all chat history
- `GET /api/models`
- `GET/POST /api/threads`, `GET/PATCH /api/threads/:id`, and bounded backward
  `GET /api/threads/:id/history?before=<event-id>&limit=<page-size>`; retained prompt/final boundaries outside
  the loaded tail are available through bounded `GET /api/threads/:id/turns/:turnId/history`
- `POST /api/threads/:id/archive`, `POST /api/threads/:id/unarchive`; listing accepts a project-scoped `archived` filter
- `POST /api/threads/:id/turns`, `GET /api/threads/:id/queued-turns`,
  `POST /api/threads/:id/queued-turns/:queuedTurnId/reconcile`,
  `DELETE /api/threads/:id/queued-turns/:queuedTurnId`,
  `POST /api/threads/:id/steer`, `POST /api/threads/:id/interrupt`
- `POST /api/approvals/:id/resolve`
- `POST /api/user-input-requests/:id/resolve` for typed `request_user_input` answers; secret answers are never persisted or echoed
- `POST /api/permission-requests/:id/resolve` for an explicit deny or one-turn grant derived from the validated request
- `GET /api/threads/:id/events` using SSE and `Last-Event-ID`
- `GET /api/threads/:id/subagents` for the durable root-chat subagent projection
- `POST/GET /api/threads/:id/attachments`, `GET/DELETE /api/threads/:id/attachments/:attachmentId`; uploads use multipart field `file`
- `GET /api/system/capabilities`, with an optional registered `threadId`, for safe
  version/auth/instruction/skill, rate-limit, account-usage, selected-thread usage and bounded performance status
- `PUT /api/system/rate-limit-reset` for the authenticated, CSRF-protected, versioned automatic-reset policy;
  reset consumption itself is never exposed as a browser command
- `POST /api/audio/transcriptions` for bounded ephemeral speech-to-text; uploads use multipart field `file`
- `POST /api/threads/:id/push-subscriptions/status`, plus `PUT` and `DELETE` on
  `/api/threads/:id/push-subscriptions`, for a CSRF-protected per-device chat subscription
- `GET/PUT /api/system/resource-limits` and `POST /api/system/resource-limits/apply` for the
  authenticated, CSRF-protected resource policy workflow

All state-changing routes require an authenticated session, exact Origin and a session-bound CSRF token.

An empty chat can exist locally before Codex has written a rollout for it. Archive and restore first use the
upstream Codex operation. If Codex specifically rejects that request and the local chat has no persisted events,
the Web UI records the state locally and audits the degraded path only after an exhaustive requested-state
`thread/list` read proves the thread is absent. A list error, cursor loop, page-limit exhaustion or matching ID
under another canonical project path is inconclusive and fails closed. Timeouts, unavailable Codex and failures
for chats with history remain errors rather than being silently accepted. If the mutation reached Codex but its
response was lost, the API accepts success only after the bounded read positively finds the exact thread,
canonical project path and requested archive state. An older list request cannot overwrite an archive/unarchive
mutation that completed while that list was in flight. Every successful, reconciled or ambiguous archive-state
transition invalidates the server's loaded-thread marker, because Codex unloads archived native threads; the
next turn after restore must resume the exact thread before it starts.

The single navigation sidebar expands each project into its chat list, offers global and per-project new-chat
actions and keeps a cross-project recent list. The project context menu exposes an archived-chat view scoped
to that project. Archived threads can be inspected and restored without mixing them into the active thread
list. A separate project archive hides an idle project and all of its chats from both active navigation and
recent chats without changing or deleting their individual archive state. Restoring the project brings those
same chats back. Archiving fails closed while any project chat has active, queued, dispatching, ambiguous or
descendant work; archived projects cannot accept new work until restored. The transcript owns the scroll
container while the composer remains in a fixed grid row.
Thread menus allow a server-persisted manual rename. Until the operator renames it, the first native
`thread/name/updated` notification from Codex supplies the topic name after the initial task. If that name is
missing or is only an extractive prefix of the first request, successful completion starts one bounded,
ephemeral, low-effort app-server turn that returns a structured semantic title. This title task has read-only
sandboxing, no network access or approvals, does not block the completed user turn and never replaces a name
that changed while it was running. The result is written back through `thread/name/set`, persisted in the
server projection and streamed to open clients. Background and visibility refreshes reconcile project/thread
navigation changed from another device.
Messages and visible execution stages render their persisted ISO event time in the browser's local timezone.
The transcript follows new events only while the reader remains near its bottom. Reaching its top loads an
older bounded page, prepends it without moving the current viewport and stores the validated result in the
browser mirror; an explicit load-more control remains available when automatic loading cannot run. Scrolling
upward exposes a floating jump control; newly streamed events keep that control visible instead of moving the
reader, and the control returns to the latest event on demand.
For live work this is the server receipt time. Older history first imported from Codex may only have the import
time when the protocol item did not expose a trustworthy occurrence timestamp.
At `820px` and below, the navigation is an off-canvas drawer with focus containment, Escape close and focus
return. Runtime model, reasoning, permission and approval controls remain available behind a compact toggle;
their collapsed state reserves the constrained viewport for the independently scrolling transcript and the
composer. The clickable profile/settings control and separate logout action remain reachable inside the drawer.

## Browser notifications

- Notifications are opt-in per chat and per browser device. The toolbar first performs an explicit
  user-gesture permission request, registers the same-origin Service Worker and submits the resulting standard
  PushSubscription through authenticated, exact-Origin and CSRF-protected routes.
- SQLite stores the endpoint and its Web Push key material because the server needs them to deliver while no
  page is open. API responses expose only the configured public VAPID key and a boolean membership result;
  endpoints and private key material are never listed, audited or logged.
- A failed or interrupted root terminal event creates at most one status-specific delivery per mapped
  subscription. A successful root result is deferred while any descendant is still active and is enqueued only
  when the complete task tree is idle and no accepted follow-up is queued or starting, so the browser is never
  told that work finished while agents continue.
  The deferred in-process marker is deliberately fail-safe: a server restart may omit that optional completion
  notification, but cannot turn it into a false one. The bounded durable delivery queue resumes after restart,
  retries transient failures with backoff and removes an endpoint after a push service reports it gone. Delivery
  failures never change the Codex turn result.
- Payloads contain only an opaque chat identifier and a generic terminal result. They do not contain the chat
  name, prompts, answers, commands, tool output, filenames or attachment metadata. Clicking a
  notification focuses an existing same-origin page or opens the Web UI.
- VAPID credentials are generated once on the target host during installation and stored in the existing
  root-owned mode-0600 Web environment. Missing configuration or unsupported browser APIs disable only this
  optional capability.

## Upgrade drain

Package upgrades are fail-closed around active Codex work. The installer requests a drain before switching the
`current` release: new turn starts are rejected, while reads, SSE, steering, interruption and pending user
interactions remain available from desktop or phone. Activation proceeds only after the running API reports
zero active root turns, pending turn starts and active subagents. An unavailable or unverifiable drain leaves
the old release running.
An active legacy release that lacks this health contract is never upgraded in place: the installer fails
closed. Its one-time migration requires an external maintenance fence that blocks new turn submissions,
followed by a verified idle state and a stopped API with no app-server runners. Later drain-aware upgrades
prove idleness through the running service without taking the monitoring and steering surface away.

This drain prevents planned upgrades from destroying work; it is not crash recovery. An unexpected API or
runner process failure can still terminate an in-flight Codex turn because the private app-server process is
bound to that connection. Preserving computation across such a crash would require a durable broker outside
the API lifecycle.

## Settings-dialog Codex updates

The Updates tab separately shows the installed CLI and the latest official upstream CLI version. It checks the
fixed registry source when Settings opens, supports an explicit “check now” action and reports registry failure
without hiding the existing prepared-release state. After a completed activation, capabilities and the model
catalog are both refreshed; a still-supported selected model is preserved.

An operator may place a complete reviewed application package in the immutable release store and stage its
release identifier through the root-only host helper. When no full package is staged, the installed release may
instead expose one reviewed runtime-only target whose version, architecture archives and protocol hashes are
fixed in root-owned package files. The authenticated Updates tab can request only activation of whichever
fixed candidate the broker reports. The API keeps an admission interlock while the request is uncertain or the
worker is applying, and rejects activation unless root turns, pending starts, subagents, account login, resource
changes and voice transcription are idle.

The root broker authenticates the API peer from the Unix socket, validates root ownership and containment,
checks package/runtime target metadata and starts one fixed systemd oneshot. Full packages retain the existing
inventory, architecture and `apiCompatibility` checks. A runtime-only target is downloaded from fixed npm URLs
with no redirects, bounded before extraction, and accepted only when both published and repository-committed
SHA-512 digests match. The candidate Codex binary runs unprivileged to generate schemas and must byte-match the
reviewed protocol snapshot before drain. The worker switches immutable runtime/version-pin state, health-checks
the API/app-server and transactionally restores the previous configuration on failure. A protocol-changing CLI
still requires a compatible full release. The browser polls the broker result across the API restart.

## Independent Web UI releases

Nginx serves static assets through the root-owned atomic `web-current` symlink, while the API and app-server
continue to execute from `current`. A web-only update verifies the complete package inventory using the
already-installed verifier, requires the package and active backend manifests to share the same integer
`apiCompatibility`, copies the immutable package into the existing bounded release store, then switches only
`web-current`. It does not request a drain, reload systemd, restart the API or reconnect app-server.

Full updates remain authoritative for backend and UI together: they drain active root turns and subagents,
switch both pointers and restart the service. Any API compatibility change, server/config/systemd change or
package lacking compatibility metadata must use that full path. Both update modes record independent previous
targets, so a static rollback cannot roll back the backend and a full rollback restores both components.
During a retained single-identity deployment migration, the updater also clears legacy per-service CPU,
memory and task ceilings. The aggregate workload slice remains the sole resource-control owner, preventing an
older static unit limit from silently overriding the current automatic or operator-selected policy.
