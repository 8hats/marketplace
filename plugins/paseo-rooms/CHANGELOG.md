# Changes in Paseo Rooms

## 0.4.1

Only the Cabinet edition changes. The ordinary plugin works as in 0.4.0.

- Paseo may now be installed in any folder outside your home, for example `/opt/tools`. Only root may be able to change the CLI, the running plugin worker and every folder above them. Until now only `/usr/lib` and `/usr/local/lib` were accepted.
- The same holds for Codex as the sandbox that reads a file for an agent. It must be the running program, a native program named `codex`, outside your home and outside a Git repository. Until now only `/usr/bin/codex` and `/usr/local/bin/codex` were accepted.
- Still refused: a program that another user can write or replace, one behind a link, and a Codex in your home.
- Node outside your home must still be `/usr/bin/node` or `/usr/local/bin/node`.
