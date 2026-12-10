# Workspace routing and lifecycle migration

## Ownership and identity

| Identity | Owner | Lifetime and use |
| --- | --- | --- |
| Workspace name | Workspace registry | Persistent configuration key. `rig workspace use` sets the default for new conversations. |
| Conversation reference | Host ingress | Either a local terminal session or a channel ID paired with the channel conversation ID. Runtime stores its workspace selection in memory. |
| Turn ID | Runtime | Created when a turn is accepted. Captures workspace, conversation reference, and reply destination for its entire lifetime. |
| Operation ID | Lifecycle producer | One per attempt. An operation captures workspace, kind, and any notification destination when accepted. A retry gets a new ID. |
| Task ID | Runtime scheduler | Identifies a development task in its workspace and remains stable through task updates and completion. |

## 1. Route and prepare by workspace

- Add a discriminated internal conversation reference in the host contracts. Resolve it at CLI or channel ingress. Update `/ws`, `/status`, and local host command resolution together. Add the conversation reference to `workspace.changed` and scope terminal selection updates to its local session.
- Capture routing before asynchronous attachment handling and queueing. Audit workspace-based session storage and persistent Codex reuse. Scope interactive continuation and serialization to the workspace and conversation pair so separate conversations cannot resume each other's threads. Give legacy workspace-only thread records a documented migration policy. Proposed policy is to leave them intact and start a fresh thread for an explicitly scoped conversation.
- Store preparation promises and errors per workspace. Check the target after a switch and reuse its active preparation. Use the existing automatic preparation flow for configured, stopped sandboxes. Project late results onto the workspace that produced them and preserve the original destination for already accepted work.
- Preserve drafts, caret, attachments, and reading position per workspace. Capture the attachment destination before asynchronous clipboard reads. Submission uses one captured workspace for both draft and attachments.
- Introduce cancellation by conversation and active turn ID. Feed its abort signal into both App Server and fallback execution. Report the terminal outcome through the reply lifecycle. `Ctrl+C` copies a valid selection or cancels the visible local turn. Background stop commands identify a workspace and task explicitly.

## 2. Migrate operation producers and consumers together

- Extend `operation.state` by operation kind with typed phases and terminal outcomes. Each producer emits ordered updates and exactly one terminal result per accepted attempt. Make terminal updates absorbing in projections. Keep facts such as preview URLs and failure details structured.
- Migrate sandbox startup together with its channel subscriber. Remove the `setStage` path once the structured subscriber owns the same notifications. Extend task-stage display using the existing task ID and keep one authoritative producer for terminal task outcomes.
- TUI updates one row or card per operation. Count distinct unread messages and operations. Interactive CLI and channel progress use delayed, rate-limited notifications, independent of reply text. Preserve standalone command output and exit codes. Keep detailed logs correlated by operation ID.
- Preserve the public Channel SDK and reply streaming protocol. The channel adapter calls existing delivery methods. Persist terminal task notices through the existing outbox and serialize their delivery behind any in-flight progress for that operation.

## 3. Evolve task scheduling

First expose the workspace and task ID that occupies the current execution slot. Then introduce one execution slot per workspace with a global concurrency limit. Define admission, queueing, cancellation, and terminal delivery before enabling parallel execution.

## Acceptance

- A channel conversation in workspace A stays there when the terminal switches to B. A queued turn and its result retain their original route. Conversation IDs shared by different channels resolve independently.
- A rapid A → B → A sequence preserves both drafts and attachments. A delayed status response or clipboard result reaches its originating workspace. Concurrent preparation requests for the same workspace share one promise.
- Cancel a local reply during streaming while a background task and a channel reply continue. Exercise both App Server and fallback, checking terminal events and draft preservation.
- Simulate fast startup, delayed startup, retries, failure, reconnect, and terminal arrival during an in-flight progress send. Verify one terminal delivery, distinct operation cards, stable unread counts, and uninterrupted assistant streaming.
- Run build, routing and reply integration tests, the TUI PTY suite, progress/outbox tests, and `git diff --check` after each migration batch.
