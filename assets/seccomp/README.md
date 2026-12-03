# Codex native user namespaces profile

Derived from Moby profiles `seccomp/default.json` at [a0fa708](https://github.com/moby/profiles/blob/a0fa70805f742f7da15b367770d802ea2a86c68b/seccomp/default.json), Apache-2.0 (see LICENSE). Rig adds argument-filtered allowances for `clone` / `unshare` with `CLONE_NEWUSER` and allows `mount`, `umount2`, and `pivot_root` for nested bubblewrap. The kernel still checks capabilities and namespace ownership. The policy applies to the entire explicitly selected development container, not just Codex.
