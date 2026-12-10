# Sandbox terminal implementation

- [x] Shared target validation and Docker exec argv; native CLI shell adapter.
- [x] Lazy embedded PTY session, targeted close and bounded terminal model.
- [x] TUI tabs, focus/input routing, grid renderer and workspace binding.
- [x] CLI help and usage documentation.
- [x] Build, deterministic tests, PTY checks and regression suite.

Validation: TypeScript build passed; full suite 149 passed / 2 skipped before the final focus assertion, which passed in the targeted suite. Real Docker exec verified TTY size 25x88, input/exit, native CLI exit code 7, and embedded close removing its Shell PID. No container restart or project source edits were performed. Full interactive vim/htop manual acceptance remains outstanding.
