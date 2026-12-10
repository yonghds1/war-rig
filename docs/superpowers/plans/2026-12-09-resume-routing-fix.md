# Resume routing and feedback fix

Implemented architecture:

- `src/input/router.ts`: parse `/resume [id]` as local intent, reject excess arguments without consuming staged attachments.
- `src/host/commands.ts`: dispatch resume through an injected callback, shared by Console/TUI; never submit it to an Agent.
- `src/host/session-resume.ts`: UI-independent selection controller, current/loading/busy/draft/workspace checks, Console ID listing and TUI picker adapters.
- `src/core/sessions.ts`: validate bindings, skip malformed JSON, discover/deduplicate explicitly marked legacy bindings, copy selected legacy binding to a fresh local UUID without overwriting the shared source.
- `src/cli/resume.ts`: reuse discovery/import/labels for standalone CLI.
- `src/cli/start.ts`: wiring only; remove TUI-specific command interception and inline session selection logic. Runtime state is the busy source because the command handler's own promise is tracked.

Tests cover exact command parsing, attachment retention, no Agent submission, current/loading/busy/draft/unknown selection feedback, legacy preservation/import/deduplication, malformed binding rejection, and existing PTY restore behavior. Real provider history support remains unchanged: Claude does not display history; Codex history reads are separate from continuation.
