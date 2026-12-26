import path from 'node:path';
import { Calls, listTools } from './calls.mjs';
import { importConnector, installConnector } from './connector.mjs';
import { cabinetSettings, checkDaemonStorage, checkHome, checkSend } from './daemon-storage.mjs';
import { codeOf, failure } from './failure.mjs';
import { handoverOf, LocalFaults, pollingOf } from './faults.mjs';
import { Handover } from './handover.mjs';
import { Health } from './health.mjs';
import { Moves } from './moves.mjs';
import { cabinetPrograms, cabinetShim } from './programs.mjs';
import { PaseoCli } from './paseo-cli.mjs';
import { Requests } from './requests.mjs';
import { installCommand, Rooms } from './rooms.mjs';
import { hasLeft, Seats, usualServer } from './seats.mjs';
import { checkShim, installShim, retireShims, SERVER_NAME, shareFolder, shimSettings, socketFile, storageFolders } from './shims.mjs';
import { ShimSocket } from './socket.mjs';
import { Bindings, prepareStorage, storageRoot } from './storage.mjs';
import { Wakes } from './wakes.mjs';

/**
 * Unsafe storage, an unreadable bindings file or a wrong connector throws here, so Paseo shows the
 * plugin as failed with the reason. The alternative is a running plugin that polls nothing.
 */
export function createPlugin({ cabinet = false, cabinetHome, connectorSource, shimSource, commandSource, pageCalls, env = process.env, log = line => console.log(`[paseo-rooms] ${line}`), exit = code => process.exit(code), seatOptions = {}, callOptions = {}, roomsOptions = {}, wakeOptions = {}, moveOptions = {} }) {
  return function contribute(server) {
    if (cabinet && env.AC_COWORK_URL && ![usualServer, usualServer + '/'].includes(env.AC_COWORK_URL)) {
      throw failure('central_origin_mismatch', 'Remove AC_COWORK_URL from the daemon environment. Cabinet supports only the declared room service.');
    }
    if (cabinet) checkHome(cabinetHome);
    const programs = cabinet ? cabinetPrograms({ log }) : null;
    const folders = () => cabinet ? cabinetSettings(env) : env;
    const root = storageRoot({ env: folders() });
    const { daemon, share } = cabinet ? checkDaemonStorage(root, folders(), cabinetHome) : { daemon: null };
    const checkShare = cabinet ? () => checkSend(daemon, storageRoot({ env: folders() }), folders(), cabinetHome) : undefined;
    socketFile(root);
    prepareStorage(root);
    const bindings = new Bindings(root);
    const filename = installConnector(root, connectorSource);
    const shim = cabinet && !programs.node ? null : installShim(root, cabinet ? cabinetShim(shimSource, programs) : shimSource);
    if (cabinet && shim) retireShims(shim, log);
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
    const checkTools = cabinet ? watched(() => checkShim(root, shim, programs), 'wakes wait, because the room tools cannot start', () => {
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
        try { checkCli(); } catch (error) { return `${error.message} Agents are not woken through the Paseo CLI until this is repaired. No reload is needed.`; }
      }
      return programs?.launcherError;
    };
    const requests = new Requests({ root, bindings, log });
    const handover = new Handover({ root, bindings, requests, log });
    const rooms = new Rooms({ root, bindings, handover, requests, log, checkTools, token: installCommand(root, commandSource, programs?.interpreter), server: env.AC_COWORK_URL || undefined, ...roomsOptions });
    const wakes = new Wakes({ bindings, handover, log, checkTools, cli: PaseoCli.find({ root, env, cabinet, programs: programs && { ...programs, checkCli }, log }), awaitsTools: agentId => rooms.awaitsTools(agentId),
      recoverTools: agentId => rooms.recoverTools(agentId), ...wakeOptions });
    const moves = new Moves({ root, bindings, handover, wakes, log, ...moveOptions,
      onMoved: (from, to) => { rooms.moved(from, to); faults?.close(from); }, onResumed: agentId => rooms.giveTools(agentId) });
    rooms.moves = moves;
    let faults = null;
    rooms.onDisconnected = (agentId, connection) => { wakes.disconnected(agentId, connection); faults?.close(agentId); };
    rooms.activity = agentId => wakes.activity(agentId);
    rooms.faults = (agentId, connection) => ({ codes: faults?.current(agentId) ?? [], unread: wakes.failed(agentId, connection).length });
    // The page in the Paseo app. Both answers travel as one JSON text: the page's `list` is what `rooms requests` prints.
    if (pageCalls) {
      server.handle(pageCalls.read, async ({ agent }) => ({ json: JSON.stringify(await rooms.page(agent)) }));
      server.handle(pageCalls.mark, async input => ({ json: JSON.stringify(await rooms.pageMark(input)) }));
    }
    const use = paseo => { rooms.use(paseo); wakes.use(paseo); };

    // Gives an agent with a room its tools. An error here would keep the agent from opening.
    server.addHook('agent.open.before', ({ request }, context) => {
      use(context?.paseo);
      if (request.purpose !== 'interactive') return request;
      // Paseo opens an archived agent only to show its history, so this one is in use.
      wakes.opened(request.agentId);
      if (!shim || !request.capabilities?.mcpServers || bindings.connections(request.agentId).length === 0) return request;
      try {
        // Also remembers a fault that only this opening meets. Without that, nothing gives the agent its tools after the repair.
        checkTools?.();
        const settings = shimSettings(root, shim, request.agentId, request.provider, share ?? shareFolder(env), programs, storageFolders(env));
        rooms.opened(request.agentId);
        wakes.toolsReady(request.agentId);
        return { ...request, mcpServers: { ...request.mcpServers, [SERVER_NAME]: settings } };
      } catch (error) { log(`agent=${request.agentId} opens without room tools code=${codeOf(error)}`); return request; }
    });

    server.addHook('agent.turn.before', ({ agent, turnId }, { paseo }) => {
      use(paseo);
      handover.turnStarted(agent.id, turnId);
    });

    server.addHook('agent.turn.after', ({ agent, turnId, outcome }, { paseo }) => {
      use(paseo);
      handover.turnEnded(paseo, agent.id, turnId, outcome);
      rooms.turnEnded(agent.id);
      wakes.turnEnded(agent.id);
    });

    server.addHook('agent.archive.after', ({ agent }, { paseo }) => {
      use(paseo);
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
      const seat = seats?.list().find(item => item.agentId === agentId && item.connectionId === connection.connection_id);
      // Nobody receives while a connection is moved, so a move that does not end is reported like a seat that does not poll.
      const expected = connection.state === 'active' || Boolean(connection.move?.to);
      // Nobody waits for messages in a room that the agent left. A paused seat is closed, not left.
      if (expected && hasLeft(seat)) return [];
      return [{ agentId, connection, seat, expected }];
    });
    const health = new Health({ env, daemon, seats: evaluateSeats, log });
    if (health.instance !== null) faults = new LocalFaults({ root: health.root, instance: health.instance, tickSeconds: health.tickSeconds, log });
    const started = importConnector(filename).then(async connector => {
      if (stopping) return;
      seats = new Seats({ root, connector, log, ...seatOptions, cabinet, onHistory: ({ agentId, connectionId, seq }) => { handover.dropHistory(agentId, connectionId, seq); wakes.dropHistory(agentId, connectionId, seq); }, onEvent: item => { wakes.hint(item); return seatOptions.onEvent?.(item); } });
      rooms.seats = moves.seats = seats;
      wakes.start(seats);
      moves.resume();
      const opened = seats.list().length;
      const tools = await listTools(connector);
      socket = new ShimSocket({ root, tools, log, rooms, programs, checkShare, checkTools, launcherError, calls: new Calls({ root, seats, bindings, handover, requests, tools, log, fileShim: cabinet ? shim && path.basename(shim) : undefined, launcherError, checkTools, onRead: agentId => wakes.read(agentId), ...callOptions }) });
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
