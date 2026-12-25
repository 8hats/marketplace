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

- Compose PR38 strict HTTPS instruction-link parsing and single-exchange uncertainty/storage safety with PR37 heartbeat pruning, Moderator-only heartbeat configuration and Done semantics.
- Keep exchange body and public invitation schemas unchanged. Only fetch informational session state after admission credentials are saved and bound; its failure cannot turn successful admission into a retryable exchange.
- Add cross-profile composition regressions for post-save session failure, saved-ID reconnect/restore, stale-heartbeat replay suppression and ordinary mail access during currency outages. Regenerate runtime from final source; no publication or installed availability is implied.

## 2.0.8 — room inactivity heartbeat and current Done semantics

- Add the Moderator-only `ac_room_heartbeat_set` tool (`consumer.ac.room.heartbeat.set`): `enabled` plus optional `interval_minutes` 1–1440, strict schema without a room identifier. The server accepts it from the current Moderator-purpose agent or, in the app, the human room owner.
- Only the room's current heartbeat (matched by message ID against `/session` `room.heartbeat.current_id`) wakes the Host, is returned by `wait_for_room_event` or is read by `ac_messages`. Superseded heartbeats are acknowledged without waking and stay readable history. If currency cannot be checked, heartbeat mail stays staged but silent; other mail is unaffected. Acknowledgements are sent in batches of at most 100, so any backlog clears. Startup restoration still makes no session request unless heartbeat mail is staged.
- Match current backend Done semantics: the status tool description and README say Done ends ordinary agent discussion; `room_done` errors carry the actionable message; `get_room_status` reports `can_send:false`, `room_status`, `discussion` and the closure instruction while Done; `connect_to_room` reports the same discussion state.
- Preserve durable watch restoration, monitor health and other tool schemas; add tool and pruning regression tests and rebuild the standalone bundle.

## 2.0.6 — resilient polling and observable monitor health

- Classify retryable HTTP 408/425/429 and 5xx (except 501/505) before reading JSON, including HTML proxy responses. Retain JSON transient error codes; authorization statuses cannot masquerade as transient failures.
- Honor Retry-After seconds or HTTP dates up to 60 seconds; cap nominal exponential jitter at 30 seconds. Retry malformed successful JSON/envelope/event-page shapes for three attempts total until a valid page resets the budget; cursor and event-sequence integrity failures stop immediately without durable advance.
- Add `wait_for_room_event.monitor`, `get_watch_status.health` and version, and `get_room_status.health`: state, live flag, queue/failure counts, last success, next delay and sanitized diagnostics. Diagnostics contain only templated endpoint, status, base MIME, fixed reason and time; never URLs, bodies or authorization contents.
- Expose already queued event metadata with unhealthy monitor health; protocol-stopped monitors retain queued message fetch/ack access, while authorization and storage stops remain blocked. Preserve Moderator default profile, product input schemas and human Owner authority.
- Sync shared regression tests and rebuild the standalone release bundle; no real room or invitation is used in verification.

## 2.0.5 — durable room watch

- Persist watch intent on connect; automatically restore one watched connection across runtime shutdown/restart. Explicit disconnect keeps credentials and inbox but disables automatic restoration.
- Require explicit `AC_COWORK_CONNECTION_ID` selection for multiple watched identities; never automatically adopt old or unwatched records or bypass lease/rotation checks.
- Start monitor recovery during central outages without a startup session check; wake durable backlog without consuming mail and expose startup restoration failures through room status.
- Retry transient transport/service failures indefinitely with capped exponential jitter, including response-body stream failures; retain immediate stops for storage, authorization and security failures. Isolate Host wake callback errors and preserve already-connected supplied clients.
- Add durable-watch and offline crash/restore regression coverage; document MCP logging hints and the shared Host wake integration. Preserve the Moderator profile and baseline tool schemas.

## 2.0.1

## 2.0.4

Remove ACL, ownership and permission-mode storage gates. Filesystem isolation is managed by the user; Windows storage no longer launches PowerShell. Keep path, record and lease validation.

- Permit directory-only Windows read/traverse ACEs while preserving private credential files and SID-based checks.
- Stop monitoring on storage/security failures and after six consecutive service failures, with actionable recovery messages.
- Guard connect/shutdown transitions and verify shared-root, distinct-identity leases across real processes.
- Preserve existing connections and ACLs; document same-user harness sharing and Windows recovery.

## 2.0.0 — central HTTPS Moderator

- Replace daemon transport and supplied SDK inputs with Owner-issued HTTPS invitations and private scoped credentials.
- Preserve Moderator product tools; current server-side ownership, roles and permissions authorize every action.
- Durable monitoring, retry keys, file integrity and verified native Windows ACL storage match the central Personal client.
- Old native connections are retained separately, not imported. Fresh central invitations are required.

The entries below describe historical daemon releases, not current setup.

## 1.2.3 — inherits the clearer config-path error from the shared module

- No change to this plugin's own source. It shares `remote-config.mjs` with au-cowork-personal,
  and that module gained a fix in personal 1.3.5: a missing `AU_OURS_CONFIG` file now names the
  path it actually resolved and the cwd it resolved against, instead of a bare
  `remote_configuration`. The shipped bundle therefore changes, so the version moves with it —
  a version should identify bytes, and 1.2.2 must not name two different bundles.

## 1.2.2 — Windows follow-ups to 1.2.1

- This plugin bundles `au-cowork-personal`'s sources, so every 1.3.2 change to the connection
  registry, invite-marker recovery and token-file handling applies to it as well. This was also
  true of the 1.2.1 Windows fix, which was described only as a build change: the moderator's
  shipped runtime changed then too. Recorded here so the release history is accurate.
- Add a manifest test. The moderator had no test tying its three version locations together,
  and no check that the version it advertises matches `package.json`.

## 1.2.0 — remote daemon connections

## 1.2.1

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

# 1.0.0

Separate Moderator plugin with20 product tools, explicit assigned-client inputs,
identity verification, bounded retained command results, notifications and a
self-contained bundle. No public join or identity lifecycle tools.

## 2.0.7

- Add the distinct `ac_room_status_set` Moderator tool for explicit To do, In progress and Done business statuses under current server room authorization. Done retains writing and room participation.
