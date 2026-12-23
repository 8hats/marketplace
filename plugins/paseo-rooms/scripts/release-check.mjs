// Proves on a real, throwaway Paseo daemon that a release bundle installs, works, rolls back and installs
// again as INSTALL.md says. It builds the bundle with scripts/package-release.mjs into a throwaway folder,
// installs the unpacked plugin folder while plugins are switched off, switches them on, connects an agent of
// a stand-in provider to a fake room and has a message wake it, then disables and removes the plugin and
// installs it again from the same folder: the saved seat opens without a new invitation and delivers again.
// Usage:
//   PASEO_BIN=/path/to/paseo node scripts/release-check.mjs [evidence.json]
// The Git tree must be clean. PASEO_ROOMS_RELEASE_ALLOW_DIRTY=1 builds from a tree with changes (a test build).
// It uses its own home, storage, port, incident folder and a fake room on localhost, and deletes them at the end.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { checkHealth, healthFile, readIncidents } from '../server/incidents.mjs';
import { seatDirectory } from '../server/storage.mjs';
import { ThrowawayDaemon } from '../test-support/daemon.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { leases, until } from '../test-support/storage.mjs';

const daemon = new ThrowawayDaemon(), { work, root, paseo } = daemon;
const room = new FakeRoom({ pollMs: 200 });
const evidence = { started: new Date().toISOString(), work, steps: [] };
const step = entry => { evidence.steps.push({ at: new Date().toISOString(), ...entry }); console.log(JSON.stringify(evidence.steps.at(-1))); };
const standIn = fileURLToPath(new URL('../test-support/acp-agent.mjs', import.meta.url));
const packager = fileURLToPath(new URL('package-release.mjs', import.meta.url));
const sourceFolder = fileURLToPath(new URL('..', import.meta.url));

const eventsFile = path.join(work, 'events.jsonl');
// The provider may still be appending the last line. Parse only records ending in a newline.
const readEvents = () => (existsSync(eventsFile) ? readFileSync(eventsFile, 'utf8').split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line)) : []);
const of = (agent, name) => readEvents().filter(item => item.sessionId === agent.sessionId && item.event === name);
const wakes = agent => of(agent, 'turn started').filter(item => item.text.includes('[Paseo Rooms]'));
const readTexts = agent => of(agent, 'read').flatMap(item => item.texts ?? []);
const listed = async id => JSON.parse(await paseo('ls', '--json', '--all')).find(agent => agent.id === id);
const idle = agent => until(async () => (await listed(agent.id))?.status === 'idle', 'the agent to be idle', 30000);
const pluginEntry = async () => JSON.parse(await paseo('plugin', 'ls', '--json')).find(item => item.id === 'paseo-rooms');
const pluginLog = () => paseo('plugin', 'logs', 'paseo-rooms').catch(() => '');
const started = async () => (await pluginLog()).split('started, saved seats:').length - 1;
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const bindingsFile = path.join(root, 'bindings.json');
const incidentRoot = daemon.env.INCIDENTS_ROOT_FOR_TESTS;
const realIncidents = path.join(userInfo().homedir, '.local', 'state', 'incidents', 'v1');
let serverId = null, release = null, inRealRoot = null;
const pids = new Set();
const readHealth = () => { try { return JSON.parse(readFileSync(healthFile(incidentRoot, 'paseo-rooms', serverId), 'utf8')); } catch { return null; } };
async function healthIs(name, state, check = () => true) {
  const health = await until(() => { const found = readHealth(); return found?.state === state && check(found) && found; }, `${name}: ${state} health`, 90000);
  assert.deepEqual(checkHealth(health), []);
  step({ step: name, state: health.state, seats: health.seats.map(seat => ({ seat: seat.seat, expected: seat.expected, last_successful_poll: seat.last_successful_poll })) });
  return health;
}
const pluginPid = agent => { const [pid] = Object.values(leases(root, [agent.id])); if (pid) pids.add(pid); return pid; };

async function rooms(args, link) {
  const child = spawn(process.execPath, [path.join(root, 'runtime', 'rooms.mjs'), ...args], { env: daemon.env }), out = [];
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => out.push(chunk));
  child.stdin.end(link ? `${link}\n` : '');
  const [code] = await once(child, 'close');
  return { code, text: Buffer.concat(out).toString().trim() };
}
/** Files below a folder, as sorted relative paths. */
const walk = (directory, prefix = '') => readdirSync(path.join(directory, prefix), { withFileTypes: true })
  .flatMap(entry => (entry.isDirectory() ? walk(directory, prefix ? `${prefix}/${entry.name}` : entry.name) : [prefix ? `${prefix}/${entry.name}` : entry.name])).sort();

let agent;
try {
  evidence.paseo = await daemon.prepare(room, {
    pluginsEnabled: false,
    agents: { providers: { 'stand-in': { extends: 'acp', label: 'Stand-in', command: [process.execPath, standIn, work] } } } });
  // The daemon starts first, with plugins switched off, so that nothing of the bundle can run before it is checked.
  await paseo('daemon', 'start');
  serverId = readFileSync(path.join(daemon.home, 'server-id'), 'utf8').trim();
  step({ step: 'daemon started with plugins switched off', paseo: evidence.paseo, port: daemon.port });

  // 1. A fresh bundle in a throwaway folder, and its integrity.
  release = mkdtempSync('/var/tmp/paseo-rooms-release-');
  const allowDirty = process.env.PASEO_ROOMS_RELEASE_ALLOW_DIRTY === '1';
  const built = JSON.parse(execFileSync(process.execPath, [packager, '--out', release, ...(allowDirty ? ['--allow-dirty'] : [])], { encoding: 'utf8' }));
  const bundle = built.bundle, manifest = JSON.parse(readFileSync(path.join(release, 'MANIFEST.json'), 'utf8'));
  const sums = execFileSync('sha256sum', ['--check', '--strict', 'SHA256SUMS'], { cwd: release, encoding: 'utf8' }).trim().split('\n');
  assert.ok(sums.every(line => line.endsWith(': OK')), sums.join('\n'));
  assert.equal(manifest.plugin_id, 'paseo-rooms');
  assert.equal(manifest.git_commit, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: sourceFolder, encoding: 'utf8' }).trim());
  assert.equal(manifest.git_dirty, allowDirty && manifest.git_dirty);
  const unpacked = path.join(work, 'unpacked');
  mkdirSync(unpacked);
  execFileSync('tar', ['-xzf', path.join(release, manifest.tarball), '-C', unpacked]);
  const files = walk(bundle);
  assert.deepEqual(walk(path.join(unpacked, 'paseo-rooms')), files);
  for (const file of files) assert.deepEqual(readFileSync(path.join(unpacked, 'paseo-rooms', file)), readFileSync(path.join(bundle, file)), file);
  assert.ok(!files.some(file => /^(test|test-support|scripts|node_modules)\//.test(file)), 'runtime files only');
  step({ step: 'bundle built and verified', release, tarball: manifest.tarball, files: manifest.file_count, git_commit: manifest.git_commit, git_dirty: manifest.git_dirty,
    connector_pin_sha256: manifest.connector_pin_sha256, contract_version: manifest.contract_version, sha256sum: `${sums.length} OK`, tarballMatchesFolder: true });

  // 2. Installed while plugins are switched off: listed as disabled, and no code of it ran.
  await paseo('plugin', 'install', bundle);
  const off = await pluginEntry();
  assert.ok(off, 'paseo-rooms is listed');
  assert.equal(off.status, 'disabled');
  assert.notEqual(off.required, true, 'never required');
  assert.equal(existsSync(path.join(root, 'runtime')), false, 'no runtime written');
  assert.equal(existsSync(path.join(root, 'plugin.sock')), false, 'no socket');
  step({ step: 'installed with plugins switched off', plugin: off, runtime: false, socket: false });

  // 3. Switched on as INSTALL.md says: the switch in config.json, then `paseo reload`.
  const configFile = path.join(daemon.home, 'config.json');
  writeFileSync(configFile, JSON.stringify({ ...JSON.parse(readFileSync(configFile, 'utf8')), pluginsEnabled: true }));
  const reloaded = JSON.parse(await paseo('reload', '--json'));
  assert.ok(JSON.stringify(reloaded.appliedPaths ?? reloaded).includes('pluginsEnabled'), JSON.stringify(reloaded));
  const on = await until(async () => { const entry = await pluginEntry(); return entry?.status === 'running' && entry; }, 'the running plugin', 60000);
  await until(async () => await started() > 0, 'the plugin start', 30000);
  const status = await rooms(['status']);
  assert.equal(status.code, 0, status.text);
  step({ step: 'plugins switched on', appliedPaths: reloaded.appliedPaths, plugin: on, roomsStatus: status.text });

  const prompt = 'hold start';
  writeFileSync(path.join(work, 'release-start'), '');
  const { agentId } = JSON.parse(await paseo('run', '--provider', 'stand-in', '--no-wait', '--json', prompt));
  const { sessionId } = await until(() => readEvents().find(item => item.event === 'turn finished' && item.text === prompt), 'the first turn', 30000);
  agent = { id: agentId, sessionId };
  await idle(agent);
  const connect = await rooms(['connect', agentId, '--name', 'release'], room.invite());
  assert.equal(connect.code, 0, connect.text);
  assert.match(connect.text, /has its room tools/);
  const { connection_id: connectionId } = JSON.parse(readFileSync(bindingsFile, 'utf8')).agents[agentId].connections[0];
  room.post('postMessage', 'first release message');
  await until(() => readTexts(agent).includes('first release message'), 'the wake and ac_messages', 60000);
  await idle(agent);
  assert.equal(wakes(agent).length, 1, 'one wake');
  const firstPid = pluginPid(agent);
  assert.ok(firstPid && alive(firstPid));
  step({ step: 'agent connected, woken and read with ac_messages', agent: agentId, connectionId, wakes: wakes(agent).length, read: readTexts(agent), pluginPid: firstPid });

  const health = await healthIs('health of the installed plugin', 'active', found => found.seats.some(seat => seat.seat === agentId && seat.expected === true));
  inRealRoot = existsSync(path.dirname(healthFile(realIncidents, 'paseo-rooms', serverId)));
  assert.equal(inRealRoot, false, 'nothing in the real incident files');
  step({ step: 'health file in the throwaway incident folder', root: incidentRoot, instance: serverId, version: health.version, inRealRoot });

  // 4. Roll back as INSTALL.md says: disable, then remove.
  await paseo('plugin', 'disable', 'paseo-rooms');
  await healthIs('health retired by the disable', 'retired');
  await until(() => !alive(firstPid), 'the plugin process to stop', 30000);
  await until(() => Object.keys(leases(root, [agentId])).length === 0, 'the released lease', 30000);
  const disabled = await pluginEntry();
  assert.equal(disabled?.status, 'disabled');
  const incidents = readIncidents(incidentRoot);
  assert.deepEqual([incidents.instances.map(item => item.instance), incidents.skipped], [[serverId], []], 'one instance, retired, and no bad file');
  step({ step: 'plugin disabled', plugin: disabled, pluginAlive: alive(firstPid), leases: 0, instances: incidents.instances.map(item => ({ instance: item.instance, state: item.health?.state ?? item.state })) });

  await paseo('plugin', 'remove', 'paseo-rooms');
  assert.equal(await pluginEntry(), undefined, 'paseo-rooms is no longer listed');
  const stillThere = await listed(agentId);
  assert.ok(stillThere, 'the daemon still answers paseo ls');
  const kept = JSON.parse(readFileSync(bindingsFile, 'utf8')).agents[agentId]?.connections[0];
  assert.equal(kept?.connection_id, connectionId, 'bindings.json is kept');
  assert.ok(existsSync(path.join(seatDirectory(root, agentId), `${connectionId}.json`)), 'the seat store is kept');
  assert.ok(existsSync(bundle), 'Paseo keeps the folder it was installed from');
  step({ step: 'plugin removed', listed: false, daemonAnswers: true, agentStatus: stillThere.status, pluginAlive: alive(firstPid), bindingsKept: true, seatStoreKept: true, bundleKept: true });

  // 5. Installed again from the same folder: the saved seat opens without a new invitation and delivers.
  const exchanges = () => room.requests.filter(request => request.route === '/exchange').length;
  const before = { exchanges: exchanges(), refused: room.refused, wakes: wakes(agent).length }, since = Date.now();
  await paseo('plugin', 'install', bundle);
  const again = await until(async () => { const entry = await pluginEntry(); return entry?.status === 'running' && entry; }, 'the running plugin', 60000);
  await until(async () => (await pluginLog()).includes('started, saved seats: 1'), 'the start with the saved seat', 30000);
  await until(() => (room.polls(since).release ?? 0) >= 2, 'the saved seat to poll', 30000);
  const secondPid = await until(() => pluginPid(agent), 'the new lease', 30000);
  assert.notEqual(secondPid, firstPid, 'a new plugin process');
  room.post('postMessage', 'after the reinstall');
  await until(() => readTexts(agent).includes('after the reinstall'), 'the wake after the reinstall', 90000);
  await idle(agent);
  await delay(1000);
  assert.deepEqual([exchanges(), room.refused], [before.exchanges, before.refused], 'no invitation was used, no credential refused');
  assert.equal(wakes(agent).length, before.wakes + 1, 'one more wake');
  const restored = await rooms(['status', agentId]);
  assert.equal(restored.code, 0, restored.text);
  step({ step: 'installed again from the same folder', plugin: again, pluginPid: secondPid, invitationsUsed: 0, refused: 0, wakes: wakes(agent).length, read: readTexts(agent), status: restored.text });

  evidence.log = (await pluginLog()).split('\n');
  evidence.result = 'pass';
} catch (error) {
  evidence.result = 'fail';
  evidence.error = String(error?.stack ?? error);
  evidence.events = readEvents();
  evidence.log = await pluginLog().catch(() => null);
  process.exitCode = 1;
} finally {
  // 6. Tear down: the daemon and its folder, the bundle folder.
  if (agent) pluginPid(agent);
  const cleanup = await daemon.remove();
  room.close();
  if (release) rmSync(release, { recursive: true, force: true });
  const pluginAlive = [...pids].some(alive);
  if (serverId && inRealRoot === null) inRealRoot = existsSync(path.dirname(healthFile(realIncidents, 'paseo-rooms', serverId)));
  if (pluginAlive || cleanup.portOpen || cleanup.folderExists || inRealRoot !== false || (release && existsSync(release))) {
    evidence.result = 'fail';
    process.exitCode = 1;
  }
  Object.assign(evidence, { inRealRoot, pluginAlive, ...cleanup, bundleDir: release, bundleDirExists: release ? existsSync(release) : false, finished: new Date().toISOString() });
  if (process.argv[2]) writeFileSync(process.argv[2], `${JSON.stringify(evidence, null, 2)}\n`);
  const { result, error, portOpen, folderExists, bundleDir, bundleDirExists } = evidence;
  console.log(JSON.stringify({ result, error, inRealRoot, pluginAlive, portOpen, folderExists, bundleDir, bundleDirExists, pluginPids: [...pids], steps: evidence.steps.map(item => item.step) }, null, 2));
}
