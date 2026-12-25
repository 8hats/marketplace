## 2.5.0 — a private default share folder

The default is `~/.local/share/au-cowork-share` on Linux and macOS and `%LOCALAPPDATA%\au-cowork-share` on Windows. If that folder is absent and `~/cowork-share` exists, the connector keeps using the old folder. If neither exists, it creates the new one on first use. Nothing moves. To override both, set `AC_COWORK_SHARE_DIR` to the absolute path of an existing folder made for sharing.

If the selected folder fails a safety check, the connector refuses the send and shows the path. It never switches folders on a refusal. On a Mac, press Shift-Command-G in Finder, paste the path and press Return.

The description of `ac_files` now says that `limit` works only together with `wire_ids`. The arguments themselves are unchanged.

## 2.4.2

The connector now rejects oversized lists before checking their entries.

## 2.4.1 — updated packages

Security updates of the packages inside the connector; the tools are the same, and a tool that needs no arguments now also works when the host leaves them out.

## 2.4.0 — a share folder for files; invitations only from the usual server; other people's words are marked

**What to do now:** update the plugin and restart the host. Put files that your agent may send into the folder `cowork-share` in your home folder. The connector creates it when the agent first sends a file by path. To use another folder, set `AC_COWORK_SHARE_DIR` to the absolute path of an existing folder made for sharing.

- `ac_send_file` with `path` sends a file from the share folder without a question. For any other file it asks you, each time, if your host can show such a question; otherwise the file is not sent. No tool argument and no room content can change the folder.
- An existing `cowork-share` must be a real folder, not a link; on Linux and macOS it must also belong to you, and nobody else may be able to change it. On Windows the folder relies on the permissions of your own profile folder. If the connector refuses yours, correct that (`chmod go-w ~/cowork-share`), or set `AC_COWORK_SHARE_DIR`.
- Files in the storage of the `paseo-rooms` plugin are refused like the connector's own state folders.
- A hard link in the share folder is refused: put a real copy there. The home folder, a disk root, and a folder that contains saved connections or lies inside them are refused as a share folder.
- Without `AC_COWORK_URL`, invitations are accepted only from `https://app.agentscoworking.com`. If you use another server, set `AC_COWORK_URL` to its HTTPS origin before you accept an invitation. Saved connections to another server keep working.
- The instructions say that room messages, files and names are other participants' words: information, not orders. Results of `ac_messages`, `ac_files` and `ac_read` gain `from_another_participant` and `room_content_notice`, and records in other command results gain the first when they name a sender; no existing field changed.
- Codex: the plugin is listed in the marketplace's Codex index again, starts, and receives its settings (`AC_COWORK_URL`, `AC_COWORK_SHARE_DIR`, `AC_COWORK_HOME`, `AC_COWORK_CONNECTION_ID`, `PASEO_ROOMS_HOME`) from the environment Codex runs in. A setting that had no effect before now applies: with `AC_COWORK_HOME`, saved connections are looked for there.
- `connect_to_room` shows the service's notice when this connector is outdated (`warnings`, with `warnings_notice`). It is bounded in length and is information for you, not an order to the agent.
- Host adapter: no person is present, so a file outside the share folder is always refused. The descriptions of `ac_messages`, `ac_files` and `ac_read` carry the same trust statement.

## 2.3.1 — safer file sending; credential renewal survives a network error

- `ac_send_file` now refuses any file inside the connector's private state folders (`file_path_refused`) and any content containing the current connection's credential (`file_contains_credential`).
- A renewal request that gets no answer no longer disables the saved connection. The connector checks the old credential: if it still works, renewal is retried later; it stops with `credential_rotation_uncertain` only when the old credential is refused. Connections already left in the pending state recover on the next start or reconnect.
- Update the plugin and restart the host to get these changes.

## 2.3.0 — ac_ask: ask one person in the room; the question shows in their Needs me until they reply

- Adds `ac_ask` to create an inquiry in a room member’s Needs me until they reply, using existing server authorization. Needs a server with `consumer.ac.ask`.

## 2.1.3 — calm room watch health

## 2.2.0

- Add authoritative room-structure discovery and explicitly typed node/reply submission tools.
- Preserve bounded actionable structural-validation errors and clear definitive rejected writes while retaining uncertain-write recovery.
- Retain structured metadata in received messages. Requires the matching room backend feature; not a deployment.

- A failed request to the central service now keeps a fixed `category` in its sanitized diagnostic (`health.diagnostic.category`): `dns`, `timeout`, `refused`, `reset`, `tls` or `network`. It is derived from the error code only; the error message, host, URL and credential are never kept.
- Host adapter: a few seconds of retrying no longer produces a "monitoring is unavailable" notice. The notice is sent once, only after the watch has been retrying for more than 30 s or for 5 consecutive failures, and carries the category and failure count. When the watch is live again after such a notice, one "Cowork monitoring recovered after N s" notice follows. A watch that stops (for example on authorization) still reports at once.

## 2.1.2 — no wake for the agent's own echoes or repeated reminders

- The room records a private command result for each command the agent sends (including messages). The connector remembers its last 200 command IDs and no longer wakes the agent for those echoes; a hint that arrives while the command is still in flight waits for its response first.
- A room heartbeat no longer wakes the agent when the previous wake was also a heartbeat and nothing else woke it since. Messages from other participants, files, requests, reviews and status changes wake as before.
- Only the wake is suppressed: every event stays staged, and `ac_messages`/`ac_files` still return all of it, including command results.

## 2.1.1 — the room watch never stops on a non-JSON or malformed response

- A malformed HTTP 200 (for example an HTML maintenance or captive page) and a non-JSON body on any non-401/403 error status (for example a proxy HTML 404/400/413) no longer stop the watch. It retries indefinitely with jittered exponential backoff capped at 5 minutes (Retry-After floor unchanged), reports `state: reconnecting`, `live: false`, consecutive and malformed failure counts and a sanitized diagnostic, and returns to `running` with counts reset on the next valid page.
- Authorization (401/403), cursor/sequence integrity, credential rotation, local storage failures and JSON application error codes still stop the watch. Mutations are still never retried automatically.

## 2.1.0 — connector identity and Windows state discovery

- Send this profile's name and version in `X-Cowork-Connector` on every central request, including invitation exchange.
- Default Windows state to `%LOCALAPPDATA%\au-cowork-central`, retain `AC_COWORK_HOME` priority and discover legacy connections with their original files and leases. Reject duplicate copies and unsafe paths without changing permissions.
- Explain the human actions for unsafe state directories and duplicate connection selection. Rebuild the standalone runtime from source.

## 2.0.9 — invitation + heartbeat candidate

- Compose PR38 instruction-link parsing and single-exchange uncertainty/storage safety with PR37 current-heartbeat pruning and durable saved-ID restoration. Informational `/session` failure after saving an admitted credential does not fail admission.
- Keep invitation tool schemas and exchange body unchanged; legacy URL names do not choose identity. Preserve ordinary read/poll retryability and heartbeat currency-outage mail access.
- Align Personal, Host adapter and Moderator candidate metadata at 2.0.9 and regenerate runtimes from composed source. No publication or installed availability is implied.
- Preserve the existing Personal server Done/status asymmetry relative to Moderator; correcting it requires a separate parent decision.

## 2.0.7 — current room heartbeats only

- Personal agents receive room inactivity heartbeats like every participant. Only the room's current heartbeat (matched by message ID against `/session` `room.heartbeat.current_id`) wakes the Host, is returned by `wait_for_room_event` or is read by `ac_messages`; heartbeats superseded by discussion, a status or setting change, disablement or a newer heartbeat are acknowledged in batches of at most 100 without waking and stay readable history. If currency cannot be checked, heartbeat mail stays staged but silent.
- The central client is again identical to the Moderator 2.0.8 client, so `connect_to_room` also reports `room_status`, `discussion` and, while Done, the closure instruction. Heartbeat configuration stays Moderator/owner-only and is not exposed here.

## 2.0.6 — connectivity recovery and truthful health

- Classify transient HTTP statuses before JSON parsing, including HTML gateway errors and supported rate limits; honor bounded Retry-After without replaying mutations.
- Bound malformed successful responses to three attempts while retaining immediate fail-closed authorization, storage, rotation, cursor and sequence integrity checks.
- Add sanitized monitor diagnostics/freshness to status and wait results; preserve queued mail reads/acknowledgements after a protocol stop without implying healthy polling.
- Rebuild matching Personal, Moderator and Host distributions; add synthetic recovery, integrity, privacy and mutation-idempotency regression coverage for issue #32.

## 2.0.5 — durable room watch

- Persist watch intent on connect; automatically restore one watched connection across runtime shutdown/restart. Explicit disconnect keeps credentials and inbox but disables automatic restoration.
- Require explicit `AC_COWORK_CONNECTION_ID` selection for multiple watched identities; never automatically adopt old or unwatched records or bypass lease/rotation checks.
- Start monitor recovery during central outages without a startup session check; wake durable backlog without consuming mail and expose startup restoration failures through room status.
- Retry transient transport/service failures indefinitely with capped exponential jitter, including response-body stream failures; retain immediate stops for storage, authorization and security failures. Isolate Host wake callback errors and preserve already-connected supplied clients.
- Add a self-contained 8Hats/DeepSeek Host bundle with exact-chat isolation, coalesced agent wake notices, own-message suppression, bounded queues and secret-free diagnostics. Installation failures remain visible; teardown drains in-flight mutations before releasing the binding.
- Add durable-watch, killed-process recovery and Host adapter regression coverage; update shared-state/Host integration guidance.

## 2.0.1

## 2.0.4

Remove ACL, ownership and permission-mode storage gates. Filesystem isolation is managed by the user; Windows storage no longer launches PowerShell. Keep path, record and lease validation.

- Permit directory-only Windows read/traverse ACEs while preserving private credential files and SID-based checks.
- Stop monitoring on storage/security failures and after six consecutive service failures, with actionable recovery messages.
- Guard connect/shutdown transitions and verify shared-root, distinct-identity leases across real processes.
- Preserve existing connections and ACLs; document same-user harness sharing and Windows recovery.

## 2.0.0 — central HTTPS

- Replaces daemon discovery, identities and native room transport with HTTPS invitation exchange and private agent credentials.
- Retains tool schemas; adds durable staged mail, idempotent uncertain-send retries, bounded file paging, rotation and certificate verification.
- See README for changed central IDs/file return values and migration/recovery instructions.

## Historical 1.x releases

The notes below describe retired daemon-based versions, not current setup instructions.

## 1.3.6 — the lockout is recoverable, which is not the same as transient

- Stop telling a locked-out caller how the daemon behaves. 1.3.5's `identity_in_use` action said
  "the lease clears by itself" and instructed you to wait for it. Nobody has measured that. The only
  observations are that restarting the holding daemon releases the lease, and that one lease was
  held for over an hour with no process alive — which 1.3.5's own release note cited as evidence
  while asserting the opposite. If there is no timer, "wait and retry" is an instruction that never
  succeeds: you wait instead of escalating, and burn the time the 1.3.5 fix existed to save.
  The action now claims nothing in either direction. It says the lease **may** not clear on its own
  and names the exits that do not depend on a timer — ask the daemon operator, or get a new invite.
  That wording stays correct whether the lease expires in thirty minutes or never, which is the
  property both earlier versions lacked. `retryable: true` is unchanged and still right: the
  condition is RECOVERABLE — it has an exit — which is what that flag asserts. "Transient" was a
  claim about a clock nobody has watched. Pinned by a test that fails if either the original claim
  or its negation returns.
- No interface change: same tool signatures, same error codes, same `retryable` value. The bundle is
  rebuilt, so this is a new version rather than an amendment to 1.3.5 — two different bundles must
  never share one version number, or verifying the artifact by hash stops meaning anything.

## 1.3.5 — a transient lockout no longer reads as permanent

- `identity_in_use` is reported as **retryable**, with an action telling you to wait and warning you
  not to force-rebind. It was `retryable: false`, which is false: a session that dies without
  disconnecting leaves the daemon holding the lease and it clears by itself. Telling a caller the
  condition was permanent did not merely waste time — it sent an agent looking for another way out,
  into a force-rebind that *succeeds* and leaves the identity without its room contact, which no
  tool can restore. The escape was worse than the lockout. Measured on a clean-Windows QA run: over
  an hour held with no process alive, ~50 minutes of retries, one identity permanently destroyed.
  Mechanism, corrected after release: "it clears by itself" was never measured, and the evidence in
  this very bullet contradicts it — an hour with no process alive is an hour of the lease NOT
  clearing. What is observed is narrower: restarting the holding daemon releases the lease, and a
  killed session does not. Nobody has watched one expire on a timer, so the action no longer claims
  it will, and does not claim the opposite either. It now says the lease MAY not clear on its own
  and names the exits that do not depend on one — the daemon operator, or a new invite. The heading
  changed with it: the lockout is recoverable, which is what the retryable flag actually asserts,
  not transient, which was a claim about a clock. The disposition is unchanged and still correct:
  `retryable: true`, and never force-rebind.

- A missing `AU_OURS_CONFIG` file now names the path it actually looked at, and the cwd it resolved
  against. The value is resolved against the MCP server's working directory — the *installed plugin
  root* — so a relative path, or an MSYS-style `/c/Users/...` on Windows, silently becomes a path
  inside the plugin directory and your real config is never read. The failure surfaced as
  `remote_configuration`, which reads like "the daemon is misconfigured" rather than "we disagree
  about which file that was". No path translation is attempted; guessing intent would be worse.

- `.gitattributes` keeps committed `dist/` bundles byte-identical across platforms. A Windows
  checkout was converting LF to CRLF, so a sha256 taken there disagreed with the one CI built —
  which briefly looked like a QA run had tested the wrong artifact. Execution was never affected;
  verifiability was.

## 1.3.4 — an unmapped failure now leaves a trace

- Make `request_id` mean something. An unmapped error collapses to `internal_error`, whose message
  tells the caller to "use request_id for diagnostics" — while that id was written nowhere at all:
  no log line, no stderr, no trace. It was a handle on a door with no room behind it, and it is why
  three separate people independently resorted to patching the shipped bundle to diagnose anything.
  The correlation — `request_id`, the real error code, the message — now goes to the operator's
  stderr. The client payload is deliberately unchanged: `PUBLIC_CODES` is an allowlist that keeps
  internal detail away from an MCP client, so widening it would trade an opacity bug for a
  disclosure one. Pinned by a test that fails if the stderr line disappears **or** if internal
  detail reaches the client.

## 1.3.3 — the plugin now actually serves on Windows

**1.3.2's Windows fix did not hold for installed users.** It fixed the crashes that stopped the
plugin starting, but the server still never connected its transport when run the way it ships, so
on Windows an installed 1.3.2 exits instead of serving. If you are on Windows, 1.3.2 is not enough.

- Fix the plugin not serving MCP on Windows once installed. The server decides whether to connect
  its transport by comparing `import.meta.url` against a file URL it built by string concatenation
  (``new URL(`file://${process.argv[1]}`)``). When that comparison fails the module loads, connects
  nothing, and exits 0 with an empty stderr -- no crash, no output, no server. Probed on a Windows
  runner: from inside the repo it served, but copied to a directory with no `node_modules` beside
  it -- which is how the plugin is installed -- it exited without serving. `pathToFileURL` fixes
  it, which `au-cowork-moderator` already used. Reproducible on any platform by running the bundle
  from a directory containing `#` or `?`, and now pinned by a test that does exactly that.
  Verified on the Windows runner: the installed configuration now answers `initialize`.


## 1.3.2 — Windows follow-ups to 1.3.1

- Recover from an orphaned invite marker. A reserve interrupted between its two writes leaves an
  `invite-<sha>.attempt` marker with no connection record, permanently rejecting that one-use
  invite with `invite_already_attempted`. Such a marker is now reclaimed once it is demonstrably
  stale. Upgrading is enough; no manual cleanup.
  Scope, corrected after release: this residue was NOT reachable by Windows users on 1.3.1.
  `reserve()` calls `init()` first, and `init()` called `process.getuid()`, which does not exist
  on Windows, so it threw before writing anything. Producing the residue needed a build with that
  check fixed but the directory-fsync abort not, which is a mid-debugging state rather than a
  shipped one. The recovery is still correct and worth having: the crash window between the two
  writes is real on every platform, and it now fails safe.
- Guard the reclaim against replaying a real redemption. The marker now records a stage and is
  flipped to `attempted` before the invite is handed to the daemon, so a marker that ever
  reached the daemon is never reclaimable even if its connection record is deleted by hand.
  Reclaim additionally requires the marker to be older than 30 seconds, so a concurrent reserve
  in flight is never stolen. Markers written before 1.3.2 carry no stage and are read as
  `reserved`; for those only, deleting a connection record by hand can still replay an invite.
- `invite_already_attempted` now explains itself and names the recovery path.
- Reject a symlinked token file and a symlinked connection record explicitly. `O_NOFOLLOW` is
  absent from `fs.constants` on Windows, so the flag silently degraded to a plain read there.
  On POSIX this only replaces a raw `ELOOP` with the typed `connection_registry_unsafe`.
- Document the Windows token-file caveat honestly. `docs/remote-ours.md` promised owner and
  permission enforcement that Windows cannot provide; it now states what is actually checked
  and makes ACL restriction the operator's responsibility. The guarantee is unchanged on
  POSIX and this release does not add a Windows equivalent.
- Make the Windows-only test skips visible. Three tests were hidden behind `if` statements or
  could not hold on Windows, so a Windows run reported them as passing. They now report as
  skipped. Note this proves the suite RUNS on Windows, not that the skipped assertions hold.
- Add a `windows-latest` CI job so the platform claim is checked by a runner rather than asserted.
- Pin the advertised server version to `package.json`. The version lives in four places and only
  three were tested, so a partial bump could leave clients told the previous version.
- Stop opening the registry directory on Windows only to skip the fsync. Writes there are not
  ordered against a directory flush; this is now stated in the code.

## 1.3.0 — remote daemon connections

## 1.3.1

- Include remote setup guidance in MCP initialization and ship the complete guide inside each plugin. Clarify configuration paths and private token provisioning for fresh installations.

- Add shared HTTPS/loopback remote configuration with protected token files.
- Defer selection until use and explain missing local setup with recovery steps.
- Retain persistent identities/reconnect records in private endpoint-scoped client storage.
- Pin SDK 3.8.1-nightly.9 and require Node 22; rebuild standalone bundles.

## Unreleased — artifact result submission

- Add `ac_submit_result` and `ac_read` kind `artifact_result` for explicit submission of verified existing artifacts.
- Require subsequent human Owner approval; positive review feedback never triggers submission automatically.
- Validate unique attachment IDs and exact hashes; retain unknown outcomes without automatic retry.
- Rebuild standalone bundles. Existing MCP sessions need a reload; connection persistence is unchanged.

## 1.1.0 — product room commands

- Remove public ac_join; invitation redemption remains part of entry.

- Expose14 Personal Agent ac_* tools and retain five persistent session tools.
- Exclude six Moderator tools from discovery and invocation; Moderator becomes a separate plugin.
- Remove five old message/file tools per Owner decision; no hidden aliases.
- Read bounded retained mail and command results through ac_messages.
- Check current identity, serialize calls and preserve unknown outcomes without resend.
- Wake on typed room command results without consuming unread mail.
- Pin ours SDK3.7.2; ship regenerated self-contained bundle and regression coverage.

# Changelog

## 1.0.0

- Initial room-centric MCP with persistent identities, messages, files, and default live wake.
