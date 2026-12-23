# Shared local state and Windows permissions

On Windows, the default is `%LOCALAPPDATA%\au-cowork-central`; existing connections in `~\.au-cowork-central` and `~\.local\share\au-cowork-central` are discovered and used in place unless `AC_COWORK_HOME` is set.

Several harnesses can use the same absolute `AC_COWORK_HOME` on one local
machine. Run their MCP servers as the OS users with access to the configured storage. Each concurrent
agent needs its own invitation and saved `connection_id`, even in the same
room. Personal and Moderator can share this directory; installing Moderator
never grants a role. Reconnect only the identity assigned to that session.
`room_name` selection fails when multiple identities have that name: use the
explicit ID from `list_rooms` (`connection_selection_required`). This also applies
when startup finds several watched identities.

If the same connection ID exists in more than one state folder,
`connection_copy_conflict` asks your human to keep one saved copy or set
`AC_COWORK_HOME` to the folder containing the copy to use; keep the other copy
privately until the connection works. Saved connections in the old folders are
not listed while `AC_COWORK_HOME` points elsewhere.

## Durable watch and startup selection

A successful connect persists `watch_enabled=true` alongside the credential and
inbox. Runtime shutdown releases the lease while preserving the watch; the next
`createRuntime` automatically restores it. Explicit `disconnect_from_room` (or
`client.disconnect()`) persists `watch_enabled=false` and prevents automatic
reconnection, without deleting credentials, staged events or mutation keys.
Old records with no watch flag are not adopted; explicitly connect your own saved
ID once to enable this behavior.

Startup selects exactly one watched record. With several watched identities in a
shared directory, configure each session's `AC_COWORK_CONNECTION_ID` with its own
watched ID. An explicit startup ID never enables an unwatched record and never
falls back to another identity. Host integrations may call
`client.restore({connection_id})`. Selection ambiguity, lease conflicts, unsafe
state and origin mismatch fail closed. A connection with a pending credential
rotation is restored, and its monitor first reads `/session` with the old
credential: accepted clears the mark, refused stops the monitor with
`credential_rotation_uncertain`, and no usable answer is retried. The MCP
runtime remains available, emits an unavailable notice and exposes the restoration
error through `get_room_status`; it does not silently pick another identity.

Restore skips the online `/session` check so a central outage does not prevent
startup recovery. Durable backlog triggers a wake without an acknowledgement or
read; use `ac_messages` and `ac_files` to consume it. Wake callback failures cannot
stop polling. MCP logging notifications are event hints only; automatic model wake
requires a Host adapter routing hints to the owning session. Notifications do not
consume mail. `get_watch_status` exposes local watch health and a secret-free state
namespace fingerprint; do not log saved credentials or `client.row`.

One connection has one process lease, one credential, and one durable inbox.
Other connections progress independently. A live lease is never stolen; a
crashed lease can be recovered only when its PID is absent. PID reuse,
unreadable/malformed leases and interrupted recovery fail closed. Never remove
a live lease. Before removing a leftover empty `<connection_id>.json.lease.recovery`
directory, stop all harnesses using that connection and verify its owner process
is gone. Preserve the JSON credential/state file.

## Filesystem isolation

The user is responsible for isolation when installing and configuring the plugin.
The plugin does not inspect ACLs, owners, permission modes or ancestor access
rights, and never launches PowerShell to validate storage. It does not rewrite
existing directory or file ACLs. Windows files inherit the directory permissions;
new POSIX directories request 0700 and files 0600 through normal creation modes.
Select permissions and OS accounts appropriate for your installation.

Paths must be absolute directories with no symlink/junction components. For
`unsafe_state_directory`, preserve existing state and repair the path; do not
change permissions. On Windows, ask your human to close the connector, set
`$env:AC_COWORK_HOME = "$env:LOCALAPPDATA\au-cowork-central"` in PowerShell and
launch the host from that same window. If still rejected, choose a private folder
outside the Codex sandbox and set `AC_COWORK_HOME` to its absolute path. Saved
records and leases must be regular files; size, record format, lease PID and
nonce checks remain enforced. Ordinary OS access errors still stop operations.
Local process leases coordinate one machine; they are not distributed locks.

## 2.0.6 polling policy and health

A path/storage failure stops monitoring and notifies waiters immediately.
`get_room_status` reports the stopped reason and `can_read/can_send=false` for
storage and authorization stops. Transport failures, HTTP 408/425/429 and 5xx
except 501/505 retry indefinitely, independently of the response body (including
HTML). JSON transient codes `central_unavailable`, `database_busy` and
`rate_limited` remain supported, but HTTP 401/403 cannot be mislabeled transient
by those codes. No manual reconnect is needed for an outage.

Jitter spans 75–125% of the exponential base, with nominal jitter capped at
30 seconds. Retry-After accepts integer seconds or an HTTP date, capped at
60 seconds, and may extend the actual delay beyond nominal jitter. A valid event
page resets failure/backoff and malformed-page counts. Malformed HTTP 200 JSON
syntax, data envelopes or event-page/events-array shapes, and non-JSON bodies on
other non-401/403 statuses (proxy, captive or maintenance pages), retry
indefinitely with jitter capped at 5 minutes; transport interruptions do not reset
the malformed count. JSON application error codes stop. Missing, invalid or backward
cursors and invalid event-sequence integrity stop immediately with no durable
cursor or staged-inbox advance. Authorization, rotation and local storage/security
failures also stop immediately.

`wait_for_room_event` adds a `monitor` snapshot; `get_watch_status` adds `health`
and `version`, and `get_room_status` adds `health`. Health includes state, `live`,
pending-event/failure counts, last success, next retry delay and diagnostics.
`live=false` while reconnecting or stopped. Diagnostics contain only templated
endpoint, HTTP status, base MIME, fixed reason and timestamp: never full URLs,
response bodies, invitations or authorization contents. Already queued event
metadata may be returned even while unsafe; this is not proof of live polling or
read authorization. Authorization and storage stops still block reads, while a
protocol-invalid stopped monitor leaves queued message fetch/ack usable.

After fixing a stopped monitor's cause, disconnect and reconnect **your saved
connection_id**, unless a credential was exposed, revoked or renewal was uncertain.
Staged events and unresolved mutation keys remain on disk; inspect uncertain
actions before retrying. If a lease cannot safely be released, restore usable
storage first and disconnect again. Do not delete the saved connection to clear
a monitoring error.

## Evidence and scope

Native Windows tests cover inherited broad ACL acceptance, unchanged directory
ACLs and junction rejection. Linux tests cover broad POSIX mode acceptance and
structural validation. Multi-process tests use isolated HTTP fixtures, with no
production credentials or rooms. Native Windows CI is required for Windows evidence.

## Sending files

`ac_send_file` refuses a file whose real location is inside a connector state
folder (the active one, the default and legacy ones, and for the Harness adapter
everything under its `stateRoot`), and any content that contains the current
connection's credential. This is not a general secret scan.
