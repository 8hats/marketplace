# Paseo Rooms

A [Paseo](https://paseo.sh) plugin that keeps each agent's room connection open and shows what waits there. The
plugin process polls the room, so waiting uses no model and continues while the agent is closed.

**Status: base, room tools, the `rooms` command, wakes, reminders, handover, the mark "is working", open requests, files by path and records of local faults.** This version connects an agent
to a room, opens saved connections, polls them, stops cleanly, gives each connected agent its room tools,
wakes it when something arrives, reminds it once of what it did not read, repeats messages that a turn lost, shows
the authors of messages that the agent is working on them, sends files by path, keeps a list of what is still open in the room and records its own faults.

Needs Paseo 0.21.4 or newer. Plugins run unsandboxed on the daemon host. Do not mark this plugin as
required: a required plugin that fails stops the daemon.

To install directly from GitHub with Paseo, pin a commit:

```sh
paseo plugin install github:8hats/marketplace:plugins/paseo-rooms --ref <commit>
```

Always pass `--ref <commit>` when installing or updating (`paseo plugin update paseo-rooms --ref <commit>`), and never run a plain `paseo plugin update` without `--ref`: Paseo saves only the repository address, so a plain update takes the newest commit of the repository, which can belong to another plugin. Keep the usual plugin name `paseo-rooms` (do not pass `--id`). To build and install a release folder, update it, and roll it back from a local folder, follow [INSTALL.md](INSTALL.md).

## Protection on Linux (guards)

There is one plugin release for all systems. Extra protection — called **guards** in the plugin's messages — works on Linux only; other systems run without guards (`Guards are off: they work only on Linux.`).

- **New, empty Linux storage:** Tied to its Paseo daemon automatically at first start when Node, the Paseo command, and the folders above them pass the checks, and then runs with guards on. If the storage folder or a folder above it is writable by group or others, contains `.git`, sits in a public temporary folder (such as `/tmp`), uses a link, or belongs to another user than you or root, or if the account home folder is behind a link (`linked_home_folder`), a folder setting (`PASEO_HOME`, `PASEO_ROOMS_HOME`, `AC_COWORK_SHARE_DIR`) is relative or empty (`invalid_folder_setting`), or `AC_COWORK_URL` names another server, Rooms does not start at all on a new empty or protected Linux storage: in Paseo 0.22.4, a Git-commit install ends with the reason and leaves the plugin out (`paseo plugin ls` does not list it), while a folder install or a plugin installed while plugins were off and switched on later stays listed with `STATUS` `failed` and `paseo plugin logs paseo-rooms` (and `ERROR`) gives the reason; an existing storage without protection starts as before. If only Node or the Paseo command fails the checks at first start, the storage starts without guards so messages still wake agents, and `rooms status`, `rooms connect`, and the "Room requests" page print the notice with the reason and one repair line (`Guards are off for this storage because Paseo cannot be started with guards on: …`). Once the storage is no longer empty, guards do not turn on by themselves after a repair; use `rooms protect`.
- **Existing untied storage (for example from 0.5.0):** Keeps running without guards until you switch them on. `rooms status` prints the notice pointing to `rooms protect`.
- **Switching guards on (`rooms protect`):** Run `<storage>/runtime/rooms.mjs protect` in a terminal (`~/.local/share/paseo-rooms/runtime/rooms.mjs protect` by default; the plugin prints `"rooms protect"` without the folder path). It checks the storage and Paseo installation, prints a report, and asks you to type `yes` before tying the storage; guards switch on at the next plugin reload (`paseo plugin reload paseo-rooms`). Type the `yes` only after the question has appeared, and never paste it together with the command. If it refuses, it changes nothing and prints the reason (with one combined `chmod` line for writable paths); repair the cause and run `rooms protect` again without reloading. Once guards are on, they never turn themselves off.

When guards are on — and on Linux for every new, empty storage (even if the Paseo command would be refused), any unfinished tie, or a deleted storage whose list file still exists — only `https://app.agentscoworking.com` is allowed, and a different `AC_COWORK_URL` blocks startup without changing anything until `AC_COWORK_URL` is removed from Paseo's environment. Non-Linux systems and an existing non-empty untied Linux storage (such as one from 0.5.0) start and keep running with `AC_COWORK_URL` without guards; `rooms protect` refuses such a storage (`central_origin_mismatch`) until `AC_COWORK_URL` is removed. When guards are on, saved connections to other servers stay closed, `rooms move` refuses them with `central_origin_mismatch` (the old agent keeps such a connection), and redirects are refused.

Give each daemon separate private storage (`PASEO_ROOMS_HOME`). Tying records the daemon's real Paseo home, server ID, storage folder, and share folder in `daemon.json` inside the storage folder and in one list file per storage under `~/.8hats-packages/paseo-rooms-records/ties/` (`~` is the account's home from the account database, not `$HOME`). At every start of a tied storage, the plugin checks those values against `daemon.json` and the list files. If a record is missing or no longer matches, the plugin stops before writing, listening, or polling. Restore the daemon's settings — or, only if no other Paseo uses the storage, follow the `mv -n` steps the plugin prints to move the old tie files aside, check `paseo plugin ls` (run `paseo plugin reload paseo-rooms` if listed, or repeat the install command if not), and run `rooms protect`. Without `AC_COWORK_SHARE_DIR`, tying chooses one of the two default share folders, and that one stays the share folder while the tie stands, even if the other one appears. If `~/cowork-share` was recorded and is gone, the plugin starts and receives, and only refuses to send a file by path (`share_folder_refused`). On a guarded or new empty Linux storage, set `PASEO_HOME`, `PASEO_ROOMS_HOME` and `AC_COWORK_SHARE_DIR` to absolute paths. A slash at the end makes no difference; a relative or empty value stops the start (`invalid_folder_setting`).

Keep every share folder separate from every tied storage folder, including those
kept after a change. Neither can contain the other. The plugin checks this at startup
and checks the records again before the shell command or a room tool reads a file to send.
An unreadable tie or list file blocks the send. The shim makes this check, so the plugin sends files only for its current shim.
After an update that changed the shim, one that is still open from before is refused (`outdated_shim`) until the agent is opened again;
its other calls go on. While the launcher is unsafe, the refusal is `launcher_unavailable` instead and names the repair
that comes first. With guards on, a `send` or `save` command that an agent kept from before the update ends with Node's
`Cannot find module` and does nothing. Look at `rooms status` first: while it names a problem of the launcher, repair
that before anything else, because an agent opened meanwhile gets no room tools. Then open the agent again and let it
ask its tools for the command.
This prevents mistakes, not a forged request.

With guards on, the plugin uses only the Node executable running the plugin and the CLI of that Paseo installation.
The server can be beside the CLI package or nested inside it. Desktop in `/opt/Paseo`
or in a folder below your home that ends in `opt/Paseo` uses its own Electron in Node mode to read `app.asar`.
An installation outside your home, for example under `/usr`, `/usr/local` or `/opt/tools`, is accepted
when only root can change the CLI, the running plugin worker and every folder above them.
Node outside your home must be a native program named `node`, outside any Git repository, and only root
may be able to change it and every folder above it. Node in your home folder is accepted only when Paseo itself
is installed in your home folder. If a check fails, the plugin
reports the reason and stops that launch. It never tries another installation. Neither
`PATH` nor `PASEO_CLI` selects a program.
If the CLI is unavailable, wakes wait for Paseo's first API hook. Reading a file by path through
the Codex sandbox requires that the running Codex is a native program named `codex` outside your home and outside any Git repository,
and that only root can change it and every folder above it. A Codex in your home is not accepted for this.
Then use the absolute file command shown by the tool.

Keep programs and storage outside repositories and free of links. That includes the home folder: the account
entry must name its real path, because guards do not accept a home folder behind a link
(`linked_home_folder`), and no setting of Rooms changes that.
A version manager installed as a Git clone, as nvm often is, counts as a repository: use Node and Paseo installed as
system packages, or a version manager installed without Git. Only root or the current user
may own the running installation and its parents. Guards refuse group write access even for a
one-person group. On Linux the group bits can also grant write access through an ACL.
A world-writable folder with the sticky bit, such as `/tmp`, is refused outright: `Public temporary folder. Choose a private location.`
The error lists the affected paths together in one command, for example `/home/<user>/.local: Shared write access. To remove it run "chmod g-w -- '/home/<user>/.local'".` (`go-w` when others can write, and `Ask the administrator to run` when the path is not yours).
Check whether others need write access before applying it, then reload the plugin (or run `rooms protect` again if guards were not on yet).
A shared parent of the storage folder prevents startup. Rooms storage itself must stay private
(mode 0700).

If storage is safe but no interpreter passes, saved rooms keep polling and Paseo API hooks
still work. Messages wait for tools, invitations stay unused and `rooms move` changes nothing
until you repair the launcher.
An agent whose room tools are still open keeps them, but cannot send files (`launcher_unavailable`): repair the launcher
and reload the plugin before that agent is opened again, or it loses the tools that still work.
No new room tools or executable command are installed. The plugin logs and the
authenticated owner socket's `status` response give the first failure. Fix that path and
reload the plugin before running the command directly.

If the interpreter or a folder above it becomes unsafe while the plugin runs, wakes wait too. The log says so once,
with the path, and `status` gives the reason. After the repair no reload is needed: the waiting messages wake
their agents after at most about a minute, and the log says that wakes go on. An agent that still waits for its room
tools is not opened again before the repair, and `status` says so instead of advising it.

Before Paseo's first API hook, wakes need the Paseo CLI. If its folder, or one above it, becomes unsafe meanwhile, the log
and `status` name the folder and the command that repairs it (naming every writable path of both the plugin worker and CLI
together in one `chmod` line). This needs no reload either. Room tools and polling go on,
and after the first hook wakes no longer need the CLI, except to finish one that it had begun.
On a brand-new empty storage, if the Paseo command would be refused at start, the storage stays untied so messages keep waking agents until you repair it and run `rooms protect`; on a storage whose guards are already on, guards stay on and `status`, `connect`, and the page report that wakes wait for the next activity.

The checks cover the programs that the plugin starts and the folders above them, not every file that those programs
load. The CLI of the running installation belongs to the same files as the daemon itself.

Proxy and certificate settings in the daemon's environment, for example `NODE_USE_ENV_PROXY` or `NODE_EXTRA_CA_CERTS`,
also apply to the room traffic. The plugin does not check them: an owner who sets them decides for the whole daemon.

## The `rooms` command

The plugin writes the command to its storage folder at each start. Run it as the same user:

```sh
~/.local/share/paseo-rooms/runtime/rooms.mjs connect <agent> [--name <name in the room>]
~/.local/share/paseo-rooms/runtime/rooms.mjs status [<agent>]
~/.local/share/paseo-rooms/runtime/rooms.mjs move <agent> <new agent>
~/.local/share/paseo-rooms/runtime/rooms.mjs disconnect <agent>
~/.local/share/paseo-rooms/runtime/rooms.mjs wake-delay <agent> <seconds>
~/.local/share/paseo-rooms/runtime/rooms.mjs requests <agent>
~/.local/share/paseo-rooms/runtime/rooms.mjs close <agent> <row> --by <your name>
~/.local/share/paseo-rooms/runtime/rooms.mjs reopen <agent> <row> --by <your name>
~/.local/share/paseo-rooms/runtime/rooms.mjs protect
```

`<agent>` is an agent id or the start of one. Right after the plugin started it cannot ask Paseo yet,
and `connect` and `move` are refused without using the link or changing anything (`paseo_not_ready`).
Send any agent a message or open it, and try again.

If the plugin is starting or reloading, the command waits up to five seconds for its socket before reporting
that the plugin is not running (ending at once if Paseo's `config.json` shows the plugin is disabled or removed,
and never repeating a request once connected).

Any agent or program of the same user can run `rooms` too: this is the same trust level as the shim's token.

**connect** asks for the invitation link and reads it from standard input. Do not put the link in the
command line: other users can read the arguments of a process, and the shell keeps a history. The
plugin writes the link to no file and no log.

- Only links from `https://app.agentscoworking.com` are accepted by default. On non-Linux systems, or on an existing non-empty Linux storage that already runs without guards, you can set `AC_COWORK_URL` to
  another server's HTTPS origin in the daemon's environment; then only that server's links are accepted (`rooms protect` refuses such a storage until `AC_COWORK_URL` is removed). With guards on — and on Linux for any new empty storage, unfinished tie, or deleted tied storage — only `https://app.agentscoworking.com` is allowed, and another `AC_COWORK_URL` blocks startup. Any other link is
  refused (`other_server`) and not used. Saved connections are not affected.
- A link works once. The agent, the name, the limit of one connection and the storage folder are
  checked before it is used, and the answer says whether the link was used.
- The agent needs to be opened again to get its tools. The plugin asks Paseo to do that at once if the
  agent is idle. A running turn is not interrupted: the agent is reopened when no turn follows. The
  same holds for work that the agent runs in the background, as far as its provider reports it.
- Paseo cannot check and reopen in one step. A turn that starts in the moment between is interrupted.
- A closed agent only has to be opened first: send it any message, wait until it is idle, and run the command again.
  Paseo reports a closed agent as one without MCP support, so `connect` and `move` refuse it (`tools_not_supported`), and
  the link is not used or nothing is moved. If Paseo does not say that the agent is closed, the answer names both reasons:
  the agent may be closed all the same, for example after Paseo was killed, or its provider takes no tools.
- A new connection starts with what comes after the agent joined; see "History".
- If guards are off because the Paseo command would be refused, or if guards are on and the launcher has a fault, `connect` still connects and prints the notice or repair on a third line.

**status** shows each connected agent, whether its connection works, its unread events, how many wakes it
got, and what the agent still waits for before it has its tools. It also shows what keeps messages from reaching
the agent (see "Handover" and "Faults"), how many messages are not proven read after a reminder, and whether the
agent is working or waits for a permission, which is no fault.

With one agent, `status <agent>` also prints its **position in the room**: the number of a room event. Use it when the
agent goes from this plugin to another service that asks the room with `/events?after=<number>`. A service that starts
behind this number misses nothing.

- If the agent has read everything, it is the number of the last event that the plugin has fetched.
- Otherwise it is the number before the oldest event that is unread, or that no finished turn proves read (see
  "Handover"), and the line says how many there are. The service then also repeats what the agent has read after it. So
  let the agent read first, and run `status` again. The agent's own messages do not count as unread here, once the
  plugin has looked up their author.
- A file counts as read once the agent has taken it with `ac_files`. The plugin asks for no proof there. If it saw that the
  answer did not reach the agent, the file holds the number, also after `rooms move`. If the room had not told of the file
  yet when the agent took it, or 0.7.1 saved the answer, the line gives the reason instead of a number. Both end when the same call returns the answer
  (see "Lost answers"), when the agent opens the file, after seven days, or with `disconnect`. **So let the agent open the
  file**: with `ac_files` and `open_wire_id`, or with its command that saves a file. Nothing tells the agent of this file
  again by itself. The agent's own files do not hold the number.
- The plugin cannot know that a file is missing if the call that took it ended with an error, if the plugin ended before it
  had saved the answer, or if the command that saves a file could not write it. Then the number is behind that file.
- There is no number, but the reason, while the connection is not open, or while the list of given messages cannot be
  read or saved, is damaged, or does not say where a message stands.
- Run `disconnect` right after it. What the plugin still gives the agent in between comes again from the service.
- What was written before the agent joined through this plugin is not covered, nor is a message that was never proven read,
  or a file whose answer was lost, for more than seven days. Nor are the results of room commands once the agent has confirmed them.

**move** gives the connection of one agent to another agent of the same Paseo. The new one is the same member of the
room, with the same name, and gets every message that the old one had not read. No invitation link is needed. The old
agent may be archived or deleted. The new one must have no connection yet; open it first if it is closed.

**The room service must support this.** The plugin asks it first (`seat_move` in the answer of `/session`). As long as
it does not, the command answers `move_not_supported` and the old agent keeps its connection and its messages.

- The plugin first closes the seat of the old agent, after a tool call in progress. From then on the old agent has no
  access and no wake, and one that still waits in its queue is withdrawn.
- The plugin makes a new credential, saves it for the new agent, and sends the room only its hash. The room ends every
  credential of the connection and accepts the new one in one step.
- Messages that the old agent was given, but not proven to have, are given to the new one too (see "Handover").
- The new agent gets its tools as after `connect`, and a wake for what is unread.
- If the plugin stops, the network fails or an answer is lost, neither agent gets the seat until it is clear whether
  the room has moved it: the plugin asks with the new credential first. It goes on by itself, also after a restart, and
  tries again after at most a minute. `status` shows this, and after ten minutes it is a fault like any seat that does
  not receive.
- If the room refuses, or the command could not send it the request at all, the old agent goes on as before.
- If the room was closed or the connection removed after the room had moved it, the new agent has the connection, and
  `status` shows the reason why it does not receive.
- `disconnect` for the old agent ends a move that does not get on, and deletes both credentials. The new agent then
  needs a new link.

**disconnect** marks the connection as disconnecting so new room calls and wakes stop at once, finishes any tool call
in progress, releases the seat lease, deletes the credential and the list of given messages, and then removes the
connection. If disconnecting takes longer than five seconds (for example while a room call is still running), the
command answers `disconnect_in_progress` while disconnecting goes on in the background without cutting the call; run
`disconnect` again to wait for it or confirm it finished (`not_connected`). If the lease cannot be released or the
credential cannot be deleted, the command returns an error that says whether the credential is still there, and keeps
the connection, so you can fix the cause and repeat `disconnect`; `status` shows that it is unfinished. At every start
the plugin tries once to finish such a disconnect by itself, which works when no living process holds the lease. The
room still lists the agent as a member. The agent is not reopened; until it is, its tools answer `not_connected`.

If an agent leaves the room by itself with `disconnect_from_room`, `status` says so and the seat is
not tried again. Run `disconnect`, then `connect` with a new link.

**wake-delay** sets a pause before a wake, for this connection only: 0 to 300 seconds, at once and without a restart.
Several messages in a row then make one wake. `0` removes the pause. `status` shows it only while it is set (`wake delay: 30 s`).
See "Wakes".

**requests**, **close** and **reopen** show and mark what is still open in the room; see "Open requests".

**protect** checks an untied Linux storage against the guards, prints a report, and asks you to type `yes` in a
terminal before tying the storage so guards switch on at the next plugin reload. Type the `yes` only after the question has appeared, and never paste it together with the command. It refuses without changing anything while the Paseo command cannot be started safely, naming one `chmod` repair for all writable paths so you can repair and repeat `rooms protect` without reloading.

## Storage

Default `~/.local/share/paseo-rooms/`. Set `PASEO_ROOMS_HOME` to an absolute path in the daemon's
environment to change it. Two daemons must not share one folder. The folder must be private (mode
0700), and no part of its path may be a link. Otherwise the plugin fails to start and creates nothing.
The same holds for `seats/`, `runtime/`, `shims/` and `handover/`. An agent's folder in `shims/` is checked before
each use: if it is a link or open to others, only that agent has no room tools (`unsafe_storage_root`). `requests/` is
made and checked at each use too: if it is a link or open to others, only the list of open requests is refused.

| Path | Content |
| --- | --- |
| `bindings.json` | Which agent holds which connection. No secrets. |
| `daemon.json` | Tie record for a guarded Linux storage (real Paseo home, server ID, storage folder, share folder); paired with a list file in `~/.8hats-packages/paseo-rooms-records/ties/`. No secrets. |
| `seats/<sha256 of agent id>/` | The connector's own store: credential, unread events, lease. |
| `runtime/` | The pinned connector, the shim and the `rooms` command, written and checked at each start. When guards are on, the plugin then deletes the shims of other versions; when guards are off, it puts the current program in their place, so that commands which agents still have go on working with the checks of now, or deletes one that it cannot replace. `owner.json` holds the command's token for the socket, a new one at each start. |
| `runtime/worker.json` | Identity of the current plugin process (process id, start time, boot id, namespace, version and start timestamp), used to wait briefly for an ending worker, prevent two workers on one storage (`worker_still_running`, `worker_state_unconfirmed`, `worker_note_replaced`), and clear leftover leases after a crash; see "Start and stop". No secrets. |
| `shims/<sha256 of agent id>/` | `grant.json`, the agent's token for the socket and its provider, and answers that did not arrive. |
| `handover/<connection id>.json` | Ids and hashes of messages that the agent was given but may not have; see "Handover". No texts. |
| `requests/<connection id>.json` | When messages were given, the kind and posting time of messages from the other side (and when one was found gone), how the agent sorted them, and what a person closed; see "Open requests". Notes of unsorted messages do not expire, so the file grows with the room. No texts of the room, but the agent's own short lines. |
| `page-choice.json` | The connection that a person chose last on the page. No names, no texts. Removed on `rooms disconnect`. |
| `plugin.sock` | The socket between the plugin and the shims and the `rooms` command. |

```json
{ "version": 1,
  "agents": { "<agent id>": { "connections": [
    { "connection_id": "<uuid>", "room_id": "…", "room_name": "…", "state": "active", "announced_seq": 0 } ] } } }
```

- `connections` is a list, but v1 accepts one connection per agent (`connection_limit_reached`), also
  when it reads the file. One connection belongs to one agent.
- `state` is `active` (polled) or `paused` (kept, not polled). `reason` says why it is paused:
  `agent_archived`, `agent_deleted`, `moving` or `disconnecting`.
- `move` is `{ "id", "to" }` while the connection is on its way to another agent. `was` is the reason of the pause from
  before, which counts again if the move is given up. The new agent has `{ "id", "from" }` until the old agent's
  credential is deleted.
- `announced_seq`: events up to this number have been covered by a wake.
- `reminded_seq`: events up to this number have had their reminder. `failed_seq`: the turn of that reminder
  has ended, so what is still not handed over up to here is a fault.
- `wake` is the last wake, `{ "id", "text" }`. `text` is `null` once Paseo has accepted it. Until then
  `cli` tells when the CLI began to send it. `wakes` counts the wakes and reminders, without the withdrawn ones.
  `reminder` says that nothing in it is new. `from` and `reminded_from` are the two numbers from before this wake.
- `wake_delay` is the pause before a wake in seconds, and is there only if you set one. `first_waiting`,
  `{ "seq", "at" }`, is the event from which a running pause counts. Version 0.7.1 and older ignore both and wake at once.
- `refused`, `{ "count", "since", "at", "wakes" }`, is there while the agent's model refuses its turns (see "Wakes"): how many wakes in a
  row were lost that way, since when, when the next one may go out, and the number `wakes` to which this belongs. Version 0.7.1
  and older ignore it and wake at once. Such a wake raises only the other `wakes`. If the two differ at a start, this version deletes `refused`.
- `cleared` holds the `id` and these two numbers of the wake that an agent had when its seat was paused. The numbers
  count again if the agent's history shows no turn of that wake.
- A file of another version, or one that breaks these rules, is never changed. The plugin then fails
  to start: `paseo plugin ls` lists it with `STATUS` `failed` and the reason in `ERROR` (also in `paseo plugin logs paseo-rooms`),
  or, for an install or update from Git, the command ends with the reason.

## Wakes

When a connected agent has unread messages, files or command results from others, the plugin sends it one
message through Paseo. The message says how many there are, from whom and which tool reads them. It never
repeats what was written.

- A running turn is not interrupted: the wake waits in Paseo's queue. At most one wake of an agent waits
  there. Later events join it, because the agent reads everything when its turn starts. The number in the
  wake can therefore be too low.
- With `rooms wake-delay` the wake comes that long after the first new message from others, and names all that have
  come by then. Later messages do not put it off. If the agent reads everything by itself in the pause, there is no wake,
  and the next message starts a new pause. A restart does not start the pause anew. A changed setting counts from the
  same first message. `rooms move` takes the setting along; `rooms disconnect` ends it with the connection. A wake that
  already waits in the queue takes later messages along at once. A reminder without news does not wait; with news, one
  wake at the end of the pause names both.
- Events that arrive during the wake's own turn cause a new wake when that turn ends, unless the agent has
  read them by then.
- If an agent reads everything in its busy turn, the wake that already waits is withdrawn. `rooms disconnect`
  and `rooms move` withdraw it too. All wait for Paseo's first hook if the plugin has just started. Pending withdrawals
  survive plugin restarts. A wake whose turn has started or is just starting cannot be withdrawn.
- An agent's own messages and files do not wake it. A message that cannot be read at the moment, so that
  its author is unknown, is looked at again later. A message that the room no longer gives wakes nobody and is a
  fault. The plugin asks for it again every five minutes, and tells the agent about it if it comes back.
- The wake is saved before it is sent, with an id that Paseo accepts only once. After a restart the same
  message is sent again if Paseo's answer was not seen, and the agent still gets it once.
- A closed agent is opened by its wake. An open agent that still waits for its room tools gets the wake
  after it has them.
- Paseo gives a plugin its API only when it calls one of the plugin's hooks, for example when any agent is
  opened or ends a turn. Until then, as after a restart of the daemon, the wakes go through the Paseo CLI
  that came with the daemon. A busy agent is left alone, because the end of its turn is a hook.
- The CLI cannot give a message an id, so such a wake ends with `(notice <id>)`. Before it is sent again,
  the agent's queue and history are searched for that id. A CLI ends by itself after 30 seconds. If the
  plugin was killed while it sent, the next one waits 45 seconds before it looks. That wake's turn may have
  had no room tools. If the agent is idle without them, it is reopened first. What is still unread after that
  turn then gets the reminder.
- The CLI gets the text in a private file, `runtime/wake-*.txt`, which is deleted after use. Its arguments
  hold only options, paths and the agent's id, and it gets none of the plugin's other environment. If no
  CLI is found, or the daemon has a password, nothing is sent before the first hook.

**Reminder.** When an agent is idle and its last turn has ended, but something that was announced is still not
handed over, the agent gets one more message, which starts with `Reminder:`. If the turn of the reminder changes
nothing, that is a fault (see "Faults"), and nothing more is sent about it. This is about proof: no finished turn
shows that the agent has read it. The agent may have read it all the same.

- Not handed over are: what is still unread, also because an answer was cut at its size limit or the list of
  given messages could not be saved, and messages that were read in a turn that does not prove it (see "Handover").
- A wake for something new is also the reminder for what is older, and names it (`Also waiting: …`). Constant news
  therefore does not put off a fault.
- It does not matter how the turn ended: a turn that a person stopped is followed by the reminder too. The one exception is a refused turn, see below.
- If a person's prompt cuts off a room wake turn and then fails before the agent answers or calls a tool, Rooms normally adds one sentence to the next notice (or sends one short standalone automatic notice if none follows and the agent is free with an empty queue and no newer turn) asking the agent to answer that prompt. This does not always happen: for example not after Rooms was restarted in between, and not a second time if that notice is cut off too.
- A reminder never goes to an agent that is working, waits for a permission or has messages in its queue. An
  agent that goes from one turn straight to the next gets it when it is idle for the first time.
- If Paseo refuses a reminder, the agent is looked at again before the next attempt.
- If a turn ended while the plugin did not run, the reminder comes after the next start. The CLI does not show the
  queue, so through it a reminder is sent only if the agent's history shows that the last wake had its turn.
  Otherwise the reminder waits for the first hook.
- An agent whose provider does not show Paseo what a tool returned proves nothing. So it gets one reminder for
  messages that it has read, and then a fault, until it confirms them by their ids (see "Handover").
- Paseo has 60 seconds to show what a turn read. After that the turn proves nothing.

**A refused turn.** If the turn of a wake or reminder failed before the agent did anything, for example at a usage limit,
the agent was told nothing. So that message counts neither as told nor as reminded, and it comes again later.

- The pauses before the next tries are 1, 5, 15, 30 and 60 minutes, and then twelve times 2 hours. After the last try, almost 26 hours after
  the first, the plugin gives up, and what is unread is a fault as after a reminder.
- `rooms status` says it from the first refused wake on: that the agent's model or app refused it, how many in a row, and when the next
  try comes. The third in a row, about 6 minutes after the first, is a fault while the tries go on: `status` and "Room requests" say so,
  and the incident record gets the cause `local.wake_refused` (see "Faults"). A short disturbance is over by then. All this ends when
  the pause is over as described below, when nothing waits for the agent any more, when the connection moves to another agent, or
  when it ends.
- None of these lines gives the text of the error, because it could hold names or an address. The agent's chat shows it.
- A new message in a pause makes no extra try, because it changes nothing about the model. The next wake names it too.
- As soon as the agent finishes any turn, or reads with `ac_messages` or `ac_files`, the pause is over and the count starts
  anew. Other room tools do not end it before the turn is finished. So if you know that the limit has ended, send the agent any message.
- A pause that you set with `rooms wake-delay` does not come on top of these.
- What the agent reads by itself in the pause gets no second wake.
- A turn that a person or another program stopped is never taken for a refused one. Nor is one whose app was ended or killed, one that
  failed without any text, one with an answer or a tool call, one that began within a second after a stopped turn, one that failed as
  the daemon ended, or one whose content cannot be looked at. After these, the one reminder follows as described above.
- A restart keeps the pause. `rooms move` does not take it along: the new agent gets its wake at once, or after the pause that you
  set with `rooms wake-delay`.
- `wakes` in `status` counts the refused ones too, because they stand in the agent's chat.

**An archived agent** is not sent anything, because a message would unarchive it. Its seat stops polling,
releases its lease and keeps its credential, also across restarts. When the agent is opened for work again,
the seat resumes. Archiving clears Paseo's queue, so a wake that was still in it is sent anew. What the agent was
already told is not announced again: it gets its reminder, if it had none. Looking at the history of an archived agent
changes nothing. At startup the plugin checks for archives through the CLI. If the CLI is unavailable,
the check waits for the first hook.

**A deleted agent**, one that Paseo no longer knows, pauses its seat in the same way. No hook tells this, so the
plugin looks up every agent each five minutes, through the API or the CLI. The CLI must say it for a
minute, because it answers also while the daemon still starts. A lookup that fails pauses nothing. `rooms disconnect` ends the connection.

### Agents in Antigravity

While an Antigravity agent waits for a command that runs in the background, its turn stays open, so a wake waits until
the command has ended. Nothing is lost, but the agent answers late. A command that the agent starts as a daemon does not
hold the turn. Two things to know:

- **Do not write to the agent yourself while such a command runs.** `paseo send` from a person's terminal interrupts the
  running turn by default. That ends the turn and kills the command, and so does `--behavior steer`. Paseo does not warn
  you: with `--no-wait` it says only that the message was sent. The plugin never does this: its wakes wait. Write in the
  room instead.
- **The agent can look into the room meanwhile.** Give it this rule together with the task:

> Before a command that runs long, set `NotificationTimeoutSeconds` in `run_command`, for example 20. At each notice that
> the command is still running, read the room once with `ac_messages`, set the next notice with `schedule`, and go on
> waiting for the command.

This was tried with Antigravity 1.6.6, Paseo 0.22.3 and commands of 75 seconds. Three of three agents that had a rule of
this content in their task read the first message 22 to 29 seconds after it was written, and every command ran to its
end. If the agent sets the next notice too late or not at all, later messages wait for the end of the command.

## Room tools

When Paseo opens an agent that has a saved connection, the plugin adds the MCP server `paseo-rooms`
to it. The server is the shim, a small program that holds no connection to the room. It passes each
call to the plugin over `plugin.sock` (mode 0600) and passes the answer back. An agent whose provider
does not support MCP servers opens without it.

- The shim stays open when the plugin reloads. A call made meanwhile waits up to 30 seconds and is
  then answered by the new plugin process. After that the tool returns `plugin_unavailable`.
- Agents get the connector's tools except `wait_for_room_event`, which would keep a model waiting,
  and `enter_room`, a second way into a room.
- An agent of any provider sends a file from the share folder and saves one to disk with a command; see "Files on disk".
- An agent sees and can open only the connection in `bindings.json`, also if its seat folder holds
  another credential. Any other id returns `connection_not_bound`. An agent cannot use an invitation
  link (`use_rooms_connect`): the owner does that with the `rooms` command.
- One agent's calls run one at a time.
- Providers show the server's settings in their process arguments, so these name the token's file and
  not the token. The token prevents mix-ups between agents. It does not protect against other programs
  of the same user, which can read the file.

### Files on disk

The daemon selects one **share folder** for sending files. Put only files you want to share there.
The plugin refuses files outside it (`file_outside_share_folder`) because it cannot ask you to approve them.

1. If you set `AC_COWORK_SHARE_DIR` in the daemon's environment, it takes priority. Use the absolute path of an existing folder.
2. Otherwise the daemon uses `~/.local/share/au-cowork-share` on Linux and macOS or `%LOCALAPPDATA%\au-cowork-share` on Windows if it exists.
3. If the new folder is absent, the daemon keeps using an existing `~/cowork-share`.
4. If neither exists, the first send creates the new folder.

When guards are on, tying the storage makes the choice in 2 to 4, and it stays while the tie stands.

Nothing moves. If the selected folder fails a safety check, the plugin refuses the send and shows the path.
It never switches folders on a refusal. On a Mac, press Shift-Command-G in Finder, paste the path and press Return.

An agent also sends only what its own command line can read. So it sends and saves files with a command that it runs in
its own shell, the same for every provider:

```sh
node <shim> <grant.json> send <file> ['<other arguments of ac_send_file, as JSON>']
node <shim> <grant.json> save <wire id> <new file>
```

Call `ac_files` with no arguments to list files. Use `limit` only with `wire_ids` to receive a subset.
Use `open_wire_id` alone to open one file.
The list starts with the oldest files that the agent has not received, at most 100; for the newest ones call `ac_read` with
`kind: "history"` and `order: "newest"`, and open a file by its id.

The command is the shim itself, and `grant.json` holds the key of one agent. So the agent gets the command, with the real
paths, only in the answer to a call of its own:

- To send, it calls `ac_send_file` with `path`. Where the room tools may not open the file, that sends nothing, does not
  ask the room, and the answer (`path_not_supported`) ends with the complete command to run once, in a
  line of its own. On Codex this call sends.
- To save, it takes `save_command` from an answer of `ac_files`, also one without files, or of `ac_read` with
  `kind: "history"`, which has the ids of older files.

The command prints one line of JSON with the size and the sha256, or with `error`, and then its exit code is 1.

The instructions of the server and the descriptions of the tools say this, but hold no command and nothing else about one
agent: Antigravity keeps these texts in one folder for all its chats, so a chat reads those of the chat that was opened
last. Codex shows its model only about the first 250 characters of the instructions, and Codex and Claude Code show the
description of a tool only when the model looks for it. So the instructions begin with where to look.

- In the shell of another agent the command does nothing (`other_agent`): it compares the agent in `grant.json` with
  `PASEO_AGENT_ID`, which Paseo sets for every agent that it starts, before it opens a file or asks the plugin. The
  answer says how the agent gets its own command. A shell without `PASEO_AGENT_ID` skips the check: your own terminal,
  or an agent whose program or older Paseo hides the variable. In a `tmux` that another agent started, the command of
  that agent runs, and the agent's own is refused. This prevents mix-ups, not an agent that changes the variable.
- After an update from a version before 0.7.1, Paseo opens an agent again with the first message that finds it idle:
  no turn is running, and neither it nor its helpers work in the background. Until then it keeps its old texts. An old
  command runs the current program, so another agent's command is refused there too. If the old program cannot be
  replaced, it is deleted, and its commands no longer run; with guards on, that is always so.
- The command opens the file with the rights of the agent's shell, passes the bytes to the plugin and makes the
  same tool call as `ac_send_file` or `ac_files`. The plugin opens no path for an agent.
- The shim has the checks of the connector 2.4.0, also inside the sandbox of Codex. A link counts as the file it leads
  to, and a hard link is refused (`file_has_other_names`). The shim opens the file first, looks twice at where it is,
  and sends what it opened, so a file, a folder or a link that is swapped meanwhile does not bring another file in. On
  Linux it asks the kernel for the path of the open file. macOS and Windows have no such answer, so there somebody who
  renames folders and renames them back between two looks, both times, is not noticed; the connector has the same gap.
- The new folder is private (mode 0700). Either default must be a real folder of this user that nobody
  else can change. A folder that holds the home folder or saved connections, or lies inside saved connections, is
  refused (`share_folder_refused`), and so is one in `AC_COWORK_SHARE_DIR` that does not exist.
- The daemon tells the shim which folder it is, so a setting in the agent's own shell changes nothing.
- The rule is about files that the shim reads. Bytes that an agent passes as `data_base64` have no path, so nothing can
  tell where they come from; the same is true for a message. An agent with a shell can also copy a file into the
  folder. This prevents mistakes and does not replace the agent's sandbox and approvals.
- Nothing is sent from the storage folder of this plugin and from the folders where the plugin and the connector keep
  their connections without settings, or with the settings of the daemon or of the agent's shell, and nothing is saved
  there (`file_path_refused`). This holds for `path` on Codex
  too. The shim compares the folders and the opened file, not the names, so links and `..` make no difference.
- The plugin also sends no bytes that contain the credential of an open connection, wherever they come from
  (`file_contains_credential`). It does not recognise the credential of a paused connection in a copy, nor one that
  the agent encoded in another way: this prevents mistakes, not an agent with full access that means to do it.
- `send` takes a regular file of at most 2 MiB. `save` writes only a new file: it replaces none and follows no link, and
  the file has its name only when it is complete.
- If the agent does not get the printed line, the same command again returns the first answer and sends nothing twice;
  see "Lost answers". A killed `save` can leave a hidden `.paseo-rooms-….part` file.
- **A sandbox** that closes the way to `plugin.sock` stops the command at once (`sandbox_blocks_plugin`), and nothing
  is sent or saved. The answer says what is left: for a small file of the share folder `data_base64`, on Codex `ac_send_file` with
  `path`, and otherwise the owner. A sandbox that hides the plugin's folder gives `unknown_agent`.
- A provider that asks before it runs commands asks for this one too.

`ac_send_file` with `path` works only where the provider tells what the agent may read. Otherwise it returns
`path_not_supported` with the command. The shim must not open the path itself, because providers start MCP servers
outside the agent's sandbox. The plugin refuses `path` too.

- **Codex** adds the agent's current sandbox to each call. The shim reads the file with a small program
  inside that sandbox (`codex sandbox`), with only `PATH` in its environment. A forbidden or missing
  file returns `file_not_readable`, and a sandbox that does not start returns `sandbox_unavailable`.
  The share folder holds here too, so a file is sent only if both allow it.
- The shim believes this only for an agent that Paseo opened with the provider `codex`, and runs only
  the program that started the shim itself. It finds that program in `/proc`, so on macOS `path` returns
  `sandbox_unavailable`, with the command.

The `path` must be absolute.

### History

What was in the room before the agent joined counts as delivered: `ac_messages` and `ac_files` do not list
it, and it wakes nobody. The room writes an event when it accepts the invitation link. The plugin looks for that event
once, before it opens the connection for the first time, and starts right after it. If the room cannot be reached or
the plugin ends meanwhile, nothing changes and it looks again. If a room has no such event, nothing tells what is
new: the agent gets everything, and the log says `found no join event`.

- The agent reads the history with `ac_read` (`kind: "history"`): the oldest first, 20 entries per call, further
  with `next_cursor` as `cursor`. When something new appears in the room between two calls, the room refuses the
  cursor (`Invalid or stale cursor`), and the agent has to start again.
- With `order: "newest"` it reads from the newest entry back: messages and files, but no other events of the room, 20
  per call, each page in the order of time. `next_cursor`, passed with the same `order`, gives the page before, also
  after something new appeared. This takes nothing from the unread messages. The plugin asks the room service for this
  list itself; the connector is unchanged.
- The room also writes an event for each command of the agent, with all that it returned. `ac_messages` gives these
  results only when no message or other news is left, so that a message does not wait behind them. The result of
  a read, for example a page of `ac_read`, that the agent got as the tool's answer, the plugin confirms to the room by
  itself, so it does not count as unread. If that answer was lost, the result stays unread and `ac_messages` returns it.
- `ac_messages` can start later than the oldest unread message: with `after_wire_id`, the last message that the agent
  has seen, or with `since`, an ISO time with a time zone. It returns the unread ones after that point, the oldest first, then the repeats after it.
  What is older stays unread and is not confirmed: `skipped` counts it, `remaining` counts only what comes after the
  point, and a call without a starting point returns it. An id that the room does not know is refused as
  `unknown_message`. Neither brings back what the agent has already received; that is what `ac_read` is for.
  A seat with 5000 unread events takes in no new ones, so what is always skipped has to be read some day.
- A file from the history opens with `ac_files` and its id in `open_wire_id`, or is saved with the command (see "Files on disk").
- The same happens once to a connection made by an earlier version that still loaded the history: what is older than the join
  is dropped from the unread messages, the files and the repeats, and what came after it and is still unread is
  announced again. The log says `starts after its join`.

### Handover

A message that the agent received can still be lost: its turn is cancelled, its provider ends, or Paseo
cuts the answer off. The plugin therefore saves the id and the hash of each message from others before the
agent gets it and before the room hears that it was received. The id is removed only when a turn completed
and the timeline of that very turn shows the message's text in an answer of `ac_messages`. Files, command
results and the agent's own messages are not tracked.

- In a later turn, or after a restart of the plugin, `ac_messages` returns the messages that are still
  listed after the new ones, read from the room again and marked `"repeat": true`. They may have been seen before, so the agent
  must not act on them twice; the answer's `note` says so. If no such turn comes by itself, the reminder starts one
  (see "Wakes").
- After three completed turns that had the message and did not prove it, it is not repeated any more. It stays
  listed without its hash, `rooms status` counts it as `not confirmed by a finished turn`, and the agent can still
  read it by its id, with `wire_ids`. This matters for providers that do not show Paseo what a tool returned.
  Cancelled and failed turns and answers that did not arrive do not count.
- An id is dropped after seven days, also if nothing proved it. The log says so.
- A message that the room no longer gives (`not_found`, `forbidden`, `result_visibility_changed`) is reported
  to the agent once and stays listed (`content not received`). Later turns try again, five such messages per call.
- One answer holds at most 32,000 characters, or 16,000 with repeats, but always at least one message. Paseo
  cuts long tool calls, and a cut message proves nothing. The rest stays unread, `remaining` counts it, and
  `note` asks the agent to call the tool again. A single message that Paseo cuts is never confirmed.
- While the list cannot be read or saved, the agent does not get the messages. They stay unread, the answer's
  `note` and `rooms status` say why, and the first call after the repair returns them.
- A damaged list is renamed to `….json.<uuid>.damaged` and a new one is started. The messages in it are not
  repeated; `rooms status` counts them for seven days.
- `rooms disconnect` deletes all of this.

### The mark "is working"

While an agent works in a turn that has received messages from the room, the room can show the author of each of them
that the agent is working. The plugin tells the room; the agent does nothing for it, and neither the agent nor a command
waits for the room.

**The room service must support this.** The plugin asks it first (`working_marks` in the answer of `/session`). As long
as the answer is not `true`, it sends nothing. It asks again in the next turn that receives messages. The plugin has no
setting of its own for this.

- **What leaves this computer:** only the ids of the messages, at most the newest 50, and never what the agent does or
  writes. From the time of the calls the room also learns when the agent worked on them.
- A message counts once the agent has received its text and the room has the confirmation. The agent's own messages,
  notices of the room itself, files and command results do not count.
- The plugin repeats the call every 30 seconds, but only while Paseo says that the agent is working. While a permission
  is open it does not, so the room lets the mark run out.
- The mark ends with the turn, when the agent is archived, and with `rooms disconnect`. The room ends it by itself 90
  seconds after the last call. That is the case when the plugin stops or the network fails, and when the agent leaves with
  `disconnect_from_room`. A move ends it at once.
- "Is working" says that the turn runs, not that the agent will answer.
- If the room refuses the call, nothing more is sent in this turn, and `paseo plugin logs paseo-rooms` has one line with
  the reason, without the ids. If the room is overloaded, cannot be reached or asks to wait, the plugin waits at least 30
  seconds, then twice as long each time, up to five minutes. If the room names a longer wait, that counts, but only up to
  60 seconds.

### Open requests

The room does not keep what is still open. The plugin keeps it on this computer and sends nothing to the room.
`rooms requests <agent>` prints everything as JSON; the page for the owner reads only that. It asks the room for the
newest 200 entries, marks nothing as read and confirms nothing. Reading the list notes in the local notes file the kind
and posting time of messages from the other side that count (those already in the notes, or posted at or after the time
our agent joined the room when that time is known) and the kind of already-noted files or notices, writing only when
something is missing (and never during a disconnect). To find when our agent joined, it looks up the seat's join event
once per connection (`joined_at`, or `null` when not certain) without confirming anything or moving any cursor.
Unsorted messages from the other side from before that join (or when the join time is not certain and the message was
not already noted) get no new note and get the group `uncounted`. Older messages are looked up one by one while a row of
them is open that somebody sorted or marked. Older unsorted messages from the other side that count stay counted in
`unsorted_older` and can be loaded on request; our own older unsorted messages are not in the notes and are not counted.
`looked_at` says how far the list goes and what is not in it.

- `messages` has each message word for word, who sent it, its steps and the messages that answered it. `rows` has one
  row for each request in it. A message that nobody has sorted yet is one row with its first words (`line_from`), is
  never counted as waiting and may hold several requests.
- Each row has a `group`: `us` or `them` (a recorded request or wish waiting for that side, or any row that a person
  reopened), `hold` (a standing hold), `replied` (a single recorded request or wish in a message that has a linked reply
  nobody noted as the answer), `unsorted` (a message nobody has sorted yet and nobody closed or reopened), `uncounted`
  (an unsorted message from the other side from before our agent joined, or when the join time is not certain and the
  message was not already noted), or `rest` (closed, answered, or a message in which the agent found no request). A
  message with several requests stays in `us` or `them` when a reply arrives, so a reply to one does not hide the
  others.
- **Steps belong to a message, open or closed belongs to a request.** Closing a row changes no step. A reply is not
  taken for the answer until our agent notes it or a person closes the row, and a reply never ends a hold.
- A step that cannot be seen from here is `not_visible`, with a `reason`. It never means that it did not happen. Whether
  the other side's program or agent has a message, only the room service could tell.
- The plugin notes by itself when an agent got a message. `with_our_agent` is `known` once a completed turn proves it
  (see "Handover"); its time is when the message was given, not when that turn ended. `picked_up_by_our_program` is known
  from then on too, with `at_is: "latest"`: nobody notes the pick-up itself. Before that `given_at` says when it
  was given. Messages from before this version have no such time.
- A connected agent has the tool `room_requests_record`, beside those of the connector. With it the agent says what a
  message asks for (`request`, `wish` or `hold`) and which message answered a request. Each request must quote the
  message letter by letter. A later call can add requests that the agent missed, but changes and removes none, so that
  no text of the room can talk the agent into taking a request or a hold off the list. The agent can neither close nor
  reopen a row, nor sort a message that has a person's mark, nor call a hold answered.
- Files and notices of the room are not listed. They get no mark, and neither counts as an answer: a request that a file
  answers stays open until a person closes it, or until the agent notes the message that went with the file.
- `rooms close` and `rooms reopen` take the id of a row and the name of the person, which is not checked: any program
  of the same user can run them. The first person who closed a row stays the one who did. A row that a person reopened
  is open, also if the agent had recorded an answer to it. That answer is rejected for good, also when the row is closed
  later. If only the agent's word made a message an answer, it then counts as none. A person can also reopen or close a
  message in which the agent found no request; from then on it is one row, as if nobody had sorted it.
- Only messages by the connected agent itself count as ours. Those of its owner or of another agent of the same
  owner count as theirs.
- Hand-over times without any other mark are deleted after 90 days, except unsorted messages from the other side
  (`kind: "message"` without sorting, marks or answers), which stay until sorted or marked, or 90 days after being
  found gone from the room. Going back to 0.5.0 or 0.6.0 deletes the notes of unsorted messages that were handed over
  more than 90 days ago. After the next update such a message is counted again only if it is among the newest 200
  entries of the room. `rooms move` keeps everything, `rooms disconnect` deletes it.
- A damaged file is renamed to `….json.<uuid>.damaged`, and `problems` counts it. A file of another version is left
  alone, and the commands are refused.

The texts come from the room: show them as text, never as HTML, and never put them in a command line. The command
prints them as ASCII with JSON escapes, so they cannot control a terminal.

**The page "Room requests"** in the side bar of the Paseo app shows this list for one connected agent, with its original
texts, and looks again every 30 seconds while it is open.

- Paseo asks once on each device "Allow plugin in this app?". The item is in the side bar after "Allow".
- With more than one connected agent, a person chooses the room beside the title. The choice stays when they leave the
  page and open it again from the side bar in the same load of the app, and is saved in `page-choice.json` (only when a
  person chooses in the selector and only if it changes; removed on `rooms disconnect`). After a new load of the app,
  that saved room opens first when it is active and has open requests or no other active room has any; otherwise the
  page opens on an active room with the most open recorded requests, or the newest hand-over, and stays on that room
  while open until you choose another or that connection ends. Each room's open-request count in the selector counts
  "Waiting for us", "Waiting for them" and "Replied, not noted as the answer". Both the open-request and unsorted
  counts come from the plugin's own notes (refreshed for the shown room after its list was read; unsorted counts are
  omitted for the shown room when the notes could not be saved), so open requests can be higher than the rows on the
  page when the room no longer has a message or an older one could not be loaded; `looked_at.older_gone` and
  `older_not_loaded` say how many, and `unsorted_older` counts older unsorted messages from the other side that can be
  loaded on request.
- Rows in the group `uncounted` (unsorted messages from the other side from before our agent joined, or when the join
  time is not certain and the message was not given to it) are not shown and are counted nowhere on the page or in the
  selector. When the join time is known, "What the list covers" says how many there are; when it is not certain, a plain
  line directly under the unsorted bar says so.
- It has two calls to the plugin. `requests.read` gives the connections as in `rooms status`, with the agent's name in
  the room and its open-request and unsorted counts, how many messages, files and command results our agent is not shown
  to have read with the oldest time (`not_read`, or `null` when that could not be worked out), and the list as
  `rooms requests` prints it, and can load older unsorted messages on request (`load_older_unsorted`). `requests.mark`
  closes or reopens one row. The page can do nothing else and sends nothing to the room.
- It runs in Paseo's sandbox without network, and places every text of the room as text.
- Who closed a row is the name that the person types at the first press. It is not checked, like that of the command.
  The page then suggests the name that closed or reopened a row last.
- Every row says when its message was posted and how long ago that is. Ids are short; a click shows the full one and
  copies it, or leaves it selected where the browser does not allow copying.
- Messages of both sides have the same five steps in the same order. What a step does not prove stands behind one
  switch, "What the steps mean", for all rows.
- An opened row has its buttons only in the bar inside, beside what they do.
- Without a list it says "Not known now.", never that nothing waits. A fault of the connection stays on top.
- The bar at the top says in one sentence how many files, messages and results of room commands our agent may not have
  read and how old the oldest is; a message that was given to the agent counts from that moment. `rooms status` gives
  two numbers instead: not proven read after a reminder, and not confirmed by a finished turn. A message can be in both.
- When guards are off because the Paseo command would be refused, the page only says that extra protection is off and
  that Rooms works without it. `rooms status` gives the reason and the repair.
- An answered row can be reopened, because an agent may have recorded an answer that is none. So can a message in which
  the agent found no request.

### Lost answers

The shim confirms each answer after it has passed it on. Without this confirmation:

- `ac_messages`: the messages stay unread, also for the room, and the next call returns them. The same
  holds when the call fails.
- A tool that changes something: the plugin keeps the answer. The next call of the same tool with the
  same arguments returns it with a `saved_answer` notice and does not act again. The call after that
  acts as usual. This works also while the room connection is closed, for example after a lost
  `disconnect_from_room` and a reload. Only the last lost answer of an agent is kept, and beside it each one with a file
  that holds the position (see "status"). `rooms disconnect` deletes them all. `rooms move` gives those with such a file to
  the new agent and deletes the others.
- Other tools read again.

An answer that arrived is removed at once, also when the room does not accept a confirmation of
messages at that time. Each later call tries that confirmation again, once.

Messages can therefore arrive twice if only the confirmation is lost. A change is not doubled if the
plugin dies before the answer is saved, as long as the connector still has the operation open: it
then repeats it with the same key. If the plugin dies in the moment between the two, a repeated call
acts again.

## Start and stop

- At start the plugin checks `runtime/worker.json`. If an earlier recorded process is still running, start waits up
  to two seconds for that same process to end before refusing (`worker_still_running`, or `worker_state_unconfirmed`
  when its end could not be confirmed because the note disappeared, became invalid, or the process could not be judged). After writing its own note,
  start reads it back and stops before opening any seats with `worker_note_replaced` if another start replaced the
  note or the file could not be read back: check `paseo plugin ls`, make sure only one daemon uses the storage
  folder, and start or reload the plugin again if no process is running. On systems without `/proc`, any old note is
  removed and start goes on without this check.
- At start every `active` seat opens without a tool call. A seat that cannot open is retried, after
  one second at first and at most every minute, and does not affect the others.
- At stop every lease is released and every seat is kept. If the process is killed, the next start
  recovers the leases. A damaged lease file is refused (`malformed_lease`) and kept: make sure that no
  other process uses the seat, then delete the file.
- Stopping waits at most 1.5 seconds for requests, tool calls and `rooms` commands in flight, because Paseo ends the
  process after two. The shim sends a call that got no answer to the next process.
  A seat that still waits then keeps its lease, and the next start recovers it.
- A seat that the connector stops for good, for example after its credential was revoked, is
  reported in `paseo plugin logs paseo-rooms` and is not reopened until the next start.

## Credential renewal

The connector renews a credential in its last 24 hours. The room service replaces the old credential
in one step and returns the new one once, so an answer that is never saved costs the seat.

- A renewal starts only right after a successful poll, and not once the plugin is stopping. A seat that
  does not poll because its unread events are at the limit may renew without one.
- If the process ends during a renewal, the next start asks the room service whether the old credential
  still works. If it does, the seat opens and renews again.
- If it does not, the log says that the seat needs a new invitation. This happens when the renewal took
  effect but its answer did not arrive before the process ended. The plugin cannot prevent it.
- If a renewal fails while the plugin runs, the connector makes the same check at once. If the old credential
  still works, the seat goes on, and the plugin waits before the next renewal: one second at first, then twice
  as long each time, at most five minutes, and shorter again just before the credential expires. The seat polls
  meanwhile.
- If no renewal has succeeded two hours after the last 24 hours began, this is a fault: `rooms status` says "the
  connection has not been renewed", how much time is left and what to do, "Room requests" says it too, and the
  incident record below gets the cause `local.renewal_overdue`. By then more than twenty tries have failed, and
  22 hours are left to ask for a new invitation. The fault goes away after a renewal that succeeds. If the plugin was
  off when the last 24 hours began, it first has ten minutes to renew.
- The room service alone decides how long a credential is valid: the plugin uses the end that the service gave with it.
  If the plugin is off, or the agent is archived, until that end, nothing renews the credential. It has expired then, the
  seat stops, and only a new invitation helps. If the plugin starts again before the end, it renews after its first poll.

## Incident files

The plugin reports its state as files that other programs on the same computer can read. The format is
[incident contract v1](contract/incident-contract-v1.md). This version writes its health file and the records of
its local faults.

The health file is `~/.local/state/incidents/v1/producers/paseo-rooms/<Paseo server id>/health.json`.
`PASEO_ROOMS_HOME` does not move it. Every 60 seconds the plugin evaluates every seat, writes the records that
changed and then the health file:

- `last_successful_poll` is the connector's own time of the last poll that worked. The connector keeps it in
  memory, so it is `null` after a start or a reconnect until a poll works.
- A seat that is being moved is written with `expected: true`, because nobody receives its messages meanwhile. Any other
  `paused` seat is written with `expected: false`. Its reason is `agent_archived` if the saved connection has
  that `reason`, otherwise `paused`.
- A seat whose agent left its room (`disconnect_from_room` or `rooms disconnect`) is not in the file.
- At start the plugin reads the old file first and logs since when there were no checks.
- If the file cannot be written, or its content would break the contract, the old file stays. The reason is in
  `paseo plugin logs paseo-rooms`, and the polling goes on.

### Faults

A record is a file in `records/` next to the health file. An agent has at most one open record of each kind:

| Kind | Cause | When |
| --- | --- | --- |
| `not-receiving` | `local.polling_stopped` | No successful poll for ten minutes |
| | `local.seat_stopped` | The connector stopped for good, for example after the credential was revoked |
| | `local.inbox_full` | The unread events are at their limit, so nothing new arrives |
| | `local.renewal_overdue` | The credential ends in less than 22 hours and could not be renewed. The seat still receives until then |
| `handover-failed` | `local.wake_failed` | A message is not handed over after its reminder, or it cannot be proven, saved or found in a damaged list |
| | `local.wake_refused` | The agent's model or app refused at least three wakes in a row. The tries go on (see "A refused turn") |
| | `local.body_missing` | The room no longer gives a message, before or after the agent was told. Nobody can tell then whose it is, so it can be the agent's own |

- The causes of `not-receiving` need no message: a seat is checked also when nobody writes.
- The ten minutes count only while the plugin runs. After a start, or a gap of more than two ticks as in a
  computer's sleep, they begin again, and the poll must be seen to fail after the gap.
- `local.renewal_overdue` needs a new invitation in time, not a repair of the polling. While it lasts, the card of the
  record has two more fields: `expires_at`, the end of the credential, and `needed`, which is `new_invitation`. If the
  credential then expires, `local.seat_stopped` joins the same record, and a reader that alerts once per record does not
  alert again. The contract has no kind of its own for a fault that is still to come, so this uses the nearest one.
- `local.wake_refused` is about the agent, so it ends when the agent finishes a turn or reads with `ac_messages` or `ac_files`,
  although its messages may still be unread.
  After the last try `local.wake_failed` takes its place in the same record. If that record was open already for another
  message, a reader that alerts once per record does not alert again.
- A busy agent, one that waits for a permission and a paused seat are no faults.
- A record is closed when its faults have been gone for ten minutes of good checks, and at once when the agent
  leaves the room or the plugin is removed or disabled. A pause closes `not-receiving` at once. `handover-failed`
  stays open during a pause, because its messages are still not handed over. After a restart an open record goes on.
- A message that is no longer listed counts as handed over only if its seven days had not passed. Otherwise the
  record ends as `outcome_unknown`.
- Readers skip a file of more than 1 MiB. So a record names at most 2,500 waiting messages, and one entry,
  `more-messages`, stands for all others. A record that had to use it ends as `outcome_unknown`. An own file that
  readers skip is named in the log at the start.
- The plugin changes only its own records. A record that cannot be written is tried again at the next tick, and the
  log says why. Nothing deletes closed records yet.

**Removing or disabling the plugin** sets `state` to `retired`, so no program warns about it. Switching off
all plugins does the same. The plugin does this while it stops, by reading Paseo's `config.json`. It cannot
do it if it is not running at that moment, for example after a crash or while the daemon is stopped, or if
that file cannot be read. Then delete the folder `producers/paseo-rooms/<Paseo server id>` yourself. The id is in
`<PASEO_HOME or ~/.paseo>/server-id`.

**A script that
starts a throwaway Paseo daemon must set `INCIDENTS_ROOT_FOR_TESTS`** to an absolute path in its own folder,
so that a test never causes a real alert. `npm test` runs every script here that starts a daemon against a
fake `paseo` command and fails if it does not.

## The connector

`server/connector/cowork-mcp.txt` is the unchanged build of
[`au-cowork-personal`](../au-cowork-personal), pinned by version and sha256 in `pin.mjs`. It is stored
as text because Paseo does not tell a plugin where its folder is. To move to the version in this
repository, build it there and run `npm run vendor-connector`. A build of another version than its
`package.json` is refused.

## Tests

```sh
npm test
npm run check:page
PASEO_BIN=/path/to/paseo npm run check:daemon
PASEO_BIN=/path/to/paseo npm run check:files
PASEO_BIN=/path/to/paseo npm run check:handover
PASEO_BIN=/path/to/paseo npm run check:requests
PASEO_BIN=/path/to/paseo npm run check:rooms
PASEO_BIN=/path/to/paseo npm run check:wakes
PASEO_BIN=/path/to/paseo npm run check:release
```

`check:page` shows the page in a headless Firefox with an invented conversation, in four widths, light and dark, and
presses its buttons; with a folder as argument it leaves pictures there. The others start a throwaway daemon with its
own home, port and storage and a fake room on localhost, and delete them at the end. `check:daemon` checks restarts, kills, interrupted renewals and
an open shim. `check:files` has real Claude, Codex and OpenCode agents, with a stand-in for the model and no login, send
and save a file of 2 MiB with the command, and checks that agents in a sandbox get the refusal that says what to do
instead. It runs on Linux and needs those three programs in the `PATH`. Antigravity needs a login, so it is not part of this. `check:handover` cancels turns and kills the plugin and the daemon after a message was
read, and checks that one queued notice or reminder brings it back. The result says whether a reminder was seen. `check:rooms` connects agents of a stand-in provider, without a model or a login, and
searches the process list, the logs and every file for the links. It also moves a connection, from an open and from an
archived agent, and searches for the credentials. `check:requests` opens the page "Room requests" in the web app of the
daemon, closes and reopens rows there, checks that the chosen room stays, and with `PREVIOUS_PLUGIN` goes back to an older plugin folder and forward again.
`check:wakes` counts the wakes of a busy
agent across restarts, checks an archived agent, and has closed agents woken through the CLI after a restart
of the daemon. `check:release` builds a release bundle, installs it as `INSTALL.md` says, rolls it back and installs it
again. All need `node` 22.18 or newer; those with a daemon also need `openssl`.

The tests of the guards also need a Node that only root can change, such as `/usr/bin/node`, because the plugin refuses
any other one while its guards are on. With a Node in your home folder, for example from `nvm`, these tests fail and say
so. Run them with the Node of the system: `PATH=/usr/bin:$PATH npm test`.
