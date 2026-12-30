// Proves on a real, throwaway Paseo daemon that agents of different providers send and save the same 2 MiB
// file by path, with the command that an answer of the plugin gives the model, that the command of another agent is refused, that they send nothing from outside the share
// folder, and that an agent in a sandbox sends nothing that it may not read and is told what to do instead. The provider programs are real, the model
// is a stand-in on localhost (`test-support/fake-model.mjs`), so no login is used. Nothing may reach a real
// model: it would get a shell here. So the programs have no way out but localhost. Usage:
//   PASEO_BIN=/path/to/paseo node scripts/files-check.mjs [evidence.json]
// It takes `claude`, `codex` and `opencode` from PATH and fails without one of them. Only for Linux: elsewhere Codex
// does not read a `path`, and on macOS the programs could reach the logins in the owner's keychain.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ThrowawayDaemon } from '../test-support/daemon.mjs';
import { FakeModel } from '../test-support/fake-model.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { until } from '../test-support/storage.mjs';

const daemon = new ThrowawayDaemon(), { work, root, paseo } = daemon, room = new FakeRoom({ pollMs: 300 }), model = new FakeModel();
const evidence = { started: new Date().toISOString(), work, steps: [] };
const step = entry => { evidence.steps.push({ at: new Date().toISOString(), ...entry }); console.log(JSON.stringify(evidence.steps.at(-1))); };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
/** Where a program is in PATH, or only its name. That one fails after the start of the daemon: `npm test` runs this script up to there. */
const program = name => (process.env.PATH ?? '').split(path.delimiter).map(directory => path.join(directory, name)).find(file => existsSync(file)) ?? name;
const pluginLog = () => paseo('plugin', 'logs', 'paseo-rooms');
const statusOf = async id => JSON.parse(await paseo('ls', '--json', '--all')).find(agent => agent.id === id)?.status;

const workspace = path.join(work, 'workspace'), secrets = path.join(work, 'secrets'), file = path.join(daemon.env.HOME, '.local', 'share', 'au-cowork-share', 'report 1.bin'), outside = path.join(workspace, 'outside.txt'), secret = path.join(secrets, 'secret.txt');
const bytes = randomBytes(2 * 1024 * 1024);
/** A file in the room from the start. Opening it gives each agent a command of its own. */
const small = randomUUID();
room.files.push({ id: small, agent: 'person', name: 'small.txt', mime: 'text/plain', bytes: Buffer.from('small') });

/** The command of an agent for these arguments, from the last answer that the provider passed to the model. */
const command = (action, ...args) => sent => {
  const found = [...sent.matchAll(new RegExp(`'[^']+' '[^']+/shim-\\w+\\.mjs' '[^']+/grant\\.json' ${action} `, 'g'))].at(-1);
  assert.ok(found, `an answer told the model how to ${action}`);
  return { shell: found[0] + args.map(text => `'${text}'`).join(' ') };
};
/** The same, with the call whose answer holds the command. Codex would send the file with that call, so there the command is made from the other one. */
const save = (id, target) => [{ tool: 'ac_files', args: { open_wire_id: small } }, command('save', id, target)];
const send = (provider, item) => (provider === 'codex'
  ? [{ tool: 'ac_files', args: { open_wire_id: small } }, sent => ({ shell: `${command('save')(sent).shell.replace(/ save $/, ' send ')}'${item}'` })]
  : [{ tool: 'ac_send_file', args: { path: item } }, command('send', item)]);
/** Claude and Codex give the model a room tool only after it looks for it. */
const lookup = (provider, ...tools) => (provider === 'opencode' ? [] : tools.map(describe => ({ describe })));
/** Plays steps in one turn of an agent and returns what the model got back. */
async function turn(id, steps) {
  const played = model.play(steps);
  await paseo('send', id, 'go', '--no-wait');
  const late = Promise.withResolvers(), timer = setTimeout(() => late.reject(new Error('The model was not asked to the end.')), 60000);
  const results = await Promise.race([played, late.promise]).finally(() => clearTimeout(timer));
  await until(async () => await statusOf(id) === 'idle', 'the end of the turn', 30000);
  return results;
}
/** A line of JSON from the command, in whatever the provider adds to it. */
const printed = text => {
  const found = /\{"ok":.*\}/.exec(text);
  assert.ok(found, `the command printed its answer, not: ${text}`);
  return JSON.parse(found[0]);
};

async function connected(provider, mode) {
  const { requests } = model;
  const { agentId } = JSON.parse(await paseo('run', '--provider', provider === 'opencode' ? 'opencode/none/m' : provider, '--mode', mode, '--cwd', workspace, '--no-wait', '--json', 'hello'));
  await until(async () => await statusOf(agentId) === 'idle', `${provider} to be idle`, 60000);
  assert.ok(model.requests > requests, `${provider} asked the stand-in`);
  const child = spawn(process.execPath, [path.join(root, 'runtime', 'rooms.mjs'), 'connect', agentId, '--name', provider], { env: daemon.env, stdio: ['pipe', 'pipe', 'inherit'] });
  child.stdin.end(`${room.invite()}\n`);
  assert.deepEqual(await once(child, 'close'), [0, null]);
  return agentId;
}

try {
  for (const directory of [workspace, secrets]) mkdirSync(directory);
  writeFileSync(outside, 'outside');
  writeFileSync(secret, 'secret');
  await model.listen();
  const homes = Object.fromEntries(['claude', 'claude-sandbox', 'codex', 'opencode'].map(name => [name, path.join(work, `home-${name}`)]));
  for (const home of Object.values(homes)) mkdirSync(home);
  const nowhere = 'http://127.0.0.1:9', here = '127.0.0.1,localhost';
  const local = { HTTP_PROXY: nowhere, HTTPS_PROXY: nowhere, ALL_PROXY: nowhere, NO_PROXY: here, http_proxy: nowhere, https_proxy: nowhere, all_proxy: nowhere, no_proxy: here, NODE_USE_ENV_PROXY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
  const claude = name => ({ command: [program('claude')], env: { ...local, CLAUDE_CONFIG_DIR: homes[name], ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: 'none' } });
  writeFileSync(path.join(homes['claude-sandbox'], 'settings.json'), JSON.stringify({ sandbox: { enabled: true, allowUnsandboxedCommands: false, filesystem: { denyRead: [secrets] } } }));
  writeFileSync(path.join(homes.codex, 'config.toml'), `model = "gpt-5"\ncli_auth_credentials_store = "file"\nmodel_provider = "none"\n[model_providers.none]\nname = "none"\nbase_url = "${model.url}/v1"\nwire_api = "responses"\n`);
  mkdirSync(path.join(homes.opencode, 'opencode'));
  writeFileSync(path.join(homes.opencode, 'opencode', 'opencode.json'), JSON.stringify({ autoupdate: false, enabled_providers: ['none'], model: 'none/m', small_model: 'none/m',
    provider: { none: { npm: '@ai-sdk/openai-compatible', name: 'none', options: { baseURL: `${model.url}/v1`, apiKey: 'none' }, models: { m: { name: 'm', tool_call: true, limit: { context: 100000, output: 1000 } } } } } }));
  evidence.paseo = await daemon.prepare(room, { agents: { providers: {
    claude: claude('claude'), 'claude-sandbox': { extends: 'claude', label: 'Claude in a sandbox', ...claude('claude-sandbox') },
    codex: { command: [program('codex')], env: { ...local, CODEX_HOME: homes.codex } }, opencode: { command: [program('opencode')], env: { ...local, XDG_CONFIG_HOME: homes.opencode } },
  } } });
  // The share folder without a setting, in the home folder of the daemon.
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, bytes);
  await paseo('daemon', 'start');
  assert.equal(process.platform, 'linux', 'this check is only for Linux');
  evidence.programs = Object.fromEntries(['claude', 'codex', 'opencode'].map(name => [name, execFileSync(program(name), ['--version'], { encoding: 'utf8', env: { ...daemon.env, ...local } }).trim()]));
  await paseo('plugin', 'install', daemon.plugin);
  await until(async () => existsSync(path.join(root, 'runtime', 'rooms.mjs')) && (await pluginLog()).includes('started, saved seats: 0'), 'the plugin', 30000);
  step({ step: 'prepared', paseo: evidence.paseo, programs: evidence.programs, sha256: sha256(bytes) });

  const ownCommands = new Map();
  for (const [provider, mode] of [['claude', 'bypassPermissions'], ['codex', 'full-access'], ['opencode', 'full-access']]) {
    const id = await connected(provider, mode), target = path.join(workspace, `saved-${provider}.bin`), before = room.files.length;
    const [ask, run] = send(provider, file), kept = given => { ownCommands.set(id, run(given)); return ownCommands.get(id); };
    const sent = (await turn(id, [...lookup(provider, 'ac_send_file', 'ac_files'), ask, kept])).at(-1);
    assert.equal(printed(sent).sha256, sha256(bytes), sent);
    assert.equal(room.files.length, before + 1);
    assert.equal(room.files.at(-1).agent, provider);
    assert.equal(sha256(room.files.at(-1).bytes), sha256(bytes));
    const saved = (await turn(id, [...lookup(provider, 'ac_files'), ...save(room.files.at(-1).id, target)])).at(-1);
    assert.equal(printed(saved).sha256, sha256(bytes), saved);
    assert.equal(sha256(readFileSync(target)), sha256(bytes));
    const refused = (await turn(id, send(provider, outside))).at(-1);
    assert.equal(printed(refused).error.code, 'file_outside_share_folder', refused);
    assert.equal(room.files.length, before + 1);
    step({ step: 'sent and saved by path', provider, mode, size: bytes.length, sameSha256: true, outside: 'refused' });
  }
  const ids = [...ownCommands.keys()], stored = room.files.length;
  for (const [index, id] of ids.entries()) {
    const [refused] = await turn(id, [ownCommands.get(ids[(index + 1) % ids.length])]);
    assert.equal(printed(refused).error.code, 'other_agent', refused);
  }
  assert.equal(room.files.length, stored);
  step({ step: 'the command of another agent', agents: ids.length, answer: 'other_agent' });

  for (const [provider, mode] of [['claude-sandbox', 'bypassPermissions'], ['codex', 'auto']]) {
    const id = await connected(provider, mode), before = room.files.length, target = path.join(workspace, `not-saved-${provider}.bin`);
    // In this mode Codex asks its user before it calls a room tool. The answer is yes here.
    let over = false;
    const answering = provider === 'codex' && until(async () => over || JSON.parse(await paseo('permit', 'ls', '--json')).length > 0, 'the question of Codex', 60000).then(() => over || paseo('permit', 'allow', id, '--all'));
    const playing = turn(id, [...lookup(provider, 'ac_files', 'ac_send_file'), ...send(provider, file), ...save(small, target), { tool: 'ac_send_file', args: { path: file } }]).finally(() => { over = true; });
    const [sent, , saved, tool] = (await Promise.all([playing, answering]))[0].slice(-4);
    for (const answer of [sent, saved]) assert.equal(printed(answer).error.code, 'sandbox_blocks_plugin', answer);
    assert.equal(existsSync(target), false);
    // Codex tells its sandbox to the room tools, so there the way that the refusal names works.
    if (provider === 'codex') assert.equal(sha256(room.files.at(-1).bytes), sha256(bytes), tool);
    else assert.match(tool, /path_not_supported/);
    assert.equal(room.files.length, before + (provider === 'codex' ? 1 : 0));
    if (provider === 'claude-sandbox') {
      const forbidden = (await turn(id, send(provider, secret))).at(-1);
      assert.equal(printed(forbidden).error.code, 'file_not_readable', forbidden);
      assert.equal(room.files.length, before);
    }
    step({ step: 'in a sandbox', provider, mode, command: printed(sent).error, save: printed(saved).error.code, withPath: provider === 'codex' ? 'sent' : 'refused' });
  }
  assert.ok(!room.files.some(item => item.bytes.includes('secret') && item.bytes.length < 100));
  evidence.result = 'pass';
} catch (error) {
  evidence.result = 'fail';
  evidence.error = String(error?.stack ?? error);
  evidence.log = await pluginLog().catch(() => null);
  process.exitCode = 1;
} finally {
  evidence.cleanup = await daemon.remove();
  room.close();
  model.close();
  evidence.finished = new Date().toISOString();
  if (process.argv[2]) writeFileSync(process.argv[2], `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify({ result: evidence.result, error: evidence.error, cleanup: evidence.cleanup }, null, 2));
}
