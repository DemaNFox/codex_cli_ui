---
name: goal-progress-guard
description: Keep a sustained multi-step task aligned with its measurable outcome using one task ledger and evidence-backed progress. Use for long-running work, progress checkpoints, or an explicit `$goal-progress-guard status` request; skip unrelated one-off tasks.
---

# Goal progress guard

Use the user's current objective and instructions as authority. This skill organizes execution; it does not authorize new work, external actions, spending, or release.

## One objective, one ledger

At the start or resumption of sustained work, before the first numeric progress report, record the objective, observable completion condition, source of truth, scope, and constraints. Reuse an existing project Task Ledger or plan when it can hold this information. Do not create a competing tracker. If no durable ledger exists and the task permits a workspace artifact, create one small task-specific ledger in the project's established location. Otherwise keep a compact ledger in the thread and disclose that it will not survive a new thread reliably. Do not silently change a repository's documentation conventions.

Represent each work item with a stable ID, parent objective or work item, priority, state, acceptance evidence, progress now, progress at the last report, blocker if any, and next action. Maintain one current item register; keep dated reports and a short event history as history, not as the only place to find an item's latest state. States: queued, active, blocked, verifying, done, or superseded. `Done` requires the stated acceptance evidence, not merely a code change, successful command, or attempt. Name a completed preparation or recovery step as that step; keep the overall objective open until its own outcome evidence exists.

For percentage progress, define the item's finite acceptance checkpoints before reporting a number; calculate completed checkpoints / total checkpoints. Prefer a state and next action without a percentage when checkpoints cannot yet be enumerated. If the user requires a percentage, label it as an estimate and avoid fine-grained precision. Never invent precision or treat elapsed time, commits, tool calls, or model attempts as completion. If discovery changes the denominator or invalidates a checkpoint, preserve the prior reported value and explain the revision. Keep outcome metrics (for example, live queue size) separate from work-completion percentages; distinguish an original cohort from new arrivals and a display projection from an authoritative outcome.

## Alignment check

Before selecting the next substantial action, after discovering a new problem, before a release or other major transition, and before each status report, read the objective and current ledger. For the proposed action, identify its work item and the causal path to the completion condition. If it has no path, defer it. If it is a newly discovered blocker, record the evidence, affected group, proposed resolution, and the condition for returning to the original work. Do not split the main objective into a separate goal or silently broaden scope. User steering may change the objective; record the change and its effect on existing items.

Do not substitute activity for outcome. Track the overall objective's current status and its decisive acceptance evidence separately from completed work items. If work advances but the outcome metric does not, say so plainly and investigate the gap within scope. Recheck mutable external state before claiming that a prior snapshot still applies.

## Checkpoints and reports

Update the ledger when an item's state or evidence changes, when a blocker appears or clears, and before a handoff or context compaction. Record exact next action and sufficient evidence for another session to resume. Keep a short event history; avoid duplicating long logs or sensitive material.

An explicit `$goal-progress-guard status` request uses this same skill and the existing ledger; `status` is a request mode, not a registered slash command. It is read-only. Show the objective and measured outcome, counts by state, open or blocked items with stable IDs and previous -> current progress, changes since the last report, new arrivals, and the next action. Summarize older completed items by count. For `$goal-progress-guard status all`, show every item in stable ledger order, including completed items. For `status <ID>`, show that item's evidence, blocker, and next action. If no ledger can be identified for the current task, say so rather than guessing from another chat or project.

For a scheduled or otherwise requested status slice, use the user's specified columns, order, history visibility, and cadence. Otherwise use the compact `status` view. State when the underlying evidence was last checked. Keep completion percentages separate from outcome metrics, preserve the previous reported value, and never claim an unchanged value is progress. When the full list grows, compact only the report if the user has not requested every row; retain every item and its evidence in the current ledger register. End with one line stating whether current work is aligned with the objective and any deviation being corrected.

Use the user's requested reporting cadence only through an available scheduling mechanism or active conversation; this skill does not itself schedule messages or keep working between turns. Before creating or changing a recurring schedule, check for an existing one for that chat and preserve the user's notification and report-format preferences. Do not create a native Goal unless the user explicitly requests one.
