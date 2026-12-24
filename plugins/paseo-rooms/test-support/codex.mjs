import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * A stand-in for Codex: a copy of Node, so it is a program of its own. Start the shim with `start`, and
 * this program is its parent, as Codex is. Run as `codex sandbox …` it finds the script `sandbox` in its
 * folder, which runs the command with Node's permission model: a read outside `allowed` really fails.
 * The state has only what this stand-in reads; a real one is opaque.
 * `calls()` returns the arguments and the environment of each run. With `broken`, it fails as a sandbox
 * that cannot start. `atStart` is a script that it runs before the command.
 */
export function fakeCodex(work, allowed, { broken = false, atStart = '' } = {}) {
  const directory = path.join(work, 'codex'), executable = path.join(directory, 'codex'), log = path.join(directory, 'log');
  mkdirSync(directory);
  copyFileSync(process.execPath, executable);
  writeFileSync(log, '');
  writeFileSync(path.join(directory, 'sandbox'), `
const { appendFileSync } = require('node:fs'), { spawnSync } = require('node:child_process');
const args = process.argv.slice(2), [option, state, separator, node, ...rest] = args;
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, env: process.env }) + '\\n');
if (${broken} || option !== '--sandbox-state-json' || separator !== '--') { console.error('cannot start'); process.exit(1); }
${atStart}
process.exit(spawnSync(node, ['--permission', '--allow-fs-read=' + JSON.parse(state).allowed, ...rest], { stdio: 'inherit' }).status ?? 1);
`);
  return {
    executable,
    calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)),
    /** The command that starts an MCP server as a child of this program. */
    start: ({ command, args }) => ({ command: executable, args: ['-e', "const [command, ...args] = process.argv.slice(1); require('node:child_process').spawn(command, args, { stdio: 'inherit' }).on('exit', code => process.exit(code ?? 1));", command, ...args], cwd: directory }),
    /** What Codex adds to a tool call for a server that asks for it. */
    meta: { 'codex/sandbox-state-meta': { allowed }, 'codex/sandbox-launcher': { codexExecutable: executable } },
  };
}
