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
folder where it can stay (`<commit>` is the first 7 characters of the commit, as in the tarball name), for example:

```sh
mkdir -p ~/.local/opt/paseo-rooms/<version>-<commit>
tar -xzf paseo-rooms-<version>-<commit>.tar.gz -C ~/.local/opt/paseo-rooms/<version>-<commit>
# the plugin folder is now ~/.local/opt/paseo-rooms/<version>-<commit>/paseo-rooms
```

## 2. Before you install

1. **Versions.** `paseo --version` shows 0.21.4 or newer. `node --version` shows v22 or newer.
2. **The plugin switch.** Check `pluginsEnabled` with `paseo daemon config get pluginsEnabled` (seen in Paseo
   0.22.4), or find the daemon's `home` in the `home` field of `paseo daemon status --json` (usually `~/.paseo`)
   and read the root field `pluginsEnabled` in `<home>/config.json`. A missing field means `false`. This one
   switch applies to **every** plugin of this daemon.
3. **The storage folder.** `PASEO_ROOMS_HOME` in the daemon's environment, by default
   `~/.local/share/paseo-rooms/`. If it exists already:
   - it is owned by the daemon's user and has mode `0700` (`stat -c '%a %U' <folder>`);
   - no part of its path is a link (`readlink -f <folder>` prints the same path);
   - no other daemon uses it. Two daemons on one host each need their own `PASEO_ROOMS_HOME`.

   Otherwise the plugin refuses to start and creates nothing. On Linux, for a new empty storage or a protected
   storage, the plugin also refuses to start if a folder above the storage is writable by group or others, contains
   `.git`, sits in a public temporary folder (such as `/tmp`), uses a link, or belongs to another user than you or
   root, if the account home folder is behind a link, if
   `PASEO_HOME`, `PASEO_ROOMS_HOME`, or `AC_COWORK_SHARE_DIR` is relative or empty, or if `AC_COWORK_URL` names
   another room server (an existing storage without protection starts as before). In Paseo 0.22.4, a folder install
   or a plugin installed while plugins were off and switched on later stays listed in `paseo plugin ls` with `STATUS`
   `failed` and `paseo plugin logs paseo-rooms` (and `ERROR`) gives the reason; an install from a Git commit ends
   with the reason and leaves the plugin out (`paseo plugin ls` does not list it). If the folder does not exist and
   all checks pass, the plugin creates it.

## 3. Install

```sh
paseo plugin install ~/.local/opt/paseo-rooms/<version>-<commit>/paseo-rooms
```

Use the absolute path of the plugin folder. If `pluginsEnabled` was off, `paseo plugin ls` lists `paseo-rooms`
with `STATUS` `disabled` and no code of it ran. Turn the switch on (this applies to **every** plugin of this daemon):

1. Run `paseo daemon config set pluginsEnabled true` (saves and reloads; seen in Paseo 0.22.4).
2. On an older Paseo without that command, set the root field `"pluginsEnabled": true` in `<home>/config.json`
   (where `<home>` is the `home` field of `paseo daemon status --json`; keep the rest of the file), then run
   `paseo reload --json` and check that `appliedPaths` contains `pluginsEnabled`.

Either way Paseo may also list `plugins.paseo-rooms.…` under `restartRequiredPaths` or print a restart command:
no restart is needed for this switch.

Then check:

```sh
paseo plugin ls                                     # paseo-rooms: STATUS running, ENABLED yes, REQUIRED no
paseo plugin logs paseo-rooms                       # "started, saved seats: <n>"
~/.local/share/paseo-rooms/runtime/rooms.mjs status # under PASEO_ROOMS_HOME, if you set it
```

Below, `rooms.mjs` means `~/.local/share/paseo-rooms/runtime/rooms.mjs` (or under `PASEO_ROOMS_HOME`).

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
   paseo plugin ls                                  # paseo-rooms: STATUS disabled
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

4. **Optional: delete everything for good.** Only if no seat shall come back. Follow this order:
   1. While the plugin still runs, run `rooms.mjs disconnect <agent>` for each connected agent (repeat until
      `rooms.mjs status` no longer shows `disconnecting`): this deletes its credential, and the room still lists
      the agent as a member.
   2. Remove the plugin as in steps 1–2 above (`paseo plugin disable` and `paseo plugin remove`).
   3. Delete `~/.local/share/paseo-rooms/` (or `PASEO_ROOMS_HOME`), this storage's Linux tie record
      `~/.8hats-packages/paseo-rooms-records/ties/<sha256>` (only Linux has it; it holds Paseo home, server ID,
      storage, and share folder), and `~/.local/state/incidents/v1/producers/paseo-rooms/<server id>`. Find that
      one tie record file name with `printf '%s' "$(realpath -ms ~/.local/share/paseo-rooms)" | sha256sum`
      (replace the path with `PASEO_ROOMS_HOME` if set; the file name is the 64 characters before `  -`). **Never delete the tie record
      of a storage that is still used.** This cannot be undone: each agent then needs a new invitation link.

5. **The plugin switch.** Run `paseo daemon config set pluginsEnabled false` (or on an older Paseo without that
   command, set `"pluginsEnabled": false` in `<home>/config.json` and run `paseo reload --json`) only if
   `paseo plugin ls` shows no other plugin. This switch applies to **every** plugin of this daemon.
