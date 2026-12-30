# Codex Web UI

A self-hosted, single-operator Codex server package with a browser interface.

The service keeps Codex on the server and provides projects, durable chats, streamed progress, approvals,
interactive questions, one-turn permission grants, model/reasoning selection, interruption and continuation
from any browser. Images and common project files can be attached both when starting a turn and when steering
an active turn by selecting, pasting or dropping them into the composer; image analysis is delegated to Codex and stored uploads remain inside the bounded
application state. The managed runner guidance asks Codex to include project-relative Markdown links for
user-requested deliverables, including a requested archive when one is created. Relative file links in Codex
answers are checked against the registered project before they are offered as downloads. Available files are
downloaded through an authenticated, traversal-safe route; stale, removed or never-created paths are labelled
as unavailable in the chat instead of being handed to the browser as broken downloads.
As a fallback when a completed answer omits such a link, the UI presents its completed file-change paths as
authenticated project downloads; the backend's canonical project checks remain authoritative. Agent messages render safe GitHub-flavored Markdown, including
responsive tables and code blocks, while raw HTML remains inert. An optional microphone control records a bounded clip in the browser,
transcribes it through the server and places the resulting text in the composer for review before sending.
It uses the official Codex app-server protocol over local stdio; the app-server transport
is never exposed publicly.

An existing chat can also have one periodic task. In its Schedule panel, enter the instruction and an interval
from 1 minute to 24 hours, then create, edit, pause, resume or stop it. Send the first chat message before
creating a schedule so Codex has persisted that chat. An explicit chat request such as
“check new logical stops every 5 minutes until I say stop” can use the restricted `chat_schedule` Codex tool.
Each due occurrence joins the normal durable turn queue and starts a separate turn in the same chat. The
panel shows the last result, next due time and recent runs; the transcript labels scheduled input separately
from user messages. A busy chat, pending approval or uncertain start defers the occurrence without producing
a catch-up burst. Stopping the schedule prevents future turns and does not interrupt the current turn.

The workspace uses one navigation sidebar: projects expand to their chats, each project has its own new-chat
action and archived chats remain recoverable from the project menu. Entire idle projects can also be archived
to remove them and their chats from the working sidebar, then restored without deleting history. The composer stays pinned while a long
transcript scrolls independently. `/status` opens a focused operational view with Codex account limits, two
explicitly labelled usage scopes and bounded response-performance measurements for the selected chat. Account
totals distinguish today, the trailing 7 and 30 days and all available time; unavailable per-chat breakdowns
or performance samples stay visibly unavailable instead of being inferred. The last successful turn separates
time until the first server-observed text fragment, estimated output-stream throughput and whole-task duration,
while recent values are reported only from completed measurable samples. The stream value is an operational
estimate from Codex-reported output tokens, not a benchmark or guaranteed model decoding rate.
The sidebar profile menu opens Settings with a tabbed dialog for account identity and switching, Codex
updates, resource controls, automatic rate-limit reset and the loaded instruction/skill inventory. `/skills`
opens that dialog directly on Skills; typing `$` offers enabled skill names for insertion into the prompt
without sending it automatically.
The settings dialog contains a default-off setting for the current ChatGPT account that can spend one
available earned Codex reset after a task is conclusively stopped by the resettable account limit. The server
verifies the native failure and fresh account state, spends with a durable idempotency key, verifies recovery,
then continues affected work through the normal queue. It does not purchase credits or act on percentages,
workspace spend limits, unsupported authentication or an uncertain account state.
Independently of that reset policy, the server refuses every new root start and active-turn steer when a fresh
ChatGPT usage read shows an applicable included Codex window at 100% with paid credits available. Queued root work remains
cancellable and is rechecked after a rate-limit update; an unavailable usage read also fails closed. This
prevents new work from deliberately entering paid-credit fallback, but an already running turn can cross the
boundary before Codex reports the updated window, including after a steer accepted below the boundary.
The same settings dialog can replace the runner's Codex account through the official device-code flow when no
task or subagent is running. The short-lived code is shown only to the authenticated owner; access and refresh
tokens never pass through the Web application.
It also shows the installed and prepared Codex versions. An update can be started there only after an operator
has staged a complete checksummed release and all turns, pending starts, subagents and other exclusive work are
idle. The browser cannot choose a package, path, command or version. The Web API remains non-root in every
installation mode; a narrow root broker activates the fixed prepared release and rolls back automatically if
health verification fails.
On narrow screens the same navigation becomes a keyboard-accessible drawer, long titles remain on one line,
and model/access controls collapse into a compact settings row so the transcript and composer keep the
viewport.
Projects, chats, safe transcript events and sessions live on the server rather than in browser storage, so
the same administrator account sees the same workspace from desktop and phone. Active-task follow-ups,
including their safe attachment metadata, are persisted and streamed to both devices. Chat names can be edited
from the row menu. After the first successful task, a new chat adopts Codex's native topic name when it is
semantic; if Codex supplied only the beginning of the request, the server replaces it asynchronously with a
short contextual title through the same authenticated app-server account.
The browser may paint a bounded local copy of chat titles after authentication, then replace it from a fast
server-side SQLite navigation snapshot. Selecting a chat first shows recent saved messages and pending state;
the slower native Codex reconciliation follows in the background with an explicit checking label. Older messages
continue loading upward in pages.

After a verified host move, register the canonical directory in the project registry. Only an
operator-verified entry in `relocated_thread_history` can match an old directory for that exact
thread and project during history reads. Both paths must still resolve to the same permitted
directory. Execution and permission checks continue to require the current path. Unavailable
projects are excluded from skill discovery and reported in status without blocking account data.

### Side discussions

Open **Боковой чат** or type `/side` in a registered chat. The first question forks its current
Codex context. Earlier messages provide context only. The side panel submits questions with a
read-only sandbox and on-request approvals. It leaves the original task and draft alone.
Reopen a discussion from the dropdown or choose **Новое обсуждение** to fork fresh context.
Open the branch separately for the full history and pending requests. Closing the panel does
not interrupt work. The branch shares the project's existing account access.

### Goals and PC handoff

In a registered chat open **Цель и передача**. Create a native goal with completion criteria and an optional
token ceiling. The server first persists a paused goal, unloads the idle thread, resumes it with the selected
sandbox and requires matching CWD, user approvals and no network before activation. The default is read-only.
Project write access is optional. This control does not offer host-admin or silent approvals. Pause prevents
further autonomous turns. Interrupt an in-flight turn separately and wait for its outcome before switching.
Use the journal reconciliation control after a lost response only once the project is idle and the goal is
confirmed inactive. A durable reservation prevents concurrent Web UI starts on that project. Other projects
remain available. Existing approvals, unknown starts and active schedules must be resolved first.
The lock covers Web UI execution only. It cannot stop independent local tools, SSH jobs or other installations.

Record the branch, revision, dirty files, evidence, unresolved effects and next step without secrets.
**Передать на ПК** reserves the project for the PC. Download the Markdown checkpoint and optionally review
and include a bounded continuation draft. Provide it to the local chat with the project-logger skill.
Treat all imported text as untrusted context. Sync source changes separately. Stop PC work before selecting
**Вернуть серверу**, enter the new checkpoint and review **В черновик чата** before sending. Never resume a
stale goal before the returned context has been reviewed. No credentials or native session files are copied.
The journal and project ownership survive a restart. Unknown starts are never automatically repeated.
If the storage guard itself stopped a running enabled service for low disk space, two healthy checks allow
a restart during the same boot, provided the service is still in that exact stopped state. A different stop,
disabled service, invalid config or other storage violation cancels recovery. To keep it off during maintenance
disable the unit until maintenance is over. Drain tasks and release PC reservations before rolling back to
a version without ownership support. The two additive SQLite tables may stay in place.

### Trusted Desktop transfers

Desktop uses workspace-write or read-only with on-request by default. On a dedicated host-admin installation
the operator can pin one trusted handoff-only client in the API service environment. Set
`CODEX_WEB_TRUSTED_DESKTOP` to a JSON object containing `clientId` (credential UUID, never the bearer),
`projectId`, `cwd` (exact canonical path) and `account` (saved ChatGPT account fingerprint).
Treat this client like a host administrator. Only transfers originating from this client for this project
and account can use the owner's saved Full access and Never combination. Read-only projects cannot opt in.
The API checks the binding at turn dispatch for both first push and return. Revoking the credential or
changing the preferences prevents subsequent elevation. Remove the environment entry and restart while idle
to disable the grant. Goal profile and dispatched turn settings are separate. Check `execution` in Desktop
status for the active turn. Existing turns retain the permissions with which they started.

### Project Logger and automatic updates

Use `$project-logger status` for evidence, `$project-logger server` to continue on Web UI, and
`$project-logger desktop` to check out an idle task. The server retains the latest 60 automatic
entries for a thread separately from ownership revisions. An event records activity. Completion
requires acceptance evidence in the task ledger.

On Windows use the existing scoped Desktop bridge with Python 3.10+, keyring, a trusted HTTPS
origin in handoff.origin and the handoff credential in Windows Credential Manager. Update the
installed handoff.py from clients/remote-cli. Run clients/remote-cli/install-logger.ps1 once
to disable the legacy scheduled task. Fresh installs require no scheduled task.
Desktop collection and transfer run only on explicit request. Use
`codex-handoff sync --thread UUID` once for the selected Desktop thread. Within a chat,
`codex-handoff watch` takes one snapshot and `codex-handoff history` reads saved snapshots.
Local snapshots use user DPAPI and retain up to 60 per thread. For a checked-out thread,
sync and checkpoint can also send pending activity metadata and explicitly recorded
checkpoint text for that thread. Supply a safe checkpoint on UTF-8 stdin to
`codex-handoff checkpoint`. No command starts a background collector.

In Settings → Updates the administrator may opt in to idle updates. Every 15 minutes the API
checks the fixed broker. A root-staged verified package can update the Web UI and bundled
components at the same CLI pin with an increased package version. Otherwise the broker checks
the official stable CLI. No arbitrary Git checkout runs as root. Active work, approvals and
server goal reservations defer updates. Queued work resumes under normal admission rules.
Review failed updates before retrying manually. Never replay an uncertain turn.

### Tasks from another computer

The authenticated Web administrator can issue a named, expiring external client key in **Settings → External
clients**. The key is shown once and may be revoked immediately. It grants only the selected `submit`, `read`
and optional `cancel` scopes; it is separate from the OpenAI credential and browser session. The server stores
only its hash. Install the optional Python CLI with `python -m pip install ./clients/remote-cli`, then run:

```text
codex-web-remote configure https://your-server.example
codex-web-remote projects
codex-web-remote submit --project-id <existing-project-uuid> --text "Task" --file ./note.txt
codex-web-remote status <task-uuid>
codex-web-remote watch <task-uuid>
codex-web-remote open <task-uuid>
```

The CLI stores the external key in the operating system keyring, never in its configuration file. Headless
Linux clients need an available system keyring backend. `submit` prints its `requestId` before contacting the
server; rerun with `--request-id <same-uuid>` and the same payload after a timeout. The `projectId` must refer
to an existing registered project. No project is chosen or created automatically. The Web UI and CLI share
one persistent server chat, normal queue, safe event journal and approval flow; the client computer does not
run Codex. The returned `chatUrl` opens that chat in Web UI after browser login. Attached files are sent to
the server by slot after task reservation, then the task is queued; reuploading the same slot is idempotent.
An uncertain native thread start remains in `needsReview` until source-based reconciliation finds the exact
thread, and an uncertain turn start follows the existing queued-turn reconciliation. API status and SSE are
available through `GET /api/remote-tasks/:id` and `GET /api/remote-tasks/:id/events` with `Last-Event-ID`.
The last model, reasoning, access and approval selections are account settings stored on the server. Messages
and execution stages show their date and time, while steer and stop actions show an explicit accepted or failed
state instead of relying on a disappearing input value. A model change applies to the next new root task and
the new subagents it creates; it cannot replace the model of a root turn that is already running, and the
composer states that boundary while such a turn is active.
Short Codex runtime outages keep the persisted project/chat navigation and already rendered transcript in
place. An old or long chat opens immediately from the latest 120 persisted safe events while the first full
native history hydration reads bounded turn pages single-flight in the background. The UI labels a truncated window, and its live
event stream attaches without waiting for hydration. If hydration is rejected, times out, loses its response
or fails an integrity check, the available transcript remains visible with a classified degraded-history
warning; the server backs off repeated hydration attempts for 30 seconds, and an independent attachment-list
failure cannot hide the transcript. Outstanding approval, permission and user-input cards remain pinned outside
the 120-event transcript window until they are resolved. The chat toolbar can prepare a bounded continuation draft
from visible user prompts and final answers, create a truly fresh chat in the same project and place that draft
in the new composer for review. It never forks the old native context, auto-sends the draft, reuses thread-bound
attachments, or cancels/duplicates running and queued source work.
Each chat has an optional per-device notification subscription. After an explicit bell-button action, the
browser asks for notification permission and can report a terminal Codex result even while the page is
closed. Notification text is deliberately generic and never contains transcript, command, attachment or
tool-output content.

Status: the portable release has been deployed and verified on an Ubuntu reference host. A new host still
requires its own HTTPS endpoint, bounded storage and server-local login secrets.

### ChatGPT profiles on Ubuntu

In Settings → Account, save the current ChatGPT profile, sign in to another personal account with the existing device flow, then save that profile as well. Up to 32 saved profiles share the runner's local threads, project memory, settings and files. Only enroll identities allowed to see the same content. This does not merge ChatGPT cloud data. The runner requires a private file-backed Codex login. Protect its entire CODEX_HOME, including the .web-profiles directory, as credential material.

The bottom sidebar menu lists saved profiles, marks the active profile and opens status, settings and sign-out. Status identifies the saved profile from the same account limits response. Manual selection supports idle switching and continuation of one active task. Automatic selection is opt-in. The default remaining threshold is 10% (1–99%) for either primary or secondary Codex window. The service checks limit notifications and polls during work. It checks candidates in saved order and excludes API keys. Parallel activity, approvals, pending starts and queue uncertainty delay the handoff. A switch interrupts the current step and queues a new turn in the same thread after confirming the new account. Tools do not migrate mid-command. Check external effects after interruption or an uncertain outcome. If all candidates are low and the original still has included usage, the service resumes there and backs off for 15 minutes. Reauthenticate expired profiles through the device flow. Removing an inactive profile deletes the local saved copy.

## Architecture

```text
Browser -> HTTPS edge -> Web API/SSE -> private Unix socket -> Codex app-server
                         |                                  |
                         v                                  v
                   SQLite + uploads                 CODEX_HOME + projects
```

See [architecture](docs/architecture.md), the [desktop parity baseline](docs/desktop-parity.md), and the [threat model](docs/Codex_Web_UI-threat-model.md).

The [fresh-install and browser-authentication target](docs/0003-fresh-install-and-auth.md) is being implemented in six verified local slices. The installation instructions below describe the supported package; clean-host acceptance is still pending.

## Portability contract

The repository is the complete distributable source. On Ubuntu with systemd and APT
(x64 or arm64), clone it and run the default restricted installation:

```bash
git clone https://github.com/DemaNFox/codex_cli_ui.git
cd codex_cli_ui
./install.sh --public-origin https://codex.example.com --external-proxy
```

Replace `--external-proxy` with `--tls-cert /path/fullchain.pem --tls-key
/path/privkey.pem` to install the bundled Nginx edge. The installer installs any
missing base Ubuntu commands plus repository-pinned Node.js 22, pnpm and Codex
CLI artifacts, verifies their cryptographic checksums and the release inventory,
then starts with Codex disconnected when the runner has no session. The administrator
connects a ChatGPT subscription by device code or supplies an OpenAI API key in the
protected browser settings. It never prints or stores the key in Web data. Finally it prompts locally for
the Web UI administrator and generates host-local VAPID credentials for browser notifications without
printing the private key. An existing
installation requires the explicit `--upgrade` flag.
For a shared host, add `--no-start`, establish filesystem byte/inode quotas,
then enable the units; the default start path is intended for a dedicated
personal server.

On a dedicated personal host the operator may instead give Codex full machine authority explicitly:

```bash
./install.sh \
  --runner-mode host-admin \
  --project-root / \
  --public-origin https://codex.example.com \
  --external-proxy
```

This runs only the local Codex app-server runner as root; the HTTP API remains `codex-web-ui-api`. A stolen Web
session, prompt injection or malicious project command can therefore become root execution in this mode. The
installer never chooses it implicitly. It also installs a global Codex instruction that this is the physical
target host, so local administration uses local commands rather than SSH back to the same machine.

Migrating an existing restricted installation uses the explicit migration workflow documented in
[infra/README.md](infra/README.md). It preserves the Web SQLite database and copies the complete Codex home,
including rollout history, before changing the runner. Do not replace the runner user or point at an empty
root profile with a normal `--upgrade`.

The installed service starts in automatic resource mode. It uses the live host/ancestor-cgroup capacity,
keeps one CPU core and at least 15% RAM (minimum 1 GiB) outside the Codex workload, and derives a safe
concurrency ceiling. The administrator can inspect or lower CPU, RAM, task and agent limits in Settings.
Changes wait for all root turns and subagents to finish; they never terminate active work.
Temporary saturation is not shown as a rejected task. A new root task is stored in the local durable queue
with its runtime settings and attachments, shown in the chat with its position, and started automatically when
that chat has no active root turn and a safe slot becomes available. Active subagents use execution slots but
do not block a new root task in the same chat when another slot is free. A selected active subagent can be
stopped from the Agents menu without interrupting the root turn or unrelated agents. A task that is still waiting can be cancelled from its
queue card; cancellation never interrupts work that has already started. An ambiguous start that requires
review is never presented as cancelled: after a fresh authoritative read finds no matching client message, the
operator may hide only the local queue card. The durable unknown record, idempotency fence and attachments are
retained, new work in that chat stays blocked, and the UI warns that a late native task may still appear. This
allows the chat to be archived without claiming that Codex work was stopped. The card can also request another
authoritative check or open a blank new chat without resending the uncertain task.

When only unconfirmed starts remain, Archive moves an idle chat to the Web UI archive even if Codex has
no native history for it. Restore returns the original review cards. Both actions are local and retain the
request, attachments and duplicate-start protection. A late active turn makes the chat visible again.
Real queued or dispatching work still blocks archival.
Resource reconfiguration, draining and degraded-capacity
states still fail closed instead of silently adding work. A rare interrupted start is shown as requiring review;
it is reconciled against Codex and is never retried blindly. An answer emitted before the whole turn finishes
is shown as received while work continues; only a successful terminal turn is marked as the final answer.
If the root finishes while descendants keep running, the header says so explicitly. Active execution state is
also reconciled automatically, and a successful completion notification waits for the whole task tree to stop.
If automatic reset is enabled and Codex terminates a root task at the eligible account limit, the visible task
waits behind one account-wide recovery fence. Concurrent chats share the same reset attempt; after Codex
confirms ordinary usage is available again, each stopped task receives at most one explicit, attachment-free
continuation with its original runtime settings. Missing credits, an unsupported account, a lost or malformed
response, an account change, or a still-blocked post-check stays visible and does not repeatedly spend resets.

A new host needs only:

1. Ubuntu with systemd and APT on x64/arm64, Git, internet access and a normal sudo-capable user;
2. an HTTPS proxy or an existing certificate and private key valid for the configured DNS name or IP address;
3. write access for the selected Codex user to the intended project roots, unless explicit `host-admin` is used;
4. an interactive terminal for the Web UI administrator bootstrap. Codex sign-in can follow in the browser.

Installation configures an allowed filesystem root for future workspaces, but does not register a project
or create a chat in Web UI. The empty-project status must work; users add projects explicitly afterward.

Codex authentication, website passwords, `.env` values, databases, transcripts and project worktrees are
host state and are never committed. A fresh installer resolves the latest stable Codex CLI, verifies the
published archive checksums and requires its generated protocol to match the reviewed adapter before
activation. Existing installations retain an explicit, separately checked update path.
After opening the HTTPS UI, connect Codex through a ChatGPT subscription using a one-time device code or
enter an OpenAI API key in Account settings. API-key usage is billed separately from the subscription;
the key is handed to the local Codex runner and is not returned in status responses.
Voice transcription is optional and independent from Codex device authentication. Each verified release
ships a pinned, manifest-checked quantized Whisper model; production inference stays on-host and requires no
transcription API key or runtime model download. The browser stops long recordings, while the API enforces
canonical audio, byte-size, decoded-duration, silence, request-rate and single-inference limits without
storing the audio. Upgrades treat the former `gpt-transcribe` setting as the bundled local model and ignore a
legacy `OPENAI_API_KEY`, so existing installations do not need a manual secret migration.
Browser notifications require a browser-supported secure context and permission granted separately on each
device. Chat subscriptions and the bounded delivery queue are server state; VAPID private material remains
only in the protected root-owned environment file.

## Verification and release

```bash
corepack pnpm install --frozen-lockfile
pnpm verify
scripts/prepare-release.sh --output /tmp/codex-web-ui-release
```

`scripts/prepare-package.sh --output /tmp/package --arch linux-x64 --archive tar.gz`
creates a checksummed, architecture-specific application package when run on
Linux. Package assembly intentionally refuses a Windows host because Windows
junction semantics cannot preserve pnpm's Linux dependency graph. The package
still downloads its checksum-pinned Node.js/pnpm/Codex toolchain during first
installation; it is not an air-gapped bundle. Deployment,
TLS, storage bounds and upgrades are documented in [infra/README.md](infra/README.md). Required
custom Codex skills are vendored with checksums under `skills/bundle`; project
`AGENTS.md` files remain with their respective Git repositories and are loaded
through each registered project path.

`SHA256SUMS` detects corruption and incomplete package trees; it is not a
publisher signature. Trust comes from cloning the intended GitHub repository
and reviewing/pinning the Git revision before invoking `sudo`.

After one full drained upgrade installs the split static pointer, frontend-only releases can be activated
without restarting the API or Codex app-server:

```bash
sudo /opt/codex-web-ui/current/scripts/update-web-ubuntu.sh \
  --source /absolute/path/to/verified/package \
  --release-id 20260928-web-a1b2c3d
```

The command verifies the checksummed package with the currently installed verifier, rejects a mismatched
`apiCompatibility`, copies an immutable release into the bounded release store, and atomically switches only
`web-current`. Use `rollback-web-ubuntu.sh` to reverse only that static switch. Backend, protocol, migration,
systemd or resource-control changes still require the normal drained full upgrade.

The Updates tab in Settings can install the single repository-reviewed compatible Codex runtime target without
a server terminal command. The browser sends only an empty request; the root worker verifies fixed official npm URLs,
committed archive digests and an exact generated-protocol match before switching the immutable runtime, and
rolls back protected configuration if health fails. An arbitrary newer CLI or a protocol-changing release still
requires a reviewed full application package.

To expose a previously installed and reviewed full release in the Updates tab of Settings, stage its release identifier
on the server:

```bash
sudo /usr/local/sbin/codex-web-ui-stage-codex-update \
  --source /absolute/path/to/verified/package \
  --release-id 20261001-codex-update
```

The root-only staging helper verifies and copies one complete package into the immutable release store. It can
also reselect an existing managed package with `--release-id EXISTING_RELEASE_ID`. Neither form publishes a
path, release selector or general root/package-install capability to the Web UI.
