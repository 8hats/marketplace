# Changes in Paseo Rooms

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
