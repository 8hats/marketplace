import { setTimeout as delay } from 'node:timers/promises';
import { codeOf, failure } from './failure.mjs';
import { checkOrder, readInOrder, withOrder } from './newest.mjs';
import { runTool } from './receipts.mjs';
import { Replies } from './replies.mjs';
import { RECORD_TOOL } from './requests.mjs';
import { checkStart, readUnread, startOf, withStart } from './start.mjs';
import { SEAT_DISCONNECTING } from './storage.mjs';

/**
 * Connector tools that agents do not get. Waiting inside a turn costs what this plugin saves, and
 * `enter_room` would be a second way into a room, past the limit of one connection.
 */
export const HIDDEN_TOOLS = ['wait_for_room_event', 'enter_room'];
/** These change nothing in the room, so after a lost answer they simply run again. */
const READS = ['list_rooms', 'get_room_status', 'get_watch_status', 'ac_commands', 'ac_read', 'ac_conversation_structure', RECORD_TOOL.name];
// Receiving files by id marks them as received, so it is not a read.
const isRead = (name, args) => READS.includes(name) || (name === 'ac_files' && !args.wire_ids);

/**
 * The tools as the connector describes them. It describes them without a connection, so an agent gets
 * its list also while its seat cannot open; providers ask for it only once.
 */
export async function listTools({ createRuntime }) {
  let handler;
  // A client with a row makes createRuntime skip the search for a saved connection.
  await createRuntime({ client: { row: {} }, injectedServer: { registerTool() {}, server: { setRequestHandler: (_schema, list) => { handler = list; } } } });
  return [...(await handler()).tools.filter(tool => !HIDDEN_TOOLS.includes(tool.name)).map(withStart).map(withOrder).map(withFileLimit), RECORD_TOOL];
}

// The connector's refinement is lost when converted to JSON Schema. Listing
// uses the service page size. Only receipt by wire id can limit the selection.
function withFileLimit(tool) {
  if (tool.name !== 'ac_files') return tool;
  const { inputSchema } = tool;
  const anyOf = inputSchema.anyOf.flatMap(branch => branch.properties.wire_ids ? [
    { type: 'object', properties: {}, additionalProperties: false },
    { ...branch, required: ['wire_ids'] },
  ] : [branch]);
  return {
    ...tool,
    inputSchema: { ...inputSchema, anyOf },
  };
}

const lowest = numbers => (numbers.length > 0 ? Math.min(...numbers) : undefined);

function withNotice({ at, result }) {
  const data = { ...result.structuredContent, saved_answer: `This is the answer to the same call of ${at}, which did not reach you. The call was not carried out again. Repeat it if you want to carry it out anew.` };
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}

/** Carries out the tool calls that arrive from shims, one at a time for each agent. */
export class Calls {
  /**
   * @param openMs longest wait for a seat that is still opening, for example after a restart.
   * @param requests keeps the list of open requests, see requests.mjs.
   * @param handover keeps what the agent was given until it is proven that the agent has it.
   * @param fileShim the name of the only shim that may send files, null if there is none. undefined: any may.
   * @param launcherError says why there is no such shim.
   * @param checkTools throws while an agent that is opened now would get no room tools.
   * @param onRead called with the agent's id after it received messages or files.
   * @param onArrived called with the seat, the id of the turn and the ids of all messages from others that this turn has
   * got and the room has as confirmed, the newest last. Nothing waits for it.
   * @param onLeft called with the ids of the agent and its connection after it left the room with `disconnect_from_room`.
   */
  constructor({ root, seats, bindings, handover, requests, tools, log = () => {}, openMs = 20000, fileShim, launcherError, checkTools, onRead = () => {}, onArrived = () => {}, onLeft = () => {} }) {
    Object.assign(this, { root, seats, bindings, handover, requests, log, openMs, fileShim, launcherError, checkTools, onRead, onArrived, onLeft });
    this.names = new Set(tools.map(tool => tool.name));
  }

  /**
   * @param caller.gone tells whether the shim has left.
   * @param caller.deliver sends the result and resolves to whether the shim passed it on.
   */
  async run(agentId, { id, name, arguments: args = {}, shim }, caller) {
    this.#check(agentId, name, args);
    const seat = this.seats.list().find(item => item.agentId === agentId && this.#isBound(item));
    if (!seat) throw failure('not_connected', 'This agent has no open room connection.');
    // Counts from now, so calls that wait for the seat together do not wait one after another.
    const opened = seat.runtime ? null : Promise.race([seat.ready, delay(this.openMs, undefined, { ref: false })]);
    // The connector refuses a second tool while one runs. Also, the next call must see whether this
    // answer arrived. So a call ends only with its confirmation.
    const turn = seat.calls.then(async () => {
      seat.activeCalls = (seat.activeCalls ?? 0) + 1;
      try { return await this.#carryOut(seat, { id, name, args, shim }, caller, opened); }
      finally { seat.activeCalls--; }
    });
    seat.calls = turn.catch(() => {});
    return turn;
  }

  #check(agentId, name, args) {
    if (!this.names.has(name)) throw failure('unknown_tool', 'This tool is not available.');
    if (args === null || typeof args !== 'object' || Array.isArray(args)) throw failure('invalid_request', 'Tool arguments must be an object.');
    if (name === 'ac_messages') checkStart(args);
    if (name === 'ac_read') checkOrder(args);
    // The shim replaces a path with the bytes. The connector would open it in this process, past the
    // limits of the agent's sandbox.
    if (name === 'ac_send_file' && Object.hasOwn(args, 'path')) throw failure('path_not_supported', 'The plugin opens no files for an agent. Pass data_base64 and filename.');
    // Refused here, before the connector uses the link. An open seat's client could not save the new
    // credential, so a link never reaches it, also where the limit would allow another connection.
    if (name === 'connect_to_room' && args.invite !== undefined) {
      this.bindings.assertCanConnect(agentId);
      throw failure('use_rooms_connect', 'An agent cannot use an invitation link itself. The link was not used. Ask the owner to run "rooms connect" for this agent.');
    }
  }

  /** A connection on its way to another agent, or being disconnected, is no longer this one's to use. */
  #isBound(seat) {
    return this.bindings.connections(seat.agentId).some(connection => connection.connection_id === seat.connectionId && !connection.move?.to && connection.reason !== SEAT_DISCONNECTING);
  }

  /**
   * Why this shim can send no file at all, or null. An earlier shim may lack a check that the current one makes before
   * it reads a file. This prevents mistakes, not a forged request.
   */
  fileRefusal(shim) {
    const repair = (reason, steps) => failure('launcher_unavailable', `The file was not sent, because ${reason} Ask the owner to repair this${steps} Do not have this agent opened again before that: it would lose the room tools that still work.`);
    // Then nothing shows whether this one is outdated.
    if (this.fileShim === null) return repair(`the plugin started without a safe interpreter for the room tools. ${this.launcherError()}`, ' and to reload the plugin, and then send the file again.');
    if (this.fileShim === undefined || shim === this.fileShim) return null;
    try { this.checkTools?.(); } catch (error) {
      return repair(`the room tools were updated and cannot start now. ${error.message}`, '. After the repair, have this agent opened again and send the file again.');
    }
    return failure('outdated_shim', 'The room tools were updated after this file command was given out, so this request sent nothing. Open the agent again, and then call ac_send_file with the full path of the file as path. If that sends nothing, the answer holds the new command.');
  }

  /**
   * Run this right before anything is done or answered for the agent. The seat's client must hold the
   * connection that the agent is bound to, or none, as after `disconnect_from_room`.
   */
  #assertBound(seat) {
    if (this.seats.stopping) throw failure('stopping', 'The plugin is stopping.');
    const actual = seat.client?.row?.connection_id ?? seat.connectionId;
    if (actual !== seat.connectionId || !this.#isBound(seat)) throw failure('connection_not_bound', 'The open room connection is not the one that this agent is bound to. Nothing was done.');
  }

  async #carryOut(seat, { id, name, args, shim }, caller, opened) {
    this.#assertBound(seat);
    if (caller.gone()) return;
    const replies = new Replies(this.root, seat.agentId);
    const report = (text, error) => this.log(`seat agent=${seat.agentId} connection=${seat.connectionId} ${text} code=${codeOf(error)}`);
    // Messages need no saved answer: without a confirmation they stay in the inbox.
    const key = name === 'ac_messages' || isRead(name, args) ? null : replies.key(seat.connectionId, name, args);
    let saved = key && replies.find(key);
    if (!saved) {
      await opened;
      this.#assertBound(seat);
      if (caller.gone()) return;
      // A plugin that stopped late may have finished this call while the seat waited for its lease.
      saved = key && replies.find(key);
      // A saved answer is still given: that file was sent before.
      const refusal = !saved && name === 'ac_send_file' ? this.fileRefusal(shim) : null;
      if (refusal) throw refusal;
    }
    let result, events = [], reads = [], given = null, kept = Boolean(saved);
    // This needs no open seat. After a disconnect and a restart, for example, the seat does not open.
    if (saved) result = saved.id === id ? saved.result : withNotice(saved);
    else {
      if (!seat.runtime) throw failure('seat_not_open', `The room connection did not open (${seat.error ?? 'still_opening'}).`);
      // A confirmation that failed earlier. If it fails again, the messages are returned once more.
      if (name === 'ac_messages') {
        await seat.client.confirm().catch(() => {});
        // This holds nothing up: what the agent has read is not given again, also without the confirmation.
        seat.client.flushReads();
        await this.handover.settled(seat.agentId);
      }
      let isAfter = null;
      // Taking files by their ids confirms them in the room before the agent has the answer.
      const staged = key && name === 'ac_files' ? seat.client.row?.staged ?? [] : null;
      ({ result, events, reads } = await runTool(name, async () => {
        if (name === RECORD_TOOL.name) {
          const data = await this.requests.record(seat, args);
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
        }
        const handler = seat.handlers.get(name);
        // The shim refuses files from the storage. A copy elsewhere, or bytes that the agent wrote out, end here.
        if (name === 'ac_send_file' && typeof args.data_base64 === 'string' && this.seats.holdsCredential(Buffer.from(args.data_base64, 'base64'))) {
          throw failure('file_contains_credential', 'The file was not sent: it contains the private credential of a room connection. Do not send it in another form.');
        }
        if (name === 'ac_read') return readInOrder(seat.client, handler, args);
        // Messages that the agent names are read as they are.
        if (name !== 'ac_messages' || args.wire_ids) return handler(args, {});
        isAfter = await startOf(seat.client, args, this.handover.given(seat.agentId, seat.connectionId));
        return readUnread(seat.client, handler, args, isAfter);
      }));
      if (name === 'ac_messages' && !result.isError) {
        given = await this.handover.prepare(seat, args, result, events, isAfter);
        ({ result, events } = given);
      }
      if (name === 'disconnect_from_room' && !result.isError) this.onLeft(seat.agentId, seat.connectionId);
      // After an error the connector keeps the operation's key, so the same call is safe to repeat.
      if (key && !result.isError) {
        const files = staged && result.structuredContent?.files?.map(({ wire_id }) => ({ id: wire_id, seq: lowest(staged.filter(event => event.resource.id === wire_id).map(event => event.seq)) }));
        try { replies.save(key, { id, at: new Date().toISOString(), result, ...(files && { connection_id: seat.connectionId, files }) }); kept = true; replies.limit(key); } catch (error) { report('could not save an answer', error); }
      }
    }
    let received = false;
    try { received = await caller.deliver(result); } finally { given?.delivered(received); }
    // First and by itself: the answer has arrived, whether or not the room accepts a confirmation now.
    try { if (kept) { if (received) replies.remove(key); else replies.removeOthers(key); } } catch (error) { report('could not remove a saved answer', error); }
    // An answer that only names a file is no such answer.
    const file = received && name === 'ac_files' && !result.isError ? result.structuredContent?.file?.id : undefined;
    try { if (file !== undefined) replies.opened(file); } catch (error) { report('could not save that the agent has a file', error); }
    // One attempt for each call. What fails here is repeated with a later call.
    try { if (received) await seat.client?.confirm(events); } catch (error) { report('could not confirm messages', error); }
    if (received) seat.client?.confirmReads(reads);
    if (received && ['ac_messages', 'ac_files'].includes(name)) this.onRead(seat.agentId);
    // Also when this answer is lost or its confirmation fails: the start of the call may have confirmed earlier messages.
    // A disconnect or a move waits for this call, and nothing may begin for this agent after it.
    try {
      const { turn, ids } = given?.arrived() ?? { ids: [] };
      if (ids.length > 0 && this.#isBound(seat)) this.onArrived(seat, turn, ids);
    } catch (error) { report('could not tell which messages have arrived', error); }
  }
}
