# TUI local turn cancellation and retrieve-to-edit

Status: first version implemented; real-provider/manual acceptance remains separate. Scope is local TUI turns only. No provider history rollback, file rollback, channel message recall, or automatic termination of already accepted background tasks.

## Observed gaps

- `Runtime.interrupt()` aborts `execution.controller`, not the local main turn.
- `enqueue()` serializes using workspace keys; submissions have no durable UI-to-runtime cancellation correlation.
- The reply UUID is created after queueing, too late to cancel queued input.
- App Server cancellation sends `turn/interrupt` and immediately releases its listener. A subsequent turn can race the still-running provider turn.
- `createSubmit()` treats cancellation as generic failure. TUI text/attachment recovery cannot safely be derived from rendered message strings.

## Protocol

Allocate `submissionId` before enqueueing. Keep it distinct from provider `threadId`/`turnId`, reply UUID and background `taskId`.

Local scope is `{ workspace, localSession, chat }`. A cancellation target adds `submissionId`; it never means "whatever task is globally running".

`cancelLocalTurn(target)` returns `requested | already_terminal | not_found`. Events report `queued | running | cancelling | completed | cancelled | failed`, keyed by scope and submission ID. Idempotent cancellation; exactly one terminal transition. UI only says "stopped" after cancellation is reconciled. Late deltas and completions cannot overwrite a terminal cancellation.

Queued cancellation skips provider submission. Running cancellation combines its own AbortController with shutdown and timeout signals. Cancelling does not cancel unrelated queued submissions. Probe, planning, channel turns and accepted background executions are excluded.

Provider cancellation: Codex sends `turn/interrupt` for the exact thread/turn, waits for provider terminal acknowledgement, and prevents session reuse during reconciliation. If reconciliation times out, quarantine/close that App Server instance before another turn; report interruption as unconfirmed, never claim tool side effects were rolled back. Early cancellation before turn/start returns must interrupt the returned ID. CLI fallback aborts its process tree and waits for exit. Cancellation must not trigger provider fallback, automatic retry, failure follow-up or generic "main session failed" output.

Preserve provider thread binding on cancellation once created so partial turns do not accidentally start a fresh thread on the next submission.

## Retrieve-to-edit

Retain a bounded in-memory local submission history per workspace/local session. Records contain original text, attachment descriptors and submission ID, not rendered tags. Do not persist attachment buffers or terminal input in history logs. Limit retained binary size and explain when an old attachment cannot be restored; never silently drop it.

Command palette action: "取回最近消息并编辑". If the target is active/queued, request targeted cancellation and await terminal reconciliation. Never retrieve a newer channel notification or an Agent follow-up. Preserve original timeline entries and provider context; mark the original local message as retrieved. This is copy-to-draft, not recall/rollback.

Refuse recovery while a draft or staged attachments exist; do not overwrite or auto-send. Revalidate workspace/session and draft revision after asynchronous cancellation before restoring. Snapshot the attachment list before `interpret()` drains staged attachments. A resent edited message gets a new submission ID.

First version uses explicit palette retrieval. Up-arrow history browsing is deferred because the current editor uses Up/Down for multiline caret movement.

## Key precedence

1. Sandbox terminal focus: existing terminal routing unchanged (Ctrl+C goes to Shell; Ctrl+] returns).
2. Open menu: Esc closes the menu.
3. Selection: Esc clears selection; Ctrl+C copies it.
4. Local active turn: Esc or unselected Ctrl+C requests cancellation once; repeated input is idempotent.
5. Idle: no task cancellation and no draft clearing.

Footer distinguishes responding/cancelling/stopped. Background task stopping remains an explicit command targeting workspace + task ID; preserve existing Agent stop behavior and do not reuse the local turn cancel action for it.

## Implementation batches

### 1. Correlation and cancellation protocol

- [ ] `src/runtime/types.ts`, `src/host/events.ts`: submission identity, scope, lifecycle events.
- [ ] `src/host/lifecycle.ts`: allocate/carry submission ID, suppress expected cancellation failure reporting.
- [ ] `src/runtime/runtime.ts`: queued/active cancellation registry, scoped cancel API, composed signals, terminal event cleanup; separate execution stopping.
- [ ] Tests: before enqueue completion, queued cancel, active cancel, repeated cancel, completed target, local/channel isolation, different workspace, accepted background execution unaffected.

### 2. Backend reconciliation

- [ ] `src/agents/codex-app-server.ts`: interruption acknowledgement, early turn-start race, reuse barrier/quarantine timeout.
- [ ] `src/agents/runtime.ts` and underlying process launcher: verify fallback process-tree exit and cancellation classification.
- [ ] `src/runtime/reply.ts`: preserve partial reply with cancellation cause; no duplicate abort/complete or late deltas.
- [ ] Save known thread binding on interruption; test subsequent message resumes correct thread.
- [ ] Tests with fake App Server: delayed acknowledgement, interrupt failure/timeout, late delta, late completion, start response after cancellation; fake CLI must exit before next turn.

### 3. TUI stop UX

- [ ] `src/cli/start.ts`: wire scoped local cancellation instead of `runtime.interrupt()`.
- [ ] `src/ui/tui/index.ts`: lifecycle projection, key precedence, cancelling/stopped state, no focus stealing.
- [ ] PTY tests: Esc/menu/selection precedence, Ctrl+C copy, Shell Ctrl+C isolation, idle keys preserve draft, task survives local stop.

### 4. Retrieve-to-edit

- [ ] New focused input-history module: bounded scoped records, attachment memory budget, immutable snapshots.
- [ ] Capture accepted local user messages only; explicit palette action restores original text/attachments after safe cancellation.
- [ ] Stable timeline message IDs support retrieved labels without parsing display text.
- [ ] Tests: Unicode/multiline text, image-only messages, attachment retention limit, existing draft, workspace switch during await, resubmission gets new ID, no auto-send.

### 5. Documentation and acceptance

- [ ] Update usage help and key hints; explicitly state model context and already executed tool side effects are retained.
- [ ] Build, targeted cancellation/history tests, existing TUI PTY tests, full `npm test`, `git diff --check`.
- [ ] Real Codex stop/resume smoke test separately; mock success does not substitute for real provider acceptance.

## Acceptance examples

Good: stop a local reply, retain its partial text, keep an already accepted developer task running; next input resumes the same provider thread.

Base: retrieve an idle recent local message into an empty draft, edit and explicitly resend; original timeline/provider history remains.

Bad: Esc while a menu is open cancels generation; Ctrl+C in Shell cancels an Agent; cancelling a local turn stops a channel turn; retrieval overwrites a draft; backend interruption timeout is displayed as confirmed stopped. All must be covered by negative tests.

## First-version delivery

Implemented local submission correlation, scoped/idempotent queued and running cancellation, App Server interrupt acknowledgement with connection quarantine, CLI fallback process-group termination on POSIX, interrupted-thread binding preservation, tool-call cancellation gates, and TUI Esc/Ctrl+C routing. Added explicit retrieve-to-edit with 30-entry/30-MiB input snapshots, existing-draft checks, workspace and edit-revision guards. No automatic recall or rollback.

Validation includes deterministic Runtime isolation, App Server late-ID/late-delta/timeout tests, fallback abort, history bounds and TUI key precedence; existing PTY tests are included in the full suite. Real Codex service stop/resume has not been run. First-version limitations: original user entries are preserved with a separate retrieval notice rather than in-place relabeling; history is process-local; Windows process-tree termination is limited to the child process; attachment mutation while cancellation is pending is guarded by current attachment presence, not a separate attachment revision.
