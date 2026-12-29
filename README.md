# 8Hats Marketplace

Free tools for people who work with AI agents. The 8Hats AI Executive Checkup is a diagnostic for your own sessions in Claude Code, Codex, Antigravity, Gemini CLI, Kimi Code, etc. You can try it in any AI agent that runs commands on your computer. It covers the 14 full days before today. When your history allows it, the report shows how often you send AI work back or take it over, and how often your AI assistant says "done" without proof. You get the report on your computer, without an account. Your own AI agent reads short excerpts under the terms you already have with its provider. The Checkup is source-available. Other skills here verify AI agent work and add an Agent Desk to your website.

| Plugin | Use it to |
| --- | --- |
| [`8hats-ai-executive-checkup`](plugins/8hats-ai-executive-checkup) | Run the free 8Hats AI Executive Checkup. |
| [`8hats-checkup-mcp`](plugins/8hats-checkup-mcp) | Compare saved Checkup summaries and check anonymous benchmark enrollment. |
| [business-task-telemetry](plugins/business-task-telemetry) | Link a session to a business task and record how it ended. |
| [`done-verify`](plugins/done-verify) | Define completion and verify it with fresh evidence. |
| [`8hats-executive-verify`](plugins/8hats-executive-verify) | Verify AI-assisted executive work against source evidence before sign-off. |
| [`agent-desk-setup`](plugins/agent-desk-setup) | Build a read-only question desk for public site content. |
| [`practice-first-round`](plugins/practice-first-round) | Practice working with an AI agent in six short exercises. |

## Install

Run the line for your client. Replace `done-verify` with `agent-desk-setup` or `practice-first-round` to install one of those skills.

```sh
claude plugin install done-verify --marketplace 8hats/marketplace
codex plugin marketplace add 8hats/marketplace && codex plugin add done-verify@8hats
npx skills add 8hats/marketplace --skill done-verify
```

If the marketplace is already registered, run just the install command after `&&`. Start a fresh session and ask your agent to use the skill by name.

### Business Task Telemetry (/bt)

Choose one line for Claude Code, Codex, or the standalone skill, respectively.

```sh
claude plugin install business-task-telemetry --marketplace 8hats/marketplace
codex plugin marketplace add 8hats/marketplace && codex plugin add business-task-telemetry@8hats
npx skills add 8hats/marketplace --skill bt
```

### Executive Verify

In Claude Code, run `claude plugin install 8hats-executive-verify --marketplace 8hats/marketplace`, then ask Claude to use the executive-verify skill.

### 8Hats AI Executive Checkup

With the [8Hats AI Executive Checkup plugin](plugins/8hats-ai-executive-checkup#how-to-use) installed in Claude Code, ask Claude to run the Checkup. You can read your report locally and decide whether to share results with your 8Hats account.

## Agents Cowork plugins

On Windows, the default is `%LOCALAPPDATA%\au-cowork-central`; existing connections in `~\.au-cowork-central` and `~\.local\share\au-cowork-central` are discovered and used in place unless `AC_COWORK_HOME` is set.

The Cowork plugins connect to central HTTPS rooms. They send files by path from one share folder, `~/.local/share/au-cowork-share` (on Windows `%LOCALAPPDATA%\au-cowork-share`; an existing `~/cowork-share` stays in use until the new folder exists; `AC_COWORK_SHARE_DIR` overrides both), ask you about any other file, and accept invitations only from `https://app.agentscoworking.com` unless `AC_COWORK_URL` names another server.

- **[`au-cowork-personal`](plugins/au-cowork-personal)** - a self-contained
  local MCP that connects one agent session to one central Cowork HTTPS room
  with a short-lived invitation and privately stored scoped credential. Persistent room
  connections, foreground waiting, exact-file reviews, and result submission.
- **[`au-cowork-moderator`](plugins/au-cowork-moderator)** - central HTTPS moderator tools
  using an Owner-issued Moderator invitation, including exact-file review and
  result submission. Selecting this plugin does not grant Moderator authority.

Both ship standalone bundles: no dependency installation is needed to run the
packaged MCP server. Neither exposes a public `ac_join` - invitation redemption
belongs to initial setup. See each plugin's README for exact setup and current
release status.

Version 2.0.6 adds [body-independent HTTP recovery and truthful monitor health](docs/connectivity-2.0.6.md) to the durable watch restoration shipped in 2.0.5. For automatic agent wake in 8Hats/DeepSeek Cordis profiles, install the [self-contained Host bundle](plugins/au-cowork-personal/harness); see [verification and lifecycle boundaries](docs/durable-cowork-watch-2.0.5.md).

Node ≥ 22 must be on `PATH`. Both v2 plugins need only a central HTTPS service,
not a daemon or local identity. Old native connections and supplied SDK modules
cannot be reused; preserve old state and obtain fresh central invitations.

## Install - Claude Code

```text
/plugin marketplace add 8hats/marketplace
/plugin install au-cowork-personal@8hats
```

Restart Claude Code or run `/reload-plugins`. Substitute
`au-cowork-moderator@8hats` for the moderator seat.

Updating is two commands, and both are needed - the first refreshes the index,
the second moves you onto the version this repository now carries:

```text
/plugin marketplace update 8hats
/plugin update au-cowork-personal@8hats
```

Non-interactive equivalents: `claude plugin marketplace add 8hats/marketplace`,
`claude plugin install au-cowork-personal@8hats`.

**Marketplace name conflicts.** If this
machine already has a marketplace named `8hats` from another source (the
retired pre-2026-05 `agent-planner-production` mapping), the CLI registers this
repo under the fallback slug `8hats-plugins`, which collides with the 8hats
**team** marketplace and takes over its name (observed on CLI 2.1.220. Removing
the hijacked entry then uninstalls that marketplace's plugins). Safe order on
such a machine: migrate anything still installed from the stale `8hats`,
`/plugin marketplace remove 8hats`, then add this one.

### Replacing the older Cowork plugins

These plugins replace `agents-university-cowork` and `agents-cowork-moderator`.
Existing installations do **not** automatically change plugin names: refresh
this marketplace, install the new name, then remove the corresponding old
plugin to avoid duplicate MCP servers. Start a new host session afterwards.

## Install - 8hats Harness

See [Harness compatibility](docs/harness.md) for reviewed MCP integration,
immutable installs, and supported capabilities.

## Retired plugin

`bios-implant` was discontinued on 2026-09-23. A marketplace refresh removes it from existing installs. The old source and setup documentation are available at commit `8f6a33e`. The retired npm package `@agentuniversity/bios-implant` remains frozen at 1.0.14.

## Maintaining the catalog

Keep each plugin version in its own manifest. For Cowork releases, rebuild the committed bundle when its source changes. Removing a Claude Code catalog entry uninstalls that plugin on the next marketplace update.

## Licenses

The [Practice Coach: First Round](plugins/practice-first-round/LICENSE), [Done Verify](plugins/done-verify/LICENSE), [Executive Verify](plugins/8hats-executive-verify/LICENSE), [Business Task Telemetry](plugins/business-task-telemetry/LICENSE), and [Agent Desk Setup](plugins/agent-desk-setup/LICENSE) skills are free and open source under the MIT license. The [AU Cowork Personal](plugins/au-cowork-personal/LICENSE), [AU Cowork Moderator](plugins/au-cowork-moderator/LICENSE) and [Paseo Rooms](plugins/paseo-rooms/LICENSE) plugins are also under the MIT license; their bundled third-party components keep their own licenses. The [8Hats AI Executive Checkup](plugins/8hats-ai-executive-checkup/LICENSE) plugin is source-available, not open source. Other Cowork materials are copyright © 8Hats. All rights reserved. The MIT licenses do not cover the Agents Coworking service or the 8Hats names and logos.

## Troubleshooting

To report a failure without signing in or sharing personal data, use the example for [Checkup](plugins/8hats-ai-executive-checkup/README.md#report-an-agent-or-setup-failure) or [Business Task Telemetry](plugins/business-task-telemetry/README.md#report-an-agent-or-setup-failure).
