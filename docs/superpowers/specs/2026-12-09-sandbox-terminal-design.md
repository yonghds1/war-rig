# Sandbox terminal protocol

## Scope

One shared Docker exec target resolver, two presentation adapters: native CLI attachment and an embedded TUI terminal tab. Shell access is independent of model authentication. No new MCP tools, daemon, tmux, or persisted terminal sessions.

## CLI contract

`rig workspace shell [name] [--start] [--shell executable]`. Requires interactive stdin/stdout. Default attaches only; `--start` explicitly permits existing `prepare()` behavior, never automatic removal/recreation. Default launches interactive Bash when available, otherwise interactive sh. Explicit shell is passed as an argv element, not interpolated. Container default user and HOME are retained, working directory is `/workspace`, TERM is `xterm-256color`. Exit code is preserved. CLI uses inherited stdio and does not load the native PTY dependency.

## Target and security

Resolve the registered workspace, active sandbox, protected paths, real code root, Agent home and authorized read-only credential mounts. Validate actual bind mounts and reject privileged/root containers. Pin the resulting immutable container ID. Image/model freshness does not prevent a safe diagnostic attachment. No host secrets are forwarded. Terminal contents and typed commands are not logged or sent to an Agent.

## Embedded transport

Lazy-load optional node-pty and launch Docker exec with `-it`. The terminal belongs to a workspace and immutable container ID. Expose write, resize, close, data and exit. xterm/headless parses output, including query replies sent back through onData. Limit scrollback to 2000 lines and bound pending output using PTY pause/resume. No child ANSI is written directly to the outer terminal.

## TUI

Top-level Chat / Sandbox terminal tabs. Ctrl+T opens the terminal from chat; Ctrl+] returns to chat. Clicking tab chrome switches views. The chat draft and terminal session survive switching. Terminal focus bypasses chat keybindings; Ctrl+C and Ctrl+Q reach the shell. Paste framing is handled separately so pasted Ctrl+] cannot switch views; bracketed paste follows the inner terminal mode. Mouse reports are not forwarded initially. Arrow sequences follow application-cursor mode. Resize updates emulator and PTY together. Chat events remain in the timeline without stealing focus.

One terminal per workspace. Exited tabs retain their screen and status; Enter reopens, Ctrl+] returns. Container replacement never reconnects an old session or replays input. Rig shutdown closes all sessions; closure requests a targeted process-group hangup for the session, then closes the client PTY. Explicitly detached processes are outside the cleanup guarantee. CLI sessions are separate from TUI sessions; no cross-process singleton claim.

## Validation

Build, parser/target tests, CLI PTY attachment, embedded shell input/query/resize/alternate-buffer tests, existing TUI tests and full test suite. Real container validation is separate. Native PTY unavailable must not break CLI or ordinary TUI startup.
