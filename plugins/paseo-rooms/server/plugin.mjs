import path from 'node:path';
import { Calls, listTools } from './calls.mjs';
import { importConnector, installConnector } from './connector.mjs';
import { cabinetSettings, checkSend } from './daemon-storage.mjs';
import { codeOf } from './failure.mjs';
import { handoverOf, LocalFaults, pollingOf } from './faults.mjs';
import { Handover } from './handover.mjs';
import { Health } from './health.mjs';
import { Moves } from './moves.mjs';
import { cabinetPrograms, cabinetShim } from './programs.mjs';
import { PaseoCli } from './paseo-cli.mjs';
import { createProtect } from './protect.mjs';
import { Requests } from './requests.mjs';
import { installCommand, Rooms } from './rooms.mjs';
import { hasLeft, Seats } from './seats.mjs';
import { checkShim, installShim, renewShims, retireShims, SERVER_NAME, shareFolder, shimSettings, socketFile, storageFolders } from './shims.mjs';
import { ShimSocket } from './socket.mjs';
import { createZeroLinkBudget, inspectStorageTie, shellQuote, tieStorage } from './storage-tie.mjs';
import { Bindings, prepareStorage, SEAT_DISCONNECTING, storageRoot } from './storage.mjs';
import { Wakes } from './wakes.mjs';
import { claimWorker } from './worker.mjs';
import { Working } from './working.mjs';

/** The single source for the R3 notice shown in the start log and at the end of `rooms status`. */
export const GUARD_NOTICES = Object.freeze({
  untied: 'Guards are off for this storage. To switch them on, run "rooms protect" in a terminal.',
  unsupported: 'Guards are off: they work only on Linux.',
});

/** Single source for the plain-English notice on untied Linux storage when Paseo cannot start with guards on. */
export function untiedProgramNotice(programs) {
  if (!programs || programs.script) return null;
  const raw = programs.reason ?? String(programs.launcherError ?? '').replace(/^(?:paseo_cli_not_found|node_not_found):\s*/, '');
  const detail = raw.trim().replace(/[.!?]*$/, '');
  return `Guards are off for this storage because Paseo cannot be started with guards on: ${detail}. After the repair, run "rooms protect" in a terminal.`;
}

/**
 * Unsafe storage, an unreadable bindings file or a wrong connector throws here, so Paseo shows the
 * plugin as failed with the reason. The alternative is a running plugin that polls nothing.
 */
export function createPlugin({ cabinetHome, connectorSource, shimSource, commandSource, pageCalls, env = process.env, log = line => console.log(`[paseo-rooms] ${line}`), exit = code => process.exit(code), seatOptions = {}, callOptions = {}, roomsOptions = {}, wakeOptions = {}, moveOptions = {}, workerOptions = {}, tieOptions = {}, protectOptions = {}, programOptions = {}, workingOptions = {} }) {
  return function contribute(server) {
    const zeroLinkBudget = createZeroLinkBudget(tieOptions.zeroLinkBudgetOptions);
    const startTieOptions = { ...tieOptions, zeroLinkBudget };
    const inspected = inspectStorageTie({ env, cabinetHome, ...startTieOptions });
    let guarded = false, daemon = null, share, root, precheckedPrograms = null;
    const programLogs = [];
    if (inspected.state === 'unsupported' || inspected.state === 'untied') {
      root = inspected.root ?? path.resolve(storageRoot({ env }));
    } else if (inspected.state === 'new') {
      if (inspected.reason === 'storage_deleted') {
        const tied = tieStorage({ env: inspected.env, cabinetHome: inspected.home, ...startTieOptions });
        log('the storage was empty and has been tied again; a storage on another disk looks the same while that disk is not connected');
        ({ daemon, share, root } = tied);
        guarded = true;
      } else {
        const checked = cabinetPrograms({ ...programOptions, log: line => programLogs.push(line) });
        if (checked.script) {
          const tied = tieStorage({ env: inspected.env, cabinetHome: inspected.home, ...startTieOptions });
          ({ daemon, share, root } = tied);
          guarded = true;
          precheckedPrograms = checked;
        } else {
          programLogs.length = 0;
          root = inspected.root ?? path.resolve(storageRoot({ env }));
        }
      }
    } else if (inspected.state === 'unfinished') {
      const tied = tieStorage({
        env: inspected.env,
        cabinetHome: inspected.home,
        resume: true,
        existingTie: inspected.tie,
        daemon: inspected.daemon,
        share: inspected.share,
        ...startTieOptions,
      });
      ({ daemon, share, root } = tied);
      guarded = true;
    } else {
      ({ daemon, share, root } = inspected);
      guarded = true;
    }

    const rawPrograms = guarded ? (precheckedPrograms ?? cabinetPrograms({ ...programOptions, log: line => programLogs.push(line) })) : null;
    let programs = rawPrograms;
    if (rawPrograms && !rawPrograms.node) {
      const statusCommand = `node ${shellQuote(path.join(root, 'runtime', 'rooms.mjs'))} status`;
      const message = `${rawPrograms.launcherError} To check status, run "${statusCommand}".`;
      const unavailable = Object.assign(new Error(message), { code: 'node_not_found' });
      const reject = () => { throw unavailable; };
      programs = { ...rawPrograms, launcherError: message, checkNode: reject, checkCli: reject, checkSandbox: reject };
      log(message);
    } else {
      for (const line of programLogs) log(line);
    }
    const folders = () => guarded ? cabinetSettings(env) : env;
    const checkShare = guarded ? () => checkSend(daemon, path.resolve(storageRoot({ env: folders() })), folders(), cabinetHome) : undefined;
    socketFile(root);
    prepareStorage(root);
    const startedAt = new Date().toISOString();
    claimWorker(root, { startedAt, env, daemon, log, ...workerOptions });
    const bindings = new Bindings(root);
    const filename = installConnector(root, connectorSource);
    const shim = guarded && !programs.node ? null : installShim(root, guarded ? cabinetShim(shimSource, programs) : shimSource);
    if (shim && guarded) retireShims(shim, log);
    else if (shim) renewShims(shim, shimSource, log);
    // A program or a folder can become unsafe, or be repaired, while the plugin runs. Each change is logged once.
    const watched = (check, broken, repaired, known = null) => () => {
      try { check(); } catch (error) {
        if (known !== error.message) log(`${broken}: ${error.message}`);
        known = error.message;
        throw error;
      }
      if (known === null) return;
      known = null;
      repaired();
    };
    // The start has already logged why there is no launcher.
    const checkTools = guarded ? watched(() => checkShim(root, shim, programs), 'wakes wait, because the room tools cannot start', () => {
      log('wakes go on, because the room tools can start again');
      rooms.repaired();
    }, shim ? null : programs.launcherError) : undefined;
    const checkCommand = programs?.script ? watched(() => programs.checkCli(), 'wakes through the Paseo CLI wait, because it cannot be started safely',
      () => log('wakes through the Paseo CLI go on, because it can be started safely again')) : undefined;
    const checkCli = () => {
      // Without its interpreter the room tools cannot start either, and that is reported as their problem.
      try { programs.checkNode(); } catch (error) { checkTools(); throw error; }
      checkCommand();
    };
    const launcherError = () => {
      try { checkTools?.(); } catch (error) { return error.message; }
      if (checkCommand && wakes.needsCli()) {
        try { checkCli(); } catch (error) { return `${error.message} Agents are not woken between a start of Paseo and its first activity until this is repaired. No reload is needed.`; }
      }
      return programs?.launcherError;
    };
    let paseoRef = null;
    const protect = createProtect({
      root,
      env,
      cabinetHome,
      bindings,
      initialState: inspected.state === 'unsupported' ? 'unsupported' : guarded ? 'tied' : 'untied',
      tieOptions,
      getPaseo: () => paseoRef,
      log,
      ...protectOptions,
      programOptions: { ...programOptions, ...protectOptions.programOptions },
    });
    const isUntiedLinux = !guarded && inspected.state !== 'unsupported';
    const checkUntiedProgramNotice = () => {
      if (!isUntiedLinux) return null;
      if (protect.statusNotice()) return null;
      try {
        return untiedProgramNotice(cabinetPrograms({ ...programOptions, log: () => {} }));
      } catch (error) {
        if (error?.code === 'ERR_SYSTEM_ERROR') return null;
        throw error;
      }
    };
    const guardNotice = () => (inspected.state === 'unsupported' ? GUARD_NOTICES.unsupported : guarded ? null : (checkUntiedProgramNotice() ?? GUARD_NOTICES.untied));
    const protectCommand = Object.assign(request => protect.handle(request), { statusNotice: () => protect.statusNotice() });
    const requests = new Requests({ root, bindings, log });
    const handover = new Handover({ root, bindings, requests, log });
    const rooms = new Rooms({ root, bindings, handover, requests, log, checkTools, protect: protectCommand, guardNotice, token: installCommand(root, commandSource, programs?.interpreter, { env, daemon }), server: env.AC_COWORK_URL || undefined, ...roomsOptions });
    const wakes = new Wakes({ bindings, handover, log, checkTools, cli: PaseoCli.find({ root, env, cabinet: guarded, programs: programs && { ...programs, checkCli }, log }), awaitsTools: agentId => rooms.awaitsTools(agentId),
      giveTools: agentId => rooms.giveTools(agentId), recoverTools: agentId => rooms.recoverTools(agentId), ...wakeOptions });
    const working = new Working({ activity: agentId => wakes.activity(agentId), log, ...workingOptions });
    const moves = new Moves({ root, bindings, handover, wakes, log, ...moveOptions,
      onMoved: (from, to, connectionId) => { working.forget(from, connectionId); rooms.moved(from, to); faults?.close(from); }, onResumed: agentId => rooms.giveTools(agentId) });
    rooms.moves = moves;
    let faults = null;
    rooms.onDisconnected = (agentId, connection) => { void working.ended(agentId, connection.connection_id); wakes.disconnected(agentId, connection); faults?.close(agentId); };
    rooms.onWakeDelay = agentId => wakes.delayChanged(agentId);
    rooms.activity = agentId => wakes.activity(agentId);
    rooms.faults = (agentId, connection) => ({ codes: faults?.current(agentId) ?? [], isKnown: faults !== null, unread: wakes.failed(agentId, connection).length });
    rooms.isOwn = (agentId, connection, event) => wakes.isOwn(agentId, connection, event);
    rooms.noTry = (agentId, connection) => wakes.noTry(agentId, connection);
    rooms.notRead = (agentId, connection) => {
      const seat = seats?.list().find(item => item.agentId === agentId && item.connectionId === connection.connection_id);
      const staged = new Map((seat?.client?.row?.staged ?? []).map(event => [event.event_id, event.at]));
      const counts = { messages: 0, files: 0, commands: 0 };
      const seen = new Set();
      let oldestAt = null, oldestMs = Infinity;
      const noteTime = value => {
        if (typeof value !== 'string') return;
        const ms = Date.parse(value);
        if (Number.isFinite(ms) && ms < oldestMs) { oldestMs = ms; oldestAt = value; }
      };
      const add = (id, kind, at) => {
        noteTime(at);
        if (seen.has(id)) return;
        seen.add(id);
        if (kind === 'attachment') counts.files++;
        else if (kind === 'command') counts.commands++;
        else counts.messages++;
      };
      for (const item of wakes.failed(agentId, connection)) {
        add(item.id, item.kind, item.given ? item.since : staged.get(item.event_id));
      }
      for (const item of handover.problems(agentId, connection.connection_id).unconfirmed) {
        add(item.id, 'message', item.since);
      }
      return { ...counts, oldest_at: oldestAt };
    };
    rooms.launcherError = launcherError;
    rooms.pageGuardNotice = checkUntiedProgramNotice;
    // The page in the Paseo app. Both answers travel as one JSON text: the page's `list` is what `rooms requests` prints.
    if (pageCalls) {
      server.handle(pageCalls.read, async ({ agent, load_older_unsorted, chosen }) => ({ json: JSON.stringify(await rooms.page(agent, { loadOlderUnsorted: Boolean(load_older_unsorted), chosen: Boolean(chosen) })) }));
      server.handle(pageCalls.mark, async input => ({ json: JSON.stringify(await rooms.pageMark(input)) }));
    }
    const use = paseo => { if (paseo) paseoRef = paseo; rooms.use(paseo); wakes.use(paseo); };

    // Gives an agent with a room its tools. An error here would keep the agent from opening.
    server.addHook('agent.open.before', ({ request }, context) => {
      use(context?.paseo);
      if (request.purpose !== 'interactive') return request;
      // Paseo opens an archived agent only to show its history, so this one is in use.
      wakes.opened(request.agentId);
      if (!shim || !request.capabilities?.mcpServers || !bindings.connections(request.agentId).some(item => item.reason !== SEAT_DISCONNECTING)) return request;
      let launcherBroken = false;
      try {
        // Also remembers a fault that only this opening meets. Without that, nothing gives the agent its tools after the repair.
        try { checkTools?.(); } catch (error) { launcherBroken = true; throw error; }
        const settings = shimSettings(root, shim, request.agentId, request.provider, share ?? shareFolder(env), programs, storageFolders(env));
        rooms.opened(request.agentId);
        wakes.toolsReady(request.agentId);
        return { ...request, mcpServers: { ...request.mcpServers, [SERVER_NAME]: settings } };
      } catch (error) {
        log(`agent=${request.agentId} opens without room tools code=${codeOf(error)}`);
        // Remember only when the launcher itself is broken, so `repaired()` reopens the agent.
        // Any other error has no repair hook and must not leave wakes held back forever.
        if (!launcherBroken && checkTools) { try { checkTools(); } catch { launcherBroken = true; } }
        rooms.openFailed(request.agentId, { launcherBroken });
        return request;
      }
    });

    server.addHook('agent.turn.before', ({ agent, turnId }, { paseo }) => {
      use(paseo);
      handover.turnStarted(agent.id, turnId);
      working.turnStarted(agent.id, turnId);
      wakes.turnStarted(agent.id, turnId);
    });

    server.addHook('agent.turn.after', ({ agent, turnId, outcome }, { paseo }) => {
      use(paseo);
      working.turnEnded(agent.id, turnId);
      handover.turnEnded(paseo, agent.id, turnId, outcome);
      rooms.turnEnded(agent.id);
      wakes.turnEnded(agent.id, turnId, outcome);
    });

    server.addHook('agent.archive.after', ({ agent }, { paseo }) => {
      use(paseo);
      void working.ended(agent.id);
      rooms.archived(agent.id);
      wakes.archived(agent.id);
    });

    let seats = null, socket = null, stopping = false;
    // The connector keeps the time of the last successful poll in memory, so it is null until the first one.
    const evaluateSeats = state => {
      const watched = connected(), now = Date.now();
      wakes.tick();
      // First the records, then the health file: its time of the tick says that every seat was evaluated.
      try { faults?.evaluate(watched.map(item => localFacts(item, now)), now, { retired: state === 'retired' }); }
      catch (error) { log(`could not evaluate the seats code=${codeOf(error)}`); }
      return watched.map(({ agentId, connection, seat, expected }) => {
        const reason = expected ? 'watched' : connection.reason === 'agent_archived' ? 'agent_archived' : 'paused';
        return { seat: agentId, expected, reason, last_successful_poll: seat?.client?.lastSuccessAt ?? null };
      });
    };
    const localFacts = ({ agentId, connection, seat, expected }, now) => {
      let given = null;
      try { given = handoverOf({ handover, wakes, agentId, connection, seat, now }); } catch (error) { log(`agent=${agentId} could not tell which messages it has code=${codeOf(error)}`); }
      return { target: agentId, labels: { room: connection.room_name, seat: seat?.client?.row?.display_name }, expected, polling: pollingOf(seat), handover: given };
    };
    const connected = () => bindings.list().flatMap(({ agentId, connection }) => {
      if (connection.reason === SEAT_DISCONNECTING) return [];
      const seat = seats?.list().find(item => item.agentId === agentId && item.connectionId === connection.connection_id);
      // Nobody receives while a connection is moved, so a move that does not end is reported like a seat that does not poll.
      const expected = connection.state === 'active' || Boolean(connection.move?.to);
      // Nobody waits for messages in a room that the agent left. A paused seat is closed, not left.
      if (expected && hasLeft(seat)) return [];
      return [{ agentId, connection, seat, expected }];
    });
    const health = new Health({ env, daemon, seats: evaluateSeats, startedAt, log });
    if (health.instance !== null) faults = new LocalFaults({ root: health.root, instance: health.instance, tickSeconds: health.tickSeconds, log });
    const started = importConnector(filename).then(async connector => {
      if (stopping) return;
      const startNotice = guardNotice();
      if (startNotice) log(startNotice);
      seats = new Seats({ root, connector, log, ...seatOptions, cabinet: guarded, onHistory: ({ agentId, connectionId, seq }) => { handover.dropHistory(agentId, connectionId, seq); wakes.dropHistory(agentId, connectionId, seq); }, onEvent: item => { wakes.hint(item); return seatOptions.onEvent?.(item); } });
      rooms.seats = moves.seats = seats;
      wakes.start(seats);
      moves.resume();
      rooms.resume();
      const opened = seats.list().length;
      const tools = await listTools(connector);
      socket = new ShimSocket({ root, tools, log, rooms, programs, checkShare, checkTools, launcherError, connectGuardNotice: checkUntiedProgramNotice, calls: new Calls({ root, seats, bindings, handover, requests, tools, log, fileShim: guarded ? shim && path.basename(shim) : undefined, launcherError, checkTools, onRead: agentId => wakes.read(agentId),
        onArrived: (seat, turn, ids) => working.arrived(seat, turn, ids), onLeft: (agentId, connectionId) => working.forget(agentId, connectionId), ...callOptions }) });
      await socket.listen();
      log(`started, saved seats: ${opened}`);
    }).catch(error => {
      log(`did not start code=${codeOf(error)}`);
      exit(1);
    });
    // Not reached after a failed start, which ends the process.
    void started.then(() => health.start());
    return async () => {
      stopping = true;
      working.stop();
      health.stop();
      await started;
      socket?.close();
      // A wake that Paseo does not answer does not hold up the stop: the next process sends it again.
      void wakes.stop();
      await Promise.all([moves.stop(seatOptions.stopMs), rooms.stop(seatOptions.stopMs), seats?.stop(), handover.stop(seatOptions.stopMs)]);
      handover.close();
      requests.close();
      socket?.drop();
    };
  };
}
