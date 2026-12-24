# Harness compatibility

`au-cowork-personal` and `au-cowork-moderator` declare `harness.json` schema version 1. Harness reads their existing stdio MCP declarations and starts the bundled Node entrypoint as a separate process. The packages remain compatible with their existing native plugin hosts; no Harness-specific runtime is embedded in either package.

The current AU packages keep connection state beneath the explicitly selected daemon state directory. Their existing storage behavior is unchanged by these compatibility declarations. The Harness release that first adds mandatory Personal Cowork embeds an older reviewed artifact at a pinned revision; merging these declarations does not replace that bundle.

Harness's built-in `plugin marketplace` command installs a full immutable Git commit only after explicit `--trust`. It records package content digests, validates paths, rejects symlinks, and checks the bytes before each launch. Approval grants subprocess execution as the user's OS account; it is not sandbox confinement. Updates require another explicit commit and trust flag. Removal affects subsequent launches and retains files used by running processes.

The schema supports `schemaVersion: 1`, `mcp` (a package-relative JSON path), and optional `skills` (a package-relative directory). Version 1 only accepts Node stdio servers with a single bundled entrypoint and `${CODEX_PLUGIN_ROOT}` working directory. Codex cannot start a server declared that way, so `.codex-plugin/plugin.json` of the two AU packages names its own file, `.codex-plugin/mcp.json`; keep the two in step. Hooks, host installers, remote MCP OAuth, arbitrary commands, and additional manifest fields are rejected. Every plugin in this marketplace carries a declaration.

CI checks these declarations against the shipped manifests on every push; to run it locally: `node --test test/harness-compatibility.test.mjs`. Publish declarations only through the Marketplace release process after Owner approval.
