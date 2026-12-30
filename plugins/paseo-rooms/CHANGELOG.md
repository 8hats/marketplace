# Changes in Paseo Rooms

## 0.7.1

- **A file no longer goes to another agent's room.** Antigravity keeps the texts of the room tools in one place for all its chats, and these texts held a personal command for files. So a chat could send a file to the room of the chat that was opened last, under that agent's name. Now the command of another agent is refused before anything is read, sent or saved (`other_agent`), and the texts hold no command. An agent gets its own command in the answer of `ac_send_file` with `path`, `ac_files` (now also when the list is empty), or `ac_read` with `kind: "history"`. A shell without `PASEO_AGENT_ID` skips this check: your own terminal, or an agent whose program or older Paseo hides it. In a `tmux` that another agent started, the command of that agent runs, and the agent's own is refused.
- A command that an agent is to run stands in a line of its own at the end of the answer. Before, a full stop followed it, and Claude copied that too and needed a second try.
- The `chmod` command for a folder that others may write to now stands in quotes, so that the full stop after it is not copied.
- With guards off, commands that agents kept from before the update go on working, but now run the new program with this check. An old program that cannot be replaced is deleted, and its commands no longer run. With guards on, old commands do not run, as before.
- After the update, a chat gets the new texts with the first message that finds it idle: no turn is running, and neither it nor its helpers work in the background.
- When the "Room requests" page opens, the white flash comes less often: the page is covered in the colour of the app's theme until it has drawn itself.
- When Paseo has emptied the "Room requests" page, the page now loads again by itself instead of staying empty.
- `room_requests_record` now also takes `requests` and `answers` when the model wrote the list as text with JSON in it, as seen in OpenCode. Until now such a call was refused, so on "Room requests" the messages of that chat stayed unsorted and its answers were not noted. All limits and checks stay the same.
- When `room_requests_record` cannot find a message, it now names the id. For the reply of an answer it also says that a file does not count and to give the id of the message that went with the file.

## 0.7.0

0.6.0 was not published. If you come from 0.5.0, the changes listed under 0.6.0 are new for you too.

- The "Room requests" page now shows real author names and plain status words instead of dashes and "Unknown", keeps folded rows quiet unless something needs attention, and leaves opened groups open across automatic refreshes. The notice that wakes an agent now also names authors for whom the room gives only a display name.
- Only requests and wishes recorded by the agent (or rows reopened by a person) now count as waiting; unsorted messages stand in their own folded section with a notice bar above the list, and single recorded requests with an unnoted linked reply stand in a folded "Replied, not noted as the answer" section.
- When more than one agent is connected, the room selector now lists each room with its agent's name in the room and its open-request and unsorted counts, picking the active room with the most open requests (or the newest hand-over) by default and keeping the room steady while the page is open.
- Choosing a room in the selector is now remembered across a new load of the app (stored in `page-choice.json`, removed on `rooms disconnect`) and opens first while that room is active and either has open requests or no other active room has any.
- Older unsorted messages from the other side stay counted in the local notes even after 200 newer entries arrive and can be loaded on request (at most 100 older messages; the others when some of these are answered or closed, or found to ask nothing); notes of unsorted messages stay until sorted or marked, or 90 days after being found gone from the room.
- Unsorted messages from the other side from before our agent joined the room are no longer counted or shown (unless already handed over, sorted, or marked); when the join time is known, "What the list covers" notes how many were skipped, and when it is not certain, a plain line below the unsorted bar says so.
- Going back to 0.5.0 or 0.6.0 deletes the notes of unsorted messages that were handed over more than 90 days ago. After the next update such a message is counted again only if it is among the newest 200 entries of the room.
- The red bar on the "Room requests" page now says in one plain sentence how many files, messages and results of room commands our agent may not have read and how old the oldest one is, and says in plain words when the room did not give the content of a message or file. Both used to show internal codes.
- When guards are off because the Paseo command would be refused, the "Room requests" page now shows a calm notice that points to `rooms protect` instead of a repair command. `rooms status`, `rooms connect` and the start log keep the full details.
- The JSON of `rooms requests <agent>` changes too: unsorted messages are no longer in the group `us` or `them` but in the new group `unsorted`; `replied` and `uncounted` are new groups; `joined_at` and `unsorted_older` are new fields; and `from.name` is also filled when the room gives only a display name.

## 0.6.0

There is now one plugin release instead of separate ordinary and Cabinet editions. The first three points below apply when guards are on (Linux tied storages); the others apply with or without guards, and those about tying concern Linux only.

- Any connected agent opened while Node or the launcher is unsafe is now remembered and gets its room tools after the repair without needing a manual reload or a turn of its own, also when it is still starting at that moment (within about 30 seconds; after that, with the next message or after its next turn). Working agents, those waiting for a permission, and those with background work are not interrupted: if a room message is waiting, they get their tools and then the message once free; without a waiting message, they get their tools after their next turn ends free of permissions and background work.
- The same root-only rule as for Codex now holds for Node outside your home: it must be the running Paseo process's Node, a native program named `node`, outside your home and outside any Git repository (normal, worktree or bare), with only letters, digits and `_ . / + -` in its path, and only root may be able to change it and every folder above it without a link on the way. Until now only `/usr/bin/node` and `/usr/local/bin/node` were accepted.
- A Paseo command or plugin worker outside your home is now also refused inside a bare Git repository.
- One plugin package now replaces the separate ordinary and Cabinet editions (`--cabinet` and `server/check-activation.mjs` are removed). On Linux, a new empty storage is tied to its Paseo daemon automatically when the Paseo installation passes the checks (recording the tie in `daemon.json` in the storage folder and in `~/.8hats-packages/paseo-rooms-records/ties/`) and runs with guards on; a new storage below an unsafe folder does not start at all (see README). Non-Linux systems run without guards.
- An existing storage from 0.5.0 without a tie keeps running without guards as before, logs a start notice, and shows the same notice at the end of `rooms status` pointing to `rooms protect`.
- New `rooms protect` command checks an untied storage against the guards, prints a report (explaining the Codex and `PASEO_CLI` rules), asks for `yes` in a terminal, and ties the storage so guards switch on at the next plugin reload.
- When the Paseo installation has unsafe permissions or cannot be started with guards on, a new empty storage stays untied (so messages still wake agents without activity), `rooms protect` refuses without changing anything until the reported problem is repaired (with one combined `chmod` line for writable paths), and `rooms status`, `rooms connect`, and the "Room requests" page show the notice (or, when guards are already on, the fault and repair) directly.
- Fixed a race in tie/list record inspection (`inspectRecordFile`) where a list file deleted or replaced between `open` and `fstat` (`nlink === 0`) was mistakenly reported as an unsafe hard-link count; it now closes the file, waits briefly in 5 ms steps up to one shared 200 ms limit per outer action (start, `rooms protect`, `rooms status`, or file send check), and re-opens and re-checks the file itself (link, kind, owner, mode, and link count on the open file descriptor; the parent folder is checked once before reading the list files), refusing immediately with no wait on 2 or more links as before.
- An agent that was connected while it had work running in the background now also gets its room tools when a room message waits for it and that work has ended, and then the message. Until now it had to take a turn first.
- The plugin now records its running process in `runtime/worker.json` with the same start time as `health.json`. If an earlier recorded process is still running, start waits up to two seconds for that same process to end before refusing (`worker_still_running`, or `worker_state_unconfirmed` when its end could not be confirmed); if the note cannot be written, start refuses (`worker_note_unwritable`). After writing its note, start reads it back and stops before opening any seats with `worker_note_replaced` if another start replaced the note or the file could not be read back (check `paseo plugin ls`, make sure only one daemon uses the storage folder, and start or reload the plugin again if none is running). On systems without `/proc`, it removes any old note and starts as before.
- On startup, the plugin now clears seat leases left behind by its ended predecessor (including when that process id was reused by another program, or when the seat is gone), once the process note and health file confirm that predecessor has ended.
- `rooms disconnect` now marks a connection as disconnecting before closing its seat (including during a move), refuses new room calls and request marks meanwhile, waits at most five seconds before answering `disconnect_in_progress` while finishing in the background without cutting a running call, takes over dead-process leases without deleting foreign leases, keeps the connection when the lease cannot be released or the credential cannot be deleted, so the command can be repeated (the answer says whether the credential is still there), shows the unfinished state in `rooms status`, and tries once at every start to finish a marked disconnect, which works when no living process holds the lease.
- The "Room requests" page now shows an agent that waits for its room tools and any launcher fault as a fault instead of healthy, in the same words as `rooms status` where they fit (with the full agent id in `paseo agent reload`, and naming the repair directly when the launcher is unavailable), and an agent archived while waiting for its room tools now shows as waiting for its next open instead of working.
- The `rooms` command now waits up to five seconds for the plugin socket while the plugin is starting or reloading (re-reading `runtime/owner.json` for the new token before each attempt, never repeating a request once connected), and ends at once if Paseo's `config.json` shows the plugin is disabled or removed.
- While an agent works in a turn that has received messages from the room, the room can now show the author of each message that the agent is working. The plugin sends only the ids of these messages, at most 50, every 30 seconds until the turn ends, and never what the agent does. It does so only if the room service says that it supports this, and it has no setting of its own for it.
- When a storage tie refusal prints `mv -n` steps to put an old tie aside, the follow-up lines now say to check `paseo plugin ls`, run `paseo plugin reload paseo-rooms` if listed or repeat the install command if not, and then run `rooms protect`, ending with a plain sentence rather than a command.
- When a person's prompt cuts off a room wake turn and then fails before the agent answers or calls a tool, Rooms normally adds one sentence to the next notice (or sends one short standalone automatic notice if no other notice follows and the agent is free with an empty queue and no newer turn) asking the agent to answer the person's last message. This does not always happen: for example not after Rooms was restarted in between, and not a second time if that notice is cut off too.

## 0.5.0

Both editions change.

- New page "Room requests" in the side bar of the Paseo app. It shows what is still open in the room of one connected agent, one row for each request, with the original text, who sent it and when, and how far the message got. A person closes and reopens rows there. Paseo asks once on each device whether the plugin may run in the app; the page is there after "Allow".
- The same with the `rooms` command: `requests`, `close` and `reopen`.
- Connected agents get the tool `room_requests_record`. With it an agent says what a message asks for and which message answered it. It can neither close a row nor take one off the list. An agent that is already open gets the tool when it is opened again.
- All of this is kept on your computer, in the new folder `requests/` of the plugin's storage. Nothing is sent to the room. An older version leaves the folder alone, so you can go back and forward again without losing it.

## 0.4.2

The last point concerns both editions, the others only the Cabinet edition.

- A closed agent that waited for its room tools and was opened while Node or the launcher was unsafe now gets them after the repair, with the next message or `rooms status`. Until now you had to reload it or send it a message.
- An agent whose room tools are from before a plugin update no longer gets the advice to be opened again while Node or the launcher is unsafe: that would take its working room tools away. The refusal now names the repair that comes first.
- Such an agent is also told at once that it must be opened again, when it names a file by its path. Until now the answer named a shell command that the update had deleted.
- `rooms move` now also tries again when a file of the new agent cannot be read for a while.

## 0.4.1

Only the Cabinet edition changes. The ordinary plugin works as in 0.4.0.

- Paseo may now be installed in any folder outside your home, for example `/opt/tools`. Only root may be able to change the CLI, the running plugin worker and every folder above them. Until now only `/usr/lib` and `/usr/local/lib` were accepted.
- The same holds for Codex as the sandbox that reads a file for an agent. It must be the running program, a native program named `codex`, outside your home and outside a Git repository. Until now only `/usr/bin/codex` and `/usr/local/bin/codex` were accepted.
- Still refused: a program that another user can write or replace, one behind a link, and a Codex in your home.
- Node outside your home must still be `/usr/bin/node` or `/usr/local/bin/node`.
