// A throwaway daemon must never write into the account's real incident files (contract v1, "Tests and
// disposable daemons"). Every script that starts a daemon runs here against a fake `paseo` command, which
// notes the environment that the daemon would get and then fails.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ROOT_OVERRIDE } from '../server/incidents.mjs';

const plugin = fileURLToPath(new URL('..', import.meta.url));
const read = filename => readFileSync(filename, 'utf8');
/** A script and every file of this plugin that it imports, directly or not. */
function sources(filename, found = new Set()) {
  if (found.has(filename)) return found;
  found.add(filename);
  for (const [, name] of read(filename).matchAll(/(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)) sources(path.resolve(path.dirname(filename), name), found);
  return found;
}
const startsDaemon = script => [...sources(script)].some(name => /process\.env\.PASEO_BIN|['"`\s]daemon['"`,\s]+(start|restart)\b/.test(read(name)));

function scratch(context) {
  const directory = mkdtempSync(path.join(tmpdir(), 'daemon-root-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
/** Runs a script until its daemon would start. Returns the environments of all such starts. A script finds the fake by `PASEO_BIN` and by name. */
async function startsOf(script, directory) {
  const bin = path.join(directory, 'paseo'), notes = `${bin}.starts`;
  writeFileSync(bin, `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('0.0.0-fake'); process.exit(0); }
if (args[0] === 'daemon' && /^(re)?start$/.test(args[1])) require('node:fs').appendFileSync(${JSON.stringify(notes)}, JSON.stringify(process.env) + '\\n');
process.exit(1);
`, { mode: 0o755 });
  const { [ROOT_OVERRIDE]: _, ...env } = process.env;
  const child = spawn(process.execPath, [script], { cwd: directory, env: { ...env, PASEO_BIN: bin, PATH: `${directory}${path.delimiter}${env.PATH}` }, stdio: 'ignore' });
  const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
  await new Promise(resolve => child.once('close', resolve));
  clearTimeout(timer);
  return existsSync(notes) ? readFileSync(notes, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
}
function assertOwnRoot(starts) {
  assert.ok(starts.length > 0, 'the script reached its daemon start');
  for (const env of starts) {
    const override = env[ROOT_OVERRIDE];
    assert.ok(override && path.isAbsolute(override), `${ROOT_OVERRIDE} is missing: this daemon would write into the real incident files`);
    // The script's own folder is the one that holds its throwaway Paseo home.
    assert.equal(path.dirname(override), path.dirname(env.PASEO_HOME), 'the incident files are deleted with the throwaway daemon');
  }
}

test('every script that starts a daemon gives it its own incident root', { skip: process.platform === 'win32' }, async context => {
  const scripts = readdirSync(path.join(plugin, 'scripts'), { recursive: true }).filter(name => name.includes('.'));
  // The check reads imports of JavaScript modules only. Extend it before adding a script of another kind.
  assert.ok(scripts.every(name => name.endsWith('.mjs')), scripts.join());
  const starting = scripts.filter(name => startsDaemon(path.join(plugin, 'scripts', name)));
  assert.ok(starting.includes('daemon-check.mjs'), 'the known script is found');
  for (const script of starting) await context.test(script, async () => assertOwnRoot(await startsOf(path.join(plugin, 'scripts', script), scratch(context))));
});

test('a script without the override fails this check', { skip: process.platform === 'win32' }, async context => {
  const directory = scratch(context), copy = path.join(directory, 'plugin');
  cpSync(plugin, copy, { recursive: true });
  const script = path.join(copy, 'scripts', 'daemon-check.mjs'), line = /^.*INCIDENTS_ROOT_FOR_TESTS:.*\n/m;
  const setting = [...sources(script)].filter(name => line.test(read(name)));
  assert.equal(setting.length, 1, 'one place sets it');
  writeFileSync(setting[0], read(setting[0]).replace(line, ''));
  const starts = await startsOf(script, directory);
  assert.equal(starts.length, 1);
  assert.throws(() => assertOwnRoot(starts), /would write into the real incident files/);
});

test('a script that calls `paseo` by name also gets the fake one', { skip: process.platform === 'win32' }, async context => {
  const directory = scratch(context), script = path.join(directory, 'by-name.mjs'), answer = path.join(directory, 'answer');
  // It asks only for the version: if this check ever fails, the real command answers.
  writeFileSync(script, `import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(answer)}, execFileSync('paseo', ['--version']));
`);
  await startsOf(script, directory);
  assert.equal(read(answer).trim(), '0.0.0-fake');
});

test('P3-4: check script event readers ignore partial trailing JSON lines and still reject malformed complete lines', async context => {
  const directory = scratch(context), eventsFile = path.join(directory, 'events.jsonl');
  for (const name of ['wake-check.mjs', 'handover-check.mjs', 'rooms-check.mjs']) {
    await context.test(name, () => {
      const source = read(path.join(plugin, 'scripts', name));
      const match = source.match(/^const events = (.+);$/m);
      assert.ok(match, `events reader found in ${name}`);
      const readEvents = new Function('existsSync', 'readFileSync', 'eventsFile', `return (${match[1]})();`);
      writeFileSync(eventsFile, '{"event":"opened","n":1}\n{"event":"turn started","n":2}\n{"event":"partial"');
      assert.deepEqual(readEvents(existsSync, readFileSync, eventsFile), [{ event: 'opened', n: 1 }, { event: 'turn started', n: 2 }]);
      writeFileSync(eventsFile, '{"event":"opened","n":1}\n{bad-json}\n');
      assert.throws(() => readEvents(existsSync, readFileSync, eventsFile), SyntaxError);
    });
  }
});
