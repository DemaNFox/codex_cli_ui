# Codex_Web_UI threat model — account profiles

## Executive summary

Only the authenticated single owner may enroll their own ChatGPT subscriptions. All enrolled profiles share project files, local memory and conversation content. Do not enroll separate trust domains or shared workspace identities. API billing is excluded.

## Scope and assumptions

Ubuntu systemd socket installation, file credential store, one API and one runner. The owner trusts the runner with all enrolled identities. Host-admin turns already have host privileges. Untrusted projects must use a sandbox. No protection against a malicious host administrator.

## System model

### Primary components

apps/web, server.ts, database.ts, app-server.ts, scripts/profile-preamble.py.

### Data flows and trust boundaries

#### Diagram

Browser → HTTPS session + CSRF → API (labels, account hashes, policy) → private single-connection socket → runner (0700 vault and 0600 files) → Codex.

## Assets and security objectives

Protect credentials, task integrity, approvals, local history and subscription budgets.

## Attacker model

### Capabilities

Stale browser actions, forged requests, untrusted tool output, duplicate events and local path substitution.

### Non-capabilities

No assumed root compromise or write access to the runner's private home.

## Entry points and attack surfaces

Profile GET/POST, login, notification stream, pre-initialize socket frame and queue dispatch.

## Top abuse paths

Credential disclosure, cross-account dispatch, replay of partially completed operations.

## Threat model table

| Risk                                        | Likelihood / impact | Control                                                                                                                                  |
| ------------------------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Vault traversal or API credential leak      | Low / critical      | Fixed hashes, no-follow, ownership checks, boolean runner reply, never send tokens to API                                                |
| Wrong destination or duplicate continuation | Medium / high       | Idle barrier, verified account binding, exact terminal turn, unique queue origin and existing dispatch checks                            |
| Interruption during external effect         | Medium / high       | Opt-in, one foreground turn, no pending approvals or children, recheck effects on resume. Native interruption cannot undo prior effects. |
| Stale credential or failed restart          | Medium / medium     | Atomic replacement, fail closed on unknown identity, reauthenticate via existing device flow                                             |

## Criticality calibration

Host-admin compromise is critical. A failed handoff should stop progress rather than replay a command. Disable automatic switching and restore the prior package for rollback. Keep private auth files protected.

## Focus paths for security review

Review runner file validation, API interlocks, continuation origin and destination, and session/CSRF tests before deployment.
