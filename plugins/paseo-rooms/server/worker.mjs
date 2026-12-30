import { randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';
import { failure } from './failure.mjs';
import { paseoHome, PRODUCER, serverId } from './health.mjs';
import { incidentsRoot, readHealth } from './incidents.mjs';
import { VERSION } from './version.mjs';

const WORKER_FILE = 'worker.json';
const MAX_NOTE_BYTES = 16 * 1024;
const MAX_LEASE_BYTES = 1024;
const NOFOLLOW_READ = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
// Paseo 0.22.4 waits 30 s for a plugin to initialize (runtime.js:18, 929).
// Wait a short, fixed, bounded moment for an ending earlier process, staying well below that limit.
const WAIT_PREVIOUS_MS = 2000;
const WAIT_STEP_MS = 50;
const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  if (ms > 0) Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

export const workerFile = root => path.join(root, 'runtime', WORKER_FILE);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isBootId = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
const isPidNs = value => typeof value === 'string' && /^pid:\[\d+\]$/.test(value);
const isVersion = value => typeof value === 'string' && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value) && value !== '' && [...value].length <= 200;
const isIsoTime = value => {
  if (typeof value !== 'string' || !/^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(value)) return false;
  const at = new Date(value);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 19) === value.slice(0, 19);
};

function formatSystemError(error) {
  if (!error) return 'unknown error';
  const text = String(error.message || error.code || 'unknown error');
  return error.code && !text.startsWith(error.code) ? `${error.code}: ${text}` : text;
}

const noteUnwritable = reason => failure(
  'worker_note_unwritable',
  `Cannot write runtime/worker.json (${reason}). Repair that, then start Paseo Rooms again.`,
);

const stillRunning = pid => failure(
  'worker_still_running',
  `The earlier Paseo Rooms process (PID ${pid}) is still running. Wait until it has ended, then start Paseo Rooms again. If it does not end, restart the computer.`,
);

const stateUnconfirmed = pid => failure(
  'worker_state_unconfirmed',
  `Could not confirm that the earlier Paseo Rooms process (PID ${pid}) has ended. Start Paseo Rooms again.`,
);

const noteReplaced = confirmed => failure(
  'worker_note_replaced',
  confirmed.status === 'valid'
    ? `Another Paseo Rooms process (PID ${confirmed.note.pid}) replaced runtime/worker.json during start. This process stopped before opening any seats.`
    : confirmed.status === 'unreadable'
      ? `Could not read runtime/worker.json back after writing it (${formatSystemError(confirmed.error)}). This process stopped before opening any seats.`
      : 'runtime/worker.json changed during start and no longer names this process. This process stopped before opening any seats.',
);

function isSameWorkerNote(left, right) {
  return left.schema === right.schema
    && left.pid === right.pid
    && left.start_ticks === right.start_ticks
    && left.boot_id === right.boot_id
    && left.pid_ns === right.pid_ns
    && left.version === right.version
    && left.started_at === right.started_at;
}

/**
 * Field 3 (`state`), field 20 (`num_threads`), and field 22 (`starttime`) of `/proc/<pid>/stat`.
 * Process names can contain spaces and closing parentheses, so fields start after the last `) `.
 */
export function parseProcStat(content) {
  if (typeof content !== 'string') return null;
  const close = content.lastIndexOf(') ');
  if (close < 0) return null;
  const fields = content.slice(close + 2).trim().split(/\s+/);
  // After ") ", index 0 is field 3 (state), index 17 is field 20 (num_threads), and index 19 is field 22 (starttime).
  const state = fields[0];
  const threads = fields[17];
  const startTicks = fields[19];
  if (typeof state !== 'string' || state.length !== 1) return null;
  if (typeof threads !== 'string' || !/^\d+$/.test(threads)) return null;
  if (typeof startTicks !== 'string' || !/^\d+$/.test(startTicks)) return null;
  return { state, threads, startTicks };
}

export function parseStatStartTicks(content) {
  return parseProcStat(content)?.startTicks ?? null;
}

export function isValidWorkerNote(value) {
  return isObject(value)
    && value.schema === 1
    && Number.isInteger(value.pid) && value.pid >= 1
    && typeof value.start_ticks === 'string' && /^\d+$/.test(value.start_ticks)
    && isBootId(value.boot_id)
    && isPidNs(value.pid_ns)
    && isVersion(value.version)
    && isIsoTime(value.started_at);
}

/** Reads a small regular file without following links. Returns `{ status, text?, error? }`. */
function readSmallRegularText(filename) {
  let info;
  try { info = lstatSync(filename); } catch (error) {
    if (error.code === 'ENOENT') return { status: 'missing' };
    return { status: 'unreadable', error };
  }
  if (!info.isFile()) return { status: 'not_regular' };
  if (info.size > MAX_NOTE_BYTES) return { status: 'invalid' };
  let fd;
  try {
    fd = openSync(filename, NOFOLLOW_READ);
    try {
      return { status: 'ok', text: readFileSync(fd, 'utf8') };
    } finally { closeSync(fd); }
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'missing' };
    if (error.code === 'ELOOP') return { status: 'not_regular' };
    return { status: 'unreadable', error };
  }
}

export function readWorkerNote(root) {
  const file = readSmallRegularText(workerFile(root));
  if (file.status !== 'ok') return file;
  let parsed;
  try { parsed = JSON.parse(file.text); } catch { return { status: 'invalid' }; }
  return isValidWorkerNote(parsed) ? { status: 'valid', note: parsed } : { status: 'invalid' };
}

/**
 * Reads this process's identity from `/proc`. Returns `null` on systems without a readable `/proc`
 * (for example macOS), where no process note can be made.
 */
export function readSelfIdentity(procRoot = '/proc') {
  try {
    const start_ticks = parseStatStartTicks(readFileSync(path.join(procRoot, 'self', 'stat'), 'utf8'));
    const boot_id = readFileSync(path.join(procRoot, 'sys', 'kernel', 'random', 'boot_id'), 'utf8').trim();
    const pid_ns = readlinkSync(path.join(procRoot, 'self', 'ns', 'pid'));
    if (!start_ticks || !isBootId(boot_id) || !isPidNs(pid_ns)) return null;
    return { pid: process.pid, start_ticks, boot_id, pid_ns };
  } catch { return null; }
}

/**
 * Checks whether the process described by `note` is still running, is this same process (`'self'`),
 * has ended (`'ended'`), or cannot be judged (`'unknown'`). When `/proc` itself or the target's stat
 * file cannot be read, nothing counts as ended.
 */
export function checkWorkerProcess(note, self, { procRoot = '/proc' } = {}) {
  try {
    if (!parseStatStartTicks(readFileSync(path.join(procRoot, 'self', 'stat'), 'utf8'))) return 'unknown';
  } catch { return 'unknown'; }
  if (note.boot_id !== self.boot_id) return 'ended';
  if (note.pid_ns !== self.pid_ns) return 'unknown';
  // The same process is not an old process (occurs only when tests start the plugin several times in one process).
  if (note.pid === self.pid && note.start_ticks === self.start_ticks) return 'self';
  let stat;
  try { stat = readFileSync(path.join(procRoot, String(note.pid), 'stat'), 'utf8'); } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return 'ended';
    return 'unknown';
  }
  const parsed = parseProcStat(stat);
  if (!parsed) return 'unknown';
  if (parsed.startTicks !== note.start_ticks) return 'ended';
  // A dead (X) process, or a zombie (Z) with 0 or 1 thread, keeps its /proc entry until reaped
  // but has already ended. A zombie with 2+ threads may still have another thread finishing a syscall.
  if (parsed.state === 'X' || (parsed.state === 'Z' && (parsed.threads === '0' || parsed.threads === '1'))) return 'ended';
  return 'running';
}

/** Stages a private file in `runtime/` and syncs its bytes, returning its temporary path. */
function stageNoteFile(target, content) {
  const temporary = `${target}.${randomUUID()}.tmp`;
  const bytes = Buffer.from(content);
  try {
    const handle = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      for (let offset = 0; offset < bytes.length;) offset += writeSync(handle, bytes, offset);
      fsyncSync(handle);
    } finally { closeSync(handle); }
    return temporary;
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

function commitStagedFile(temporary, target) {
  try {
    const info = lstatSync(target, { throwIfNoEntry: false });
    if (info && !info.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'not_regular' });
    renameSync(temporary, target);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* ignore */ }
    throw error;
  }
  if (process.platform === 'win32') return;
  const directory = openSync(path.dirname(target), constants.O_RDONLY);
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

/**
 * Reads `health.json` for this Paseo instance without following links in the incident tree.
 * Returns `{ status: 'valid', health }`, `{ status: 'missing' }`, `{ status: 'invalid' }`, or `{ status: 'unreadable' }`.
 */
export function readVerifiedHealth({ env = process.env, daemon = null } = {}) {
  let root, instance;
  try {
    root = incidentsRoot({ env });
    const home = daemon?.daemon_home ?? paseoHome(env);
    instance = daemon?.server_id ?? serverId(home);
  } catch { return { status: 'unreadable' }; }
  let folder = root;
  for (const part of ['producers', PRODUCER, instance]) {
    folder = path.join(folder, part);
    let info;
    try { info = lstatSync(folder); } catch (error) {
      if (error.code === 'ENOENT') return { status: 'missing' };
      return { status: 'unreadable' };
    }
    if (!info.isDirectory()) return { status: 'unreadable' };
  }
  const { value, errors } = readHealth(root, PRODUCER, instance);
  if (errors.length > 0) return { status: 'invalid' };
  if (value === null) return { status: 'missing' };
  return { status: 'valid', health: value };
}

/**
 * Whether an ended predecessor note is trustworthy enough to release its leases: if `health.json`
 * exists it must agree on the predecessor's version and start time (not the new plugin's version,
 * so updates still clear old leases); if `health.json` is absent the note must match the installed
 * plugin version; if `health.json` is damaged or unreadable the note does not count.
 */
export function noteCountsForCleanup(note, healthState, currentVersion = VERSION) {
  if (healthState.status === 'valid') {
    return note.version === healthState.health.version && note.started_at === healthState.health.started_at;
  }
  if (healthState.status === 'missing') {
    return note.version === currentVersion;
  }
  return false;
}

function isPrivateDirectory(directory) {
  let info;
  try { info = lstatSync(directory); } catch { return false; }
  if (!info.isDirectory()) return false;
  if (process.platform === 'win32') return true;
  return info.uid === process.getuid() && (info.mode & 0o077) === 0;
}

/**
 * Deletes every valid `.lease` file under `seats/*` owned by `predecessorPid`, including leases
 * whose seat credential or binding is gone. Malformed leases, links, and other PIDs stay untouched.
 */
export function clearPredecessorLeases(root, predecessorPid) {
  if (!Number.isInteger(predecessorPid) || predecessorPid < 1) return 0;
  const seatsDir = path.join(root, 'seats');
  if (!isPrivateDirectory(seatsDir)) return 0;
  let folders;
  try { folders = readdirSync(seatsDir, { withFileTypes: true }); } catch { return 0; }
  let removed = 0;
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    const seatDir = path.join(seatsDir, folder.name);
    if (!isPrivateDirectory(seatDir)) continue;
    let entries;
    try { entries = readdirSync(seatDir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.name.endsWith('.lease')) continue;
      const leasePath = path.join(seatDir, entry.name);
      let info;
      try { info = lstatSync(leasePath); } catch { continue; }
      if (!info.isFile() || info.size > MAX_LEASE_BYTES) continue;
      let text;
      try {
        const fd = openSync(leasePath, NOFOLLOW_READ);
        try { text = readFileSync(fd, 'utf8'); } finally { closeSync(fd); }
      } catch { continue; }
      let lease;
      try { lease = JSON.parse(text); } catch { continue; }
      if (!isObject(lease) || !Number.isInteger(lease.pid) || lease.pid < 1 || typeof lease.nonce !== 'string' || lease.nonce === '') continue;
      if (lease.pid !== predecessorPid) continue;
      try {
        if (!lstatSync(leasePath).isFile()) continue;
        unlinkSync(leasePath);
        removed += 1;
      } catch { /* ignore race or transient unlink error */ }
    }
  }
  return removed;
}

/**
 * Claims `runtime/worker.json` for this plugin process. Runs right after `prepareStorage(root)`,
 * before any connector, shim, or seat file is touched.
 *
 * - On systems without readable `/proc`, removes any old note (refusing only if it cannot be
 *   removed), logs one line, clears no lease, and starts normally.
 * - Otherwise, waits a short bounded moment if the old process is still running; if it keeps
 *   running or the note cannot be written, refuses to start, leaving the old note, `health.json`,
 *   leases, and tool files unchanged.
 * - When an ended predecessor note is confirmed against `health.json`, clears its leftover leases
 *   before replacing the note.
 * - After writing, reads `runtime/worker.json` again; if this process no longer stands in the
 *   note, ends the start before any seat is opened.
 */
export function claimWorker(root, { startedAt = new Date().toISOString(), version = VERSION, procRoot = '/proc', env = process.env, daemon = null, log = () => {}, afterCommit = null } = {}) {
  const target = workerFile(root);
  const self = readSelfIdentity(procRoot);
  if (!self) {
    let info = null;
    try { info = lstatSync(target); } catch (error) {
      if (error.code !== 'ENOENT') throw noteUnwritable(formatSystemError(error));
    }
    if (info) {
      if (!info.isFile()) throw noteUnwritable('not a regular file');
      try { unlinkSync(target); } catch (error) {
        if (error.code !== 'ENOENT') throw noteUnwritable(`cannot remove old note: ${formatSystemError(error)}`);
      }
    }
    log('process note disabled: /proc process information is unavailable');
    return { note: null };
  }

  const inspectExisting = () => {
    const current = readWorkerNote(root);
    if (current.status === 'not_regular') throw noteUnwritable('not a regular file');
    if (current.status === 'unreadable') throw noteUnwritable(formatSystemError(current.error));
    const state = current.status === 'valid'
      ? checkWorkerProcess(current.note, self, { procRoot })
      : null;
    return { current, state };
  };

  let { current: existing, state: previousState } = inspectExisting();
  if (existing.status === 'valid' && previousState === 'running') {
    const firstNote = existing.note;
    let firstState = previousState;
    const bothEnded = () => firstState === 'ended' && existing.status === 'valid' && previousState === 'ended';
    const deadline = performance.now() + WAIT_PREVIOUS_MS;
    while (!bothEnded()) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      sleepSync(Math.min(WAIT_STEP_MS, Math.ceil(remaining)));
      ({ current: existing, state: previousState } = inspectExisting());
      firstState = existing.status === 'valid' && isSameWorkerNote(existing.note, firstNote)
        ? previousState
        : checkWorkerProcess(firstNote, self, { procRoot });
    }
    if (!bothEnded()) {
      if (firstState === 'running') throw stillRunning(firstNote.pid);
      if (existing.status === 'valid' && previousState === 'running') throw stillRunning(existing.note.pid);
      throw stateUnconfirmed(firstState === 'ended' && existing.status === 'valid' ? existing.note.pid : firstNote.pid);
    }
  }

  if (existing.status === 'valid' && previousState === 'unknown') {
    log(`cannot verify whether earlier process (PID ${existing.note.pid}) ended; starting without clearing leases`);
  }

  const note = {
    schema: 1,
    pid: self.pid,
    start_ticks: self.start_ticks,
    boot_id: self.boot_id,
    pid_ns: self.pid_ns,
    version,
    started_at: startedAt,
  };
  const content = `${JSON.stringify(note, null, 2)}\n`;

  let temporary;
  try {
    temporary = stageNoteFile(target, content);
  } catch (error) {
    throw noteUnwritable(formatSystemError(error));
  }

  if (existing.status === 'valid' && previousState === 'ended') {
    const healthState = readVerifiedHealth({ env, daemon });
    if (noteCountsForCleanup(existing.note, healthState, version)) {
      const removed = clearPredecessorLeases(root, existing.note.pid);
      if (removed > 0) {
        log(`cleared ${removed} stale predecessor ${removed === 1 ? 'lease' : 'leases'} for PID ${existing.note.pid}`);
      }
    }
  }

  try {
    commitStagedFile(temporary, target);
  } catch (error) {
    throw noteUnwritable(error?.code === 'not_regular' ? 'not a regular file' : formatSystemError(error));
  }

  if (typeof afterCommit === 'function') afterCommit();

  const confirmed = readWorkerNote(root);
  if (confirmed.status !== 'valid' || !isSameWorkerNote(confirmed.note, note)) {
    throw noteReplaced(confirmed);
  }

  return { note };
}
