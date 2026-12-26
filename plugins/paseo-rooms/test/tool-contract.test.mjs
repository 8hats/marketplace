import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fakeCodex } from '../test-support/codex.mjs';
import { allPoll, setup, shimSettings, start } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { readRecord, stopBeforeRemoval } from '../test-support/storage.mjs';

// Walk the actual tools/list response. For tools that require several fields,
// exercise the required set too, so no tool can disappear behind that condition.
function inputs({ name, inputSchema }, examples) {
  const calls = new Map();
  for (const branch of inputSchema.anyOf ?? inputSchema.oneOf ?? [inputSchema]) {
    const required = branch.required ?? [];
    const keys = Object.keys(branch.properties);
    const single = keys.filter(key => required.every(field => field === key));
    if (required.length > 1 || !keys.length) {
      const args = !keys.length ? {} : name === 'ac_send_file' ? { data_base64: 'b2s=', filename: 'small.txt' } : examples[name];
      assert.ok(args, 'Missing required example for ' + name);
      calls.set('required', args);
    }
    for (const key of single) {
      assert.ok(Object.hasOwn(examples[name] ?? {}, key), 'Missing example for ' + name + '.' + key);
      calls.set(key, { [key]: examples[name][key] });
    }
  }
  assert.ok(calls.size, name);
  return calls.values();
}

test('every advertised tool accepts each argument allowed on its own', async t => {
  const { root, room, ids } = await setup(t), work = path.dirname(root), share = path.join(work, 'share');
  mkdirSync(share);
  const report = path.join(share, 'report.txt');
  writeFileSync(report, 'report');
  const plugin = start(t, root, room);
  const settings = await shimSettings(plugin, 'agent-a', { provider: 'codex' });
  const provider = fakeCodex(work, share), shim = new ShimClient(provider.start(settings));
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  const message = room.post(), file = 'file-id', own = room.post('postMessage', 'Hello too', { author: { id: readRecord(root, 'agent-a', ids['agent-a']).agent_id, kind: 'agent' } });
  room.files.push({ id: file, name: 'file.txt', bytes: Buffer.from('ok'), agent: 'agent-b', mime: 'text/plain' });
  await allPoll(room, ['agent-a']);
  const hash = 'a'.repeat(64), ref = { kind: 'message', id: message };
  const examples = {
    connect_to_room: { connection_id: ids['agent-a'], room_name: 'Fake room', invite: room.invite() },
    disconnect_from_room: {}, list_rooms: {}, get_room_status: {}, get_watch_status: {},
    ac_commands: {}, ac_conversation_structure: {},
    ac_conversation_submit: { expected_structure: { revision: 1, digest: 'sha256:' + hash }, kind: 'node', node_type: 'note', title: 'Title', text: 'Example' },
    ac_ask: { actor_id: 'person', question: 'Ready?', audience: { kind: 'room' } },
    ac_submit_result: { summary: 'Example', artifacts: [{ attachment_id: file, displayed_hash: hash }], idempotency_key: 'result' },
    ac_request_review: { attachment_id: file, displayed_hash: hash, reviewer_actor_id: 'person', question: 'Ready?', idempotency_key: 'review' },
    ac_version_commit: { document_id: 'doc', source_file_wire_id: file, hash },
    ac_review_submit: { round_id: 'round', version_id: 'version', text: 'Example', evidence: [] },
    ac_remark_record: { version_id: 'version', text: 'Example' },
    ac_remark_set: { remark_id: 'remark', state: 'not_integrated', reason: 'Example' },
    ac_request_create: { kind: 'issue', subject: ref, question: 'Ready?', options: [], evidence: [], explanation: 'Example' },
    ac_request_decide: { request_id: 'request', displayed_subject_hash: hash, rationale: 'Example', action: 'confirm_instruction', payload: {} },
    ac_instruction_propose: { source_message_ref: ref, text: 'Example' },
    ac_history_annotate: { event_id: 'event', text: 'Example', reason: 'Example', evidence: [] },
    ac_read: { kind: 'members' }, ac_message: { text: 'Hello' },
    ac_messages: { after_wire_id: message, since: '2026-01-01', wire_ids: [message], limit: 1 },
    ac_files: { wire_ids: [file], open_wire_id: file, limit: 1 },
    ac_send_file: { path: report },
    room_requests_record: { message, requests: [{ kind: 'request', line: 'Say hello', quote: 'Hello' }], answers: [{ message, part: 1, reply: own }] },
  };
  const tools = await shim.tools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), Object.keys(examples).sort());
  const failures = [];
  for (const tool of tools) {
    const { name } = tool;
    if (name === 'disconnect_from_room') continue; // exercised before each reconnect
    for (const args of inputs(tool, examples)) {
      if (name === 'connect_to_room' && !args.invite) assert.equal((await shim.call('disconnect_from_room')).isError, undefined);
      const result = await shim.call(name, args, provider.meta);
      // The one-room policy blocks invitations independently of input validation.
      if (name === 'connect_to_room' && args.invite) assert.equal(result.error?.code, 'connection_limit_reached');
      else if (result.isError) failures.push([name, Object.keys(args), result.error?.code]);
    }
  }
  assert.deepEqual(failures, []);
  const files = tools.find(tool => tool.name === 'ac_files');
  assert.match(files.description, /limit only with wire_ids/);
  assert.ok(files.inputSchema.anyOf.some(branch => branch.properties.limit && branch.required?.includes('wire_ids')));
  room.files.push({ ...room.files[0], id: 'second' }, { ...room.files[0], id: 'third' });
  assert.equal((await shim.call('ac_files', { wire_ids: ['second', 'third'], limit: 1 })).remaining, 1);
});
