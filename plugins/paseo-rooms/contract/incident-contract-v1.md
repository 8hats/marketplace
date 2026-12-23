# Incident files, contract v1

Contract version: **1.1.0** · Schema number in every file: **1**

Programs on one computer use these files to tell each other about delivery problems. A **producer**
writes its health and one file per problem (a **record**). A **notifier** reads them and decides whom
to tell. Neither calls the other, and each works without the other.

Two producers exist in v1: the room plugin (`paseo-rooms`) and a host check that notices when the
plugin has stopped (`host-check`).

This file, `incident-fixtures-v1.json` and `pin.txt` form one set. Every repository that implements
the contract keeps an identical copy. `pin.txt` holds the version and the sha256 of the other two,
and each repository's tests check its copy against it. See "Changing the contract".

Numbers marked *proposed* are not agreed yet.

## Where the files are

Root: `~/.local/state/incidents/v1/`. `~` is the home folder of the operating-system account, taken
from the account database and not from `HOME`. If the account has no entry there, that is an error, and nothing
is read or written. No other setting moves the root, also not `PASEO_ROOMS_HOME`.

| Path under the root | Content | Written by |
| --- | --- | --- |
| `producers/<producer>/<instance>/health.json` | Health of one producer instance | that producer |
| `producers/<producer>/<instance>/records/<id>.json` | One record | that producer |
| `notifier/status.json` | One line about alerts, for display | the notifier |
| `notifier/ledger/` | What the notifier has tried to send | the notifier |

- Only its owner writes into a folder. Folders have mode 0700 and files 0600.
- **Writing:** write a temporary file in the same folder, then rename it. The temporary name must not
  end in `.json`.
- **Reading:** read only regular files with the final names above. Links are not followed. A file
  above 1 MiB, one that is not UTF-8 JSON, one nested deeper than 64 levels, one that breaks a rule below, or
  one whose content names another producer, instance or id than its path is skipped and reported. Other files are
  ignored, and so is a file that disappears while it is read. One bad file never hides the others.
- **Nesting:** an object or a list is one level, and so is each object or list inside it. The file's own object is
  level 1. Levels are counted in the text of the file, so also in a field that is unknown or given twice.
- **Unknown fields are allowed** and ignored, so a producer can add one without breaking older readers.
  A record's `evidence` field is reserved for what its producer needs after a restart. No reader uses it, and in a closed
  record it holds no message ids.
- Files never contain message text, links or credentials.

**Limit: one account.** The root belongs to one operating-system account. People who share an account
share its incidents and everything the notifier is set to do with them.

### Tests and disposable daemons

`INCIDENTS_ROOT_FOR_TESTS` replaces the whole root. It must be an absolute path that is not the real root
or inside it. Any other value, also an empty one, is an error and never falls back to the real root. Every
producer and reader honours it. An installer never sets it.

The comparison is made on the folders that the two paths lead to. First `.`, `..` and repeated slashes are
removed, also two at the start. Then links are followed in the longest part of each path that exists. A link
that leads nowhere, or a part that cannot be examined, is an error.

**Every script that starts a disposable Paseo daemon must set it** in the daemon's environment. Otherwise
the daemon's plugin would write into the real root and cause a real alert. A script without it must fail
its repository's tests.

## Values

- **Time:** UTC, `2026-12-16T08:30:00Z` or with milliseconds `2026-12-16T08:30:00.000Z`, years 2000–2099.
- **Producer, kind, template:** lower-case letters, digits and `-`, starting with a letter, up to 64.
- **Instance, record id:** letters, digits, `_` and `-`, starting with a letter or digit, up to 128. Both are
  used as file names.
- **Seat:** letters, digits and `._:-`, starting with a letter or digit, up to 128. The producer chooses it and
  uses the same one in its health file and its records.
- **Text:** one line, 1 to 200 characters (Unicode code points), without U+0000–001F, U+007F–009F, U+2028 and
  U+2029.
- **Whole number:** `60` or `60.0`, at most 2^53 − 1. `true` is not a number.

`<instance>` is the Paseo serverId (kept in `$PASEO_HOME/server-id`) for the plugin, and `host` for the
host check. Two daemons are therefore two instances.

## Health file

| Field | Value |
| --- | --- |
| `schema` | `1` |
| `producer`, `instance` | As in the path |
| `version` | The producer's version, text |
| `state` | `active` or `retired` |
| `started_at`, `last_tick` | Time |
| `tick_interval_s` | Whole number, 1 to 86400 |
| `seats` | List of `{seat, expected, reason, last_successful_poll}`, each seat once. Empty for the host check |

- `expected` says whether the seat is meant to receive messages. `reason` is `watched` for an expected
  seat, and `paused`, `agent_archived` or `not_selected` for the others.
- `last_successful_poll` is a time or `null`.
- `last_tick` is written after every seat has been evaluated in that tick, never from a separate timer.
- At start a producer reads its old health file before it replaces it. That shows how long it was away.
- `retired` means that the producer was removed or disabled. Nothing is wrong, and nobody is alerted.
- A missing health file is worth a warning in a diagnostic tool. It is not an incident.

**Fresh** means that `last_tick` is at most 3 × `tick_interval_s` away from now (*proposed*), in either
direction: a tick far in the future shows a changed clock and proves nothing. Everything else is stale.
All readers use this one limit.

## Record

| Field | Value |
| --- | --- |
| `schema` | `1` |
| `id`, `producer`, `instance` | As in the path |
| `target` | What is affected, see "Kinds" |
| `kind` | See "Kinds" |
| `scope` | `local` (our side) or `remote` (the other side) |
| `causes` | List of `{code, current}`, at least one, each code once. A code is `local.<name>` or `remote.<name>`. `current` is `true` or `false`, see "Causes" |
| `opened_at`, `updated_at` | Time |
| `revision` | Whole number from 1, one higher with each change |
| `state` | `open`, `recovered`, `outcome_unknown` or `tracking_changed` |
| `alert` | `{eligible_at, hold_reason, group}`, each may be `null` |
| `seats` | `null`, or the list of seats that a `room-receiving-stopped` record covers |
| `card` | `{template, fields}`. `fields` holds only whole numbers, texts (a time is a text), `true`, `false` or `null`, under names of lower-case letters, digits and `_`, starting with a letter, up to 64. See "Cards" |

**One scope per record.** Every cause code must start with the record's own scope. A local and a remote
fault are two records. A mixed record is refused.

**One open record per target and scope.** A further fault of the same target is added to the causes of its open
record. This is a duty of the producer. A reader cannot see it in one file.

Order records by `revision`. The times come from the computer's clock, which may be set back.

### Causes

A record keeps every cause it ever had. `current` says which of them count now: `true` while the fault is there or
its end is not proven yet, `false` once it has ended or its evidence is out of reach. A message names only the
current causes. In a closed record no cause is current.

### State

A record starts as `open` and ends in exactly one of three states. The end state is final, and
`updated_at` is then the time of closing. A later fault opens a new record.

| State | Meaning |
| --- | --- |
| `recovered` | Positive evidence for every cause, and 10 continuous minutes of fresh checks without a fault |
| `outcome_unknown` | The same 10 minutes without a fault, but evidence for a cause can no longer be had |
| `tracking_changed` | The target is no longer watched, or no longer meant to receive, or its instance was retired or removed |

### Alert

The producer alone decides whether and when a record may cause an alert. The notifier obeys.

- `eligible_at`: an alert is allowed from this time on. It may be in the future. `null`: no alert.
- `hold_reason` says why an open record is held back: `clearing` (no known fault is left and the producer
  is making sure of it), `asleep` (the other agent reports that it sleeps) or `access_changed` (we may no
  longer see the evidence). `eligible_at` is then `null`. If the fault returns, so does `eligible_at`.
- A record that is not `open` has `eligible_at: null` and is not `clearing` or `asleep`.
- `group` links the records that describe one "not receiving" outage: `not_receiving:<plugin instance>`.

A notifier sends only for a record that is `open` with `eligible_at` reached, and reads it again
immediately before sending.

- It sends nothing for a **retired** instance. For `room-receiving-stopped` that is the plugin instance in
  `target`, whose health file is read for this: the record's own instance is `host`, which says nothing about the
  plugin. A target whose folder is gone counts as retired. One whose health file is missing or skipped does not.
  Nothing is sent either for a record whose own producer is retired.
- If the health of the record's own producer is missing or not fresh, the alert is still sent, and the message says
  that the state is unverified.
- **One attempt per record.** A record for which a message was sent, or may have been sent (`uncertain`), is never
  announced again. Nothing below changes that.

### Kinds

| `kind` | Producer | Scope | `target` | `group` | `seats` |
| --- | --- | --- | --- | --- | --- |
| `not-receiving`: a seat of ours does not get messages | `paseo-rooms` | `local` | The seat | `not_receiving:<its own instance>` | `null` |
| `room-receiving-stopped`: the host check found a plugin stopped | `host-check`, instance `host` | `local` | The plugin's instance | `not_receiving:<target>` | The expected seats in the plugin's health file when the record opened, at least one |
| `handover-failed`: a message did not reach our agent | `paseo-rooms` | `local` | `<seat>/handover` | `null` | `null` |
| `remote-delivery`: the other side does not confirm, is gone, or cannot be checked | `paseo-rooms` | `remote` | The watched membership, same form as a seat | `null` | `null` |

A record of one of these kinds from another producer is refused. `host-check` has the one instance `host`, also in
its health file.

Any other kind is valid from any producer, with `group: null` and `seats: null`. A notifier records such a kind,
or an unknown card template, and does not send it.

Causes in use: `local.polling_stopped`, `local.seat_stopped`, `local.inbox_full` (`not-receiving`);
`local.tick_stale` (`room-receiving-stopped`); `local.wake_failed`, `local.body_missing` (`handover-failed`);
`remote.acknowledgement_overdue`, `remote.seat_removed`, `remote.seat_replaced`, `remote.receipts_unknown`,
`remote.presence_unknown`, `remote.roster_unknown` (`remote-delivery`). A reader accepts any other name too.

`handover-failed` has its own target, so it stays open when its seat is paused and the seat's
`not-receiving` record closes.

### Cards

`card` says which approved text a message uses and what goes into it. Each template belongs to the kind of the same
name and has these fields, all present. A further field is ignored.

| Template | Field | Value |
| --- | --- | --- |
| all four | `since` | Time: when the earliest of the record's causes began |
| `not-receiving`, `handover-failed`, `remote-delivery` | `room`, `seat` | Text or `null`: their display names, `null` if not known |
| `handover-failed` | `messages` | Whole number from 0: messages that did not reach our agent and are still waiting |
| `remote-delivery` | `messages` | The same for overdue messages, or `null` if the record is not about messages |
| `room-receiving-stopped` | `seats` | Whole number from 1: the length of the record's `seats` |

Room and seat names are written by other people. The current causes are in `causes` and not in the card.

### Not receiving: one alert per seat

- A `not-receiving` record is about one seat. A `room-receiving-stopped` record is about every seat in its `seats`.
- An alert that was sent, or may have been sent, **covers** the seats named in its message. For each seat the cover
  ends when the record that caused the alert closes, or its file is gone or skipped.
- The cover by a `room-receiving-stopped` record also counts only while the health of the host check is `active` and
  fresh. If that health is stale, retired, missing or skipped, or the folder of the host check is gone, the record
  covers nothing, because nobody is left to close it. This frees the seats only: the host record itself is not
  announced again.
- A record of this group is not announced if **every** seat it concerns is already covered. If one seat is
  not covered, it is announced.
- Records of this group that become due in the same notifier run go out as one message.
- **Suppression.** While a `room-receiving-stopped` record about a plugin instance is open, also on hold, and the
  health of the host check is `active` and fresh, no `local` record of that plugin instance is announced. These
  records stay open and are judged again in the next run. `remote` records are not affected.
- When a seat's `expected` becomes `false`, its producer closes the seat's open `not-receiving` record as
  `tracking_changed`. When the instance retires, it closes all of them.

### Keeping

A producer deletes a closed record 30 days after it closed (*proposed*). The notifier keeps a ledger entry for
90 days (*proposed*) after the **record closed**, or after it first found the record's file gone. The time of the
alert does not count: an entry stays for as long as its record is open, so a long problem never looks new.

## Notifier files

`status.json` is `{schema, written_at, fresh_until, line}`: `1`, two times and a text. A display shows
`line` unchanged before `fresh_until`, and nothing afterwards or when the file is missing.

Ledger entries are keyed by producer, instance and record id, and covered seats by plugin instance, seat and
the record that caused the alert. Their format is the notifier's own.

## Errors

A checker returns a list of `<place>: <code>`, and the same list in every implementation.

1. A file that is not an object, or whose `schema` is not `1`, has one error: `(top): invalid`,
   `schema: missing` or `schema: unsupported`.
2. Then every field is checked alone. A field has the code `missing` or `invalid`. A repeated seat or cause
   code has the code `duplicate`.
3. Only if all fields are right, the rules between fields are checked:

| Place | Code | Rule |
| --- | --- | --- |
| `causes[n].code` | `mixed_scope` | The code starts with the record's `scope` |
| `seats[n].reason` | `expected_mismatch` | `watched` exactly when `expected` is `true` |
| `causes[n].current` | `not_open` | `false` unless the record is open |
| `causes[n].current` | `held` | `false` while an open record is `clearing` or `access_changed` |
| `alert.hold_reason` | `no_current_cause` | An open record without a current cause is `clearing` or `access_changed` |
| `producer` | `kind_mismatch` | The producer of this kind |
| `instance` | `producer_mismatch` | `host` for `host-check`, in records and health |
| `seats` | `producer_mismatch` | Empty in the health of `host-check` |
| `scope` | `kind_mismatch` | The scope of this kind |
| `target` | `kind_mismatch` | The form of target of this kind |
| `alert.group` | `kind_mismatch` | The group of this kind |
| `seats` | `kind_mismatch` | A list exactly for `room-receiving-stopped` |
| `alert.eligible_at` | `not_open` | `null` unless the record is open |
| `alert.hold_reason` | `not_open` | Not `clearing` or `asleep` unless the record is open |
| `alert.eligible_at` | `held` | `null` while there is a `hold_reason` |
| `card.template` | `kind_mismatch` | One of the four templates only with the kind of the same name |
| `card.fields.<name>` | `template_mismatch` | Present and of its type, for the four templates |

A reader of the folders adds, with the place `(file)`: `not_regular`, `too_large`, `unreadable`, `not_json` and
`wrong_place` (the content names another producer, instance or id than the path). `NaN` and `Infinity` are not JSON,
and a file nested deeper than 64 levels is `not_json` too.

## Changing the contract

- An addition that old readers can ignore raises the second or third number of the version. A change that
  makes a valid file invalid, or gives a field another meaning, is v2: a new schema number and a new root.
- Change the text, the fixtures and `pin.txt` together, and copy all three to every repository. Equal
  sha256 values in the pins mean equal contracts.
- The shared cases include `announcing`: which records a notifier may announce. A program that is no notifier checks
  only that the files in these cases are valid.

| Version | Change |
| --- | --- |
| 1.1.0 | `causes[n].current`; fields of each card template; producer of each kind; nesting limit; links and `//` in the test root; error without an account entry; end of cover and suppression when the host check is gone; retirement read from the target; ledger kept from the closing. Some files valid in 1.0.0 are refused. It is not v2 only because no program had written or read such a file yet |
| 1.0.0 | First version, never in use |
