import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import {
  cabinetSettings,
  checkHome,
  currentRecord,
  findOwnerClash,
  findShareOverlap,
} from './daemon-storage.mjs';
import { codeOf, failure, problemOf } from './failure.mjs';
import { readRegularFile } from './files.mjs';
import { cabinetPrograms, checkRuntime } from './programs.mjs';
import { usualServer } from './seats.mjs';
import { shareFolder, shimDirectory } from './shims.mjs';
import {
  createZeroLinkBudget,
  formatWrongTieError,
  inspectStorageTie,
  listFile,
  readAllListFiles,
  tieFile,
  tieStorage,
} from './storage-tie.mjs';
import { checkAgentDirectory, SEAT_DISCONNECTING, seatDirectory } from './storage.mjs';

export const PENDING_RELOAD_NOTICE = 'Guards are switched on at the next start.';
export const ALREADY_TIED_MESSAGE = 'Guards are already on for this storage.';
export const UNSUPPORTED_MESSAGE = 'Guards work only on Linux.';
const DAMAGED_TIE_NOTICE = 'The tie on disk has a problem and cannot be used at the next start. Run "rooms protect" to see it.';
const APPLIED_MESSAGE = `${PENDING_RELOAD_NOTICE} Run "paseo plugin reload paseo-rooms" at a quiet moment; connected agents will be opened again with their room tools.`;

const plain = text => String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
const FOLDER_SETTINGS = ['PASEO_HOME', 'PASEO_ROOMS_HOME', 'AC_COWORK_SHARE_DIR'];

function readGrantProvider(root, agentId) {
  try {
    const dir = shimDirectory(root, agentId);
    const bytes = readRegularFile(path.join(dir, 'grant.json'));
    if (bytes === null) return null;
    const grant = JSON.parse(bytes.toString('utf8'));
    return typeof grant?.provider === 'string' && grant.provider ? grant.provider : null;
  } catch {
    return null;
  }
}

async function detectProvider(root, agentId, paseo) {
  if (paseo?.agents?.ref) {
    try {
      const found = (await paseo.agents.ref(agentId).refresh())?.agent;
      if (typeof found?.provider === 'string' && found.provider) return found.provider;
    } catch {
      // Fall back to saved grant.json when Paseo cannot be asked.
    }
  }
  return readGrantProvider(root, agentId);
}

function inspectSeat(root, agentId, connection) {
  const safeAgent = plain(agentId);
  const label = `Agent ${safeAgent} (room "${plain(connection.room_name)}")`;
  const disconnectWayOut = `Run "rooms disconnect ${safeAgent}", then connect it again with a new link (messages this agent has not read yet are lost for it).`;
  const dir = seatDirectory(root, agentId);
  const file = path.join(dir, `${connection.connection_id}.json`);
  let bytes;
  try {
    checkAgentDirectory(dir);
    bytes = readRegularFile(file);
  } catch (error) {
    return {
      ok: false,
      code: 'unreadable_seat',
      origin: null,
      message: `${label}: seat credential cannot be read (${codeOf(error)}).`,
    };
  }
  if (bytes === null) {
    return {
      ok: false,
      code: 'unreadable_seat',
      origin: null,
      message: `${label}: seat credential file is missing. ${disconnectWayOut}`,
    };
  }
  let row;
  try {
    row = JSON.parse(bytes.toString('utf8'));
  } catch {
    return {
      ok: false,
      code: 'unreadable_seat',
      origin: null,
      message: `${label}: seat credential is not valid JSON. ${disconnectWayOut}`,
    };
  }
  if (!row || typeof row !== 'object' || typeof row.origin !== 'string' || !row.origin) {
    return {
      ok: false,
      code: 'unreadable_seat',
      origin: null,
      message: `${label}: seat credential does not record a valid room server. ${disconnectWayOut}`,
    };
  }
  if (row.origin !== usualServer) {
    return {
      ok: false,
      code: 'central_origin_mismatch',
      origin: row.origin,
      message: `${label}: saved room server ${plain(row.origin)} is not ${usualServer}. Guards support only ${usualServer}. ${disconnectWayOut}`,
    };
  }
  return { ok: true, origin: row.origin };
}

function hasExistingTieOrList(root, homeRaw) {
  let tieExists = false;
  try {
    fs.lstatSync(tieFile(root));
    tieExists = true;
  } catch (error) {
    tieExists = error.code !== 'ENOENT';
  }
  if (tieExists) return true;
  if (!homeRaw) return false;
  try {
    fs.lstatSync(listFile(homeRaw, root));
    return true;
  } catch (error) {
    return error.code !== 'ENOENT';
  }
}

function resolveHomeRaw(cabinetHome) {
  if (cabinetHome !== undefined) return { ok: true, value: cabinetHome };
  try {
    return { ok: true, value: userInfo().homedir };
  } catch {
    return {
      ok: false,
      error: failure('unsafe_daemon_record', 'This account has no entry in the system, so Rooms cannot find its home folder for the tie list.'),
    };
  }
}

function formatReportText(report) {
  const lines = [
    'Rooms protect report',
    `  Paseo home: ${report.paseo_home ? plain(report.paseo_home) : '(missing or invalid)'}${report.server_id ? ` (server id: ${plain(report.server_id)})` : ''}`,
    `  Storage: ${plain(report.storage)}`,
    `  Share folder: ${report.share_folder ? plain(report.share_folder) : '(invalid)'}`,
    `  Seats (${report.seats.length}):`,
  ];
  if (report.seats.length === 0) {
    lines.push('    (none)');
  } else {
    for (const seat of report.seats) {
      const details = [
        seat.state === 'disconnecting' ? 'disconnecting' : `server: ${seat.origin ? plain(seat.origin) : 'unreadable'}`,
        seat.provider ? `provider: ${plain(seat.provider)}` : null,
      ].filter(Boolean).join(', ');
      lines.push(`    - ${plain(seat.agent_id)}  "${plain(seat.room_name)}" (${details})`);
    }
  }
  lines.push('');
  lines.push(`A (room service): ${report.a.ok ? `ok (${usualServer})` : 'REFUSED, see below'}`);
  lines.push(`Settings: ${report.settings.ok ? 'ok' : 'REFUSED, see below'}`);
  if (report.b.ok) {
    lines.push(`B (Node & folders): ok (Node: ${plain(report.b.node)}; home: ${plain(report.b.home)})`);
    if (report.b.paseo_cli) {
      lines.push(`  Paseo command: ok (${plain(report.b.paseo_cli)})`);
    }
  } else {
    lines.push('B (Node & folders): REFUSED, see below');
  }
  lines.push(`C (Codex): ${report.c.note}`);
  if (report.c.codex_note) lines.push(`  ${report.c.codex_note}`);
  lines.push(`D (PASEO_CLI): ${report.d.note}`);
  lines.push(`E (tie list & overlap): ${report.e.ok ? `ok (${report.e.other_storages} other tied storage(s) checked)` : 'REFUSED, see below'}`);
  return lines.join('\n');
}

/**
 * Creates the `rooms protect` handler (R5) for a running plugin instance.
 * All tying goes through `tieStorage` from `storage-tie.mjs`; nothing about tie or list files is written here.
 */
export function createProtect({
  root,
  env = process.env,
  cabinetHome,
  bindings,
  initialState,
  tieOptions = {},
  programOptions = {},
  getPaseo = () => null,
  onApplyRequest,
  onApplyEnter,
  onApplyExit,
  log = () => {},
}) {
  let pendingReload = false;
  let applyTail = Promise.resolve();

  const serializeApply = work => {
    const previous = applyTail;
    const gate = Promise.withResolvers();
    applyTail = gate.promise;
    return (async () => {
      await previous;
      try {
        return await work();
      } finally {
        gate.resolve();
      }
    })();
  };

  async function check(sharedBudget = null) {
    const zeroLinkBudget = sharedBudget ?? createZeroLinkBudget(tieOptions.zeroLinkBudgetOptions);
    const platform = tieOptions.platform ?? process.platform;
    if (initialState === 'unsupported' || platform !== 'linux') {
      return { state: 'unsupported', can_protect: false, message: UNSUPPORTED_MESSAGE };
    }
    if (initialState === 'tied') {
      return { state: 'tied', can_protect: false, message: ALREADY_TIED_MESSAGE };
    }

    const homeInfo = resolveHomeRaw(cabinetHome);

    // Re-check live tie state on disk (R1).
    try {
      const live = inspectStorageTie({ env, cabinetHome, ...tieOptions, zeroLinkBudget });
      if (live.state === 'unsupported') {
        return { state: 'unsupported', can_protect: false, message: UNSUPPORTED_MESSAGE };
      }
      if (live.state === 'tied' || live.state === 'unfinished') {
        pendingReload = true;
        return { state: 'pending_reload', can_protect: false, message: PENDING_RELOAD_NOTICE };
      }
      pendingReload = false;
    } catch (error) {
      const problem = problemOf(error);
      if (hasExistingTieOrList(root, homeInfo.ok ? homeInfo.value : null)) {
        return { state: 'wrong_tie', can_protect: false, code: problem.code, message: problem.message };
      }
      pendingReload = false;
      // If R1.2 / records folder failed before untied could be returned, refuse cleanly.
      return {
        state: 'refused',
        can_protect: false,
        code: problem.code,
        message: problem.message,
        refusals: [{ section: 'settings', code: problem.code, message: problem.message }],
        report: null,
      };
    }

    const refusals = [];
    const addRefusal = (section, code, message, extra = {}) => {
      refusals.push({ section, code, message, ...extra });
    };

    // Guard A — room service setting.
    const aErrors = [];
    if (env.AC_COWORK_URL && ![usualServer, usualServer + '/'].includes(env.AC_COWORK_URL)) {
      const msg = `Remove AC_COWORK_URL from the daemon environment. Guards support only ${usualServer}.`;
      aErrors.push(msg);
      addRefusal('A', 'central_origin_mismatch', msg);
    }

    // Settings — account home (refused first before other folder/runtime checks).
    const settingsErrors = [];
    let homeSafe = false;
    let resolvedHome = null;
    if (!homeInfo.ok) {
      const problem = problemOf(homeInfo.error);
      settingsErrors.push(problem.message);
      addRefusal('settings', problem.code, problem.message);
    } else {
      try {
        checkHome(homeInfo.value);
        homeSafe = true;
        resolvedHome = path.resolve(homeInfo.value);
      } catch (error) {
        const problem = problemOf(error);
        settingsErrors.push(problem.message);
        addRefusal('settings', problem.code, problem.message);
      }
    }

    // Settings — folder settings with cabinetSettings.
    let normEnv = null;
    let folderSettingsOk = true;
    for (const name of FOLDER_SETTINGS) {
      if (env[name] === undefined) continue;
      try {
        cabinetSettings({ [name]: env[name] });
      } catch (error) {
        folderSettingsOk = false;
        const problem = problemOf(error);
        settingsErrors.push(problem.message);
        addRefusal('settings', problem.code, problem.message);
      }
    }
    if (folderSettingsOk) {
      normEnv = cabinetSettings(env);
    }

    // Seats & Guard A (saved server and readability) + provider detection for C.
    const bound = bindings.list().slice().sort((left, right) => (
      left.agentId.localeCompare(right.agentId) || left.connection.connection_id.localeCompare(right.connection.connection_id)
    ));
    const paseo = getPaseo();
    const seatEntries = [];
    for (const { agentId, connection } of bound) {
      const disconnecting = connection.reason === SEAT_DISCONNECTING;
      const checkedSeat = disconnecting ? { ok: true, origin: null } : inspectSeat(root, agentId, connection);
      const provider = disconnecting ? null : await detectProvider(root, agentId, paseo);
      if (!checkedSeat.ok) {
        aErrors.push(checkedSeat.message);
        addRefusal('A', checkedSeat.code, checkedSeat.message, { agent_id: agentId });
      }
      seatEntries.push({
        agent_id: agentId,
        connection_id: connection.connection_id,
        room_id: connection.room_id,
        room_name: connection.room_name,
        state: disconnecting ? 'disconnecting' : connection.state,
        origin: checkedSeat.origin,
        provider,
      });
    }

    // Guard B — folders above storage, Node, and Paseo command.
    const bErrors = [];
    try {
      checkRuntime(root, {
        ...(programOptions.io ? { io: programOptions.io } : {}),
        ...(programOptions.account ? { account: programOptions.account } : {}),
      });
    } catch (error) {
      const problem = problemOf(error);
      bErrors.push(problem.message);
      addRefusal('B', problem.code, problem.message);
    }
    const programs = cabinetPrograms({ ...programOptions, log: () => {} });
    if (!programs.node) {
      const msg = String(programs.launcherError ?? 'No safe Node interpreter found.').replace(/^node_not_found:\s*/, '');
      bErrors.push(msg);
      addRefusal('B', 'node_not_found', msg);
    } else if (!programs.script) {
      const reason = (programs.reason ?? String(programs.launcherError ?? 'Cannot identify the running CLI.').replace(/^paseo_cli_not_found:\s*/, '')).trim().replace(/[.!?]*$/, '');
      const msg = `${reason}. With the guards on, messages would not wake agents after a start of Paseo until the first activity. Nothing was changed, and this storage goes on as before. After the repair, run "rooms protect" again.`;
      bErrors.push(msg);
      addRefusal('B', 'paseo_cli_not_found', msg);
    }

    // Resolve share folder and current Paseo record (Settings / E).
    let share = null;
    let actual = null;
    if (homeSafe && normEnv) {
      share = shareFolder(normEnv, { home: resolvedHome });
      try {
        actual = currentRecord(root, normEnv, share);
      } catch (error) {
        const problem = problemOf(error);
        settingsErrors.push(problem.message);
        addRefusal('settings', problem.code, problem.message);
      }
    }

    // Guard E — tie list files, owner uniqueness, and share/storage overlap.
    const eErrors = [];
    let otherStorages = 0;
    let listSnapshot = [];
    if (homeSafe && actual) {
      const allLists = readAllListFiles(resolvedHome, { zeroLinkBudget, ...(tieOptions.io ? { io: tieOptions.io } : {}) });
      const ownListPath = listFile(resolvedHome, root);
      const ownListInfo = allLists.byPath.get(ownListPath) ?? { status: 'missing', path: ownListPath };
      const tieInfo = { status: 'missing', path: tieFile(root) };
      let eError = null;
      if (allLists.folderFaults.length > 0 || allLists.fileFaults.length > 0) {
        eError = formatWrongTieError({
          root,
          home: resolvedHome,
          currentHome: actual.daemon_home,
          currentServerId: actual.server_id,
          actual,
          tieInfo,
          ownListInfo,
          allLists,
          forTieStep: true,
        });
      } else {
        const proposedEntries = [
          ...allLists.entries.filter(entry => entry.record.storage !== root),
          { path: null, name: null, record: actual, isProposed: true },
        ];
        const ownerClash = findOwnerClash(proposedEntries);
        if (ownerClash) {
          eError = formatWrongTieError({
            root,
            home: resolvedHome,
            currentHome: actual.daemon_home,
            currentServerId: actual.server_id,
            actual,
            tieInfo,
            ownListInfo,
            allLists,
            ownerClash,
            forTieStep: true,
          });
        } else {
          const shareCheck = findShareOverlap(proposedEntries);
          if (!shareCheck.ok) {
            eError = formatWrongTieError({
              root,
              home: resolvedHome,
              currentHome: actual.daemon_home,
              currentServerId: actual.server_id,
              actual,
              tieInfo,
              ownListInfo,
              allLists,
              shareOverlap: shareCheck,
              forTieStep: true,
            });
          } else {
            otherStorages = allLists.entries.filter(entry => entry.record.storage !== root).length;
            listSnapshot = allLists.entries.map(entry => ({ name: entry.name, raw: entry.raw }));
          }
        }
      }
      if (eError) {
        const problem = problemOf(eError);
        eErrors.push(problem.message);
        addRefusal('E', problem.code, problem.message);
      }
    } else if (!homeSafe) {
      eErrors.push('skipped because the account home folder is unsafe');
    } else {
      eErrors.push('skipped because Paseo home or folder settings are invalid');
    }

    // Guard C — Codex (explained, never checked or refused here).
    const codexAgents = seatEntries.filter(seat => seat.provider === 'codex').map(seat => seat.agent_id).sort();
    const cSection = {
      checked: false,
      codex_agents: codexAgents,
      note: 'checked when a file is sent, not here: only then is the running Codex known.',
      codex_note: codexAgents.length > 0
        ? `Codex seats (${codexAgents.map(plain).join(', ')}): files are sent by path only from a Codex that nobody but root can change; the shell command remains otherwise.`
        : null,
    };

    // Guard D — PASEO_CLI.
    const paseoCliSet = env.PASEO_CLI !== undefined && env.PASEO_CLI !== '';
    const dSection = {
      paseo_cli_set: paseoCliSet,
      note: paseoCliSet
        ? `PASEO_CLI (${plain(env.PASEO_CLI)}) is ignored from then on.`
        : 'PASEO_CLI is not set; no search path or PASEO_CLI override is used.',
    };

    const report = {
      paseo_home: actual?.daemon_home ?? (normEnv?.PASEO_HOME ?? (env.PASEO_HOME ?? null)),
      server_id: actual?.server_id ?? null,
      storage: root,
      share_folder: actual?.share_folder ?? (share?.folder ?? (env.AC_COWORK_SHARE_DIR ?? null)),
      seats: seatEntries.map(({ agent_id, room_name, state, origin, provider }) => ({
        agent_id,
        room_name: plain(room_name),
        state,
        origin: origin ? plain(origin) : null,
        provider: provider ? plain(provider) : null,
      })),
      a: { ok: aErrors.length === 0, room_service: usualServer, errors: aErrors },
      settings: { ok: settingsErrors.length === 0, errors: settingsErrors },
      b: {
        ok: bErrors.length === 0 && homeSafe,
        home: resolvedHome ?? (homeInfo.ok ? String(homeInfo.value) : null),
        node: programs.node ?? null,
        paseo_cli: programs.script ?? null,
        paseo_cli_warning: null,
        errors: homeSafe ? bErrors : [settingsErrors[0], ...bErrors].filter(Boolean),
      },
      c: cSection,
      d: dSection,
      e: { ok: eErrors.length === 0, other_storages: otherStorages, errors: eErrors },
    };
    report.text = formatReportText(report);

    if (refusals.length > 0) {
      return {
        state: 'refused',
        can_protect: false,
        code: refusals[0].code,
        message: refusals.map(item => item.message).join('\n\n'),
        refusals,
        report,
      };
    }

    const basis = {
      version: 1,
      actual,
      share,
      env: {
        AC_COWORK_URL: env.AC_COWORK_URL ?? null,
        PASEO_HOME: env.PASEO_HOME ?? null,
        PASEO_ROOMS_HOME: env.PASEO_ROOMS_HOME ?? null,
        AC_COWORK_SHARE_DIR: env.AC_COWORK_SHARE_DIR ?? null,
        PASEO_CLI: env.PASEO_CLI ?? null,
      },
      seats: seatEntries,
      b: {
        home: resolvedHome,
        node: programs.node,
        interpreter: programs.interpreter,
        script: programs.script ?? null,
      },
      c: cSection,
      d: dSection,
      e: { home: resolvedHome, list_files: listSnapshot },
      text: report.text,
    };
    const sha256 = createHash('sha256').update(JSON.stringify(basis)).digest('hex');

    return {
      state: 'ready',
      can_protect: true,
      report,
      sha256,
    };
  }

  function apply({ sha256 } = {}) {
    onApplyRequest?.();
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
      throw failure('invalid_request', 'Missing or invalid report digest.');
    }
    return serializeApply(async () => {
      await onApplyEnter?.();
      try {
        const zeroLinkBudget = createZeroLinkBudget(tieOptions.zeroLinkBudgetOptions);
        const current = await check(zeroLinkBudget);
        if (current.state !== 'ready') return current;
        if (current.sha256 !== sha256) {
          return {
            state: 'changed',
            can_protect: true,
            report: current.report,
            sha256: current.sha256,
          };
        }
        try {
          tieStorage({ env, cabinetHome, ...tieOptions, zeroLinkBudget });
          pendingReload = true;
        } catch (error) {
          const problem = problemOf(error);
          const homeInfo = resolveHomeRaw(cabinetHome);
          let live = null;
          try {
            live = inspectStorageTie({ env, cabinetHome, ...tieOptions, zeroLinkBudget });
          } catch {
            live = null;
          }
          if (live && (live.state === 'tied' || live.state === 'unfinished')) {
            pendingReload = true;
            throw failure(
              problem.code,
              `${problem.message}\nThe tie is on disk. ${PENDING_RELOAD_NOTICE} Run "paseo plugin reload paseo-rooms" at a quiet moment.`,
            );
          }
          if (live && (live.state === 'untied' || live.state === 'new') && !hasExistingTieOrList(root, homeInfo.ok ? homeInfo.value : null)) {
            pendingReload = false;
            throw failure(
              problem.code,
              `${problem.message}\nNothing was changed; Rooms goes on running untied.`,
            );
          }
          try {
            pendingReload = hasExistingTieOrList(root, homeInfo.ok ? homeInfo.value : null);
          } catch {
            pendingReload = true;
          }
          throw failure(
            problem.code,
            `${problem.message}\nRooms could not check whether the tie is on disk; run "rooms protect" to see its state.`,
          );
        }
        log('storage tied; guards are switched on at the next start');
        return {
          state: 'applied',
          storage: current.report.storage,
          share_folder: current.report.share_folder,
          message: APPLIED_MESSAGE,
        };
      } finally {
        onApplyExit?.();
      }
    });
  }

  function handle(request = {}) {
    if (request.action === 'check') return check();
    if (request.action === 'apply') return apply(request);
    throw failure('invalid_request', 'Unknown protect action.');
  }

  function statusNotice() {
    if (initialState !== 'untied' || !pendingReload) return null;
    try {
      const live = inspectStorageTie({ env, cabinetHome, ...tieOptions, zeroLinkBudget: createZeroLinkBudget(tieOptions.zeroLinkBudgetOptions) });
      if (live.state === 'tied' || live.state === 'unfinished') return PENDING_RELOAD_NOTICE;
      pendingReload = false;
      return null;
    } catch {
      try {
        const homeInfo = resolveHomeRaw(cabinetHome);
        if (!hasExistingTieOrList(root, homeInfo.ok ? homeInfo.value : null)) {
          pendingReload = false;
          return null;
        }
      } catch {
        // Never break `rooms status`; report truthfully that the tie has a problem.
      }
      return DAMAGED_TIE_NOTICE;
    }
  }

  return { check, apply, handle, statusNotice };
}
