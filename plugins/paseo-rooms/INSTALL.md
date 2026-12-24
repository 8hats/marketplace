# Paseo Rooms: install and roll back

For the operator of one Paseo daemon on Linux. You need Paseo 0.21.4 or newer and Node 22 or newer.
Plugins run unsandboxed on the daemon host, with the files, processes and network of its user.

> **Never mark `paseo-rooms` as required.** Do not run `paseo plugin require paseo-rooms`. If a required
> plugin fails, the daemon stops with it. If you find it required, run `paseo plugin unrequire paseo-rooms`.

A release is one folder with these files:

| File | Content |
| --- | --- |
| `paseo-rooms/` | The plugin folder, ready to install. |
| `paseo-rooms-<version>-<commit>.tar.gz` | The same folder as a tarball. |
| `MANIFEST.json` | Plugin id, version, full Git commit, requirements, connector and contract pins, and the sha256 and size of every file. |
| `SHA256SUMS` | The sha256 of every file, in the format of `sha256sum`. |

If nobody gave you a release folder, build it from this repository. It needs Git, Node and GNU tar, and no npm packages:

```sh
git clone https://github.com/8hats/marketplace.git
cd marketplace
git checkout <commit>                        # the commit you were told to install
node plugins/paseo-rooms/scripts/package-release.mjs --out <new folder outside the clone>
```

That new folder is the release folder.

## 1. Check the release

```sh
cd <release folder>
sha256sum --check --strict SHA256SUMS        # every line must say OK
node -e 'const m = require("./MANIFEST.json"); console.log(m.plugin_id, m.version, m.git_commit, m.paseo_requirement, m.node_requirement, m.connector_pin_sha256, m.contract_version)'
```

- `plugin_id` must be `paseo-rooms`, and `git_commit` must be the commit you were told to install.
- Do not install a release whose sums or manifest do not match. Ask for a new one.

Paseo runs a plugin installed from a folder **from that folder**. It does not copy it. So put the plugin
folder where it can stay, for example:

```sh
mkdir -p ~/.local/opt/paseo-rooms/<version>-<commit>
tar -xzf paseo-rooms-<version>-<commit>.tar.gz -C ~/.local/opt/paseo-rooms/<version>-<commit>
# the plugin folder is now ~/.local/opt/paseo-rooms/<version>-<commit>/paseo-rooms
```

## 2. Before you install

1. **Versions.** `paseo --version` shows 0.21.4 or newer. `node --version` shows v22 or newer.
2. **The plugin switch.** `paseo daemon status --json` names the daemon's `home`, usually `~/.paseo`.
   Read the root field `pluginsEnabled` in `<home>/config.json`. A missing field means `false`. This one
   switch applies to **every** plugin of this daemon.
3. **The storage folder.** `PASEO_ROOMS_HOME` in the daemon's environment, by default
   `~/.local/share/paseo-rooms/`. If it exists already:
   - it is owned by the daemon's user and has mode `0700` (`stat -c '%a %U' <folder>`);
   - no part of its path is a link (`readlink -f <folder>` prints the same path);
   - no other daemon uses it. Two daemons on one host each need their own `PASEO_ROOMS_HOME`.

   Otherwise the plugin refuses to start and creates nothing. If it does not exist, the plugin creates it.

## 3. Install

```sh
paseo plugin install ~/.local/opt/paseo-rooms/<version>-<commit>/paseo-rooms
```

Use the absolute path of the plugin folder. If `pluginsEnabled` was off, the plugin is listed as
`disabled` and no code of it ran. Turn the switch on:

1. Set the root field `"pluginsEnabled": true` in `<home>/config.json`. Keep the rest of the file.
2. Run `paseo reload --json` and check that `appliedPaths` contains `pluginsEnabled`.

Then check:

```sh
paseo plugin ls                                     # paseo-rooms: enabled, running; not required
paseo plugin logs paseo-rooms                       # "started, saved seats: <n>"
~/.local/share/paseo-rooms/runtime/rooms.mjs status # under PASEO_ROOMS_HOME, if you set it
```

The health file `~/.local/state/incidents/v1/producers/paseo-rooms/<server id>/health.json` has
`"state": "active"`. The server id is in `<home>/server-id`. The README explains how to connect agents.

## 4. Update

`paseo plugin install` refuses a plugin that is already there, and `paseo plugin reload` starts the old folder again. So
check and unpack the new release as in part 1, into a folder of its own, and then:

```sh
paseo plugin disable paseo-rooms
paseo plugin remove paseo-rooms
paseo plugin install ~/.local/opt/paseo-rooms/<new version>-<commit>/paseo-rooms
```

Paseo itself keeps running. The connections stay, and nobody needs a new invitation. Until the new version runs, the room
tools of the agents answer with an error; messages wait in the room. Check the result as in part 3. Keep the folder of the
earlier version: to go back, do the same with that folder.

## 5. Roll back or uninstall

1. **Stop it.**

   ```sh
   paseo plugin disable paseo-rooms
   paseo plugin ls                                  # paseo-rooms: disabled
   ```

   The health file now has `"state": "retired"`, and no `*.lease` file is left below
   `<storage>/seats/`. If the plugin was not running at that moment (a crash, a stopped daemon), the
   health file stays `active`: delete the folder `~/.local/state/incidents/v1/producers/paseo-rooms/<server id>` yourself.

2. **Remove it.**

   ```sh
   paseo plugin remove paseo-rooms
   paseo plugin ls                                  # paseo-rooms is gone
   paseo ls                                         # the daemon still answers
   ```

   Paseo keeps the plugin folder that you installed from. Delete it when you no longer need it.

3. **What stays.** The storage folder `~/.local/share/paseo-rooms/` (or `PASEO_ROOMS_HOME`) is kept:
   `bindings.json`, the seat stores in `seats/` with their credentials, the shims' grants and the
   handover lists. The agents stay members of their rooms. When you install the same or another release
   again, every saved seat opens and polls again, **without a new invitation**. To go back to an earlier
   release, remove this one and install the plugin folder of the earlier one.

4. **Optional: delete everything for good.** Only if no seat shall come back. While the plugin still
   runs, run `rooms.mjs disconnect <agent>` for each connected agent: this deletes its credential, and the
   room still lists the agent as a member. Then remove the plugin as above and delete
   `~/.local/share/paseo-rooms/` (or `PASEO_ROOMS_HOME`) and
   `~/.local/state/incidents/v1/producers/paseo-rooms/<server id>`. This cannot be undone: each agent
   then needs a new invitation link.

5. **The plugin switch.** Set `pluginsEnabled` back to `false` (then `paseo reload --json`) only if
   `paseo plugin ls` shows no other plugin. The switch stops every plugin of the daemon.
