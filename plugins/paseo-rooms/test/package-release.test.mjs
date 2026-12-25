// The release bundle: only runtime and operator files, pinned bytes, a manifest and sums that match the
// disk, a tarball that unpacks to the same files, and refusals that write nothing.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CONNECTOR } from '../server/connector/pin.mjs';
import { scratch } from '../test-support/storage.mjs';

const plugin = fileURLToPath(new URL('..', import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
// Git without the account's settings, so a global ignore list or signing cannot change a result.
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], { cwd, env, encoding: 'utf8' }).trim();
const ROOT_FILES = ['.gitattributes', 'INSTALL.md', 'LICENSE', 'README.md', 'index.client.tsx', 'index.server.ts', 'package.json', 'paseo-plugin.json'];

/** Every file below a folder, as sorted relative paths. */
function walk(directory, prefix = '') {
  return readdirSync(path.join(directory, prefix), { withFileTypes: true }).flatMap(entry => {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? walk(directory, relative) : [relative];
  }).sort();
}

/** A copy of the plugin as the only content of its own Git repository, committed, so the tree is clean. */
function repository(t, change = () => {}) {
  const base = path.dirname(scratch(t)), source = path.join(base, 'source');
  cpSync(plugin, source, { recursive: true, filter: from => !from.split(path.sep).includes('node_modules') });
  change(source);
  git(source, 'init', '-q');
  git(source, 'add', '-A');
  git(source, 'commit', '-q', '-m', 'release');
  return { base, source };
}
const commit = (source, message = 'change') => { git(source, 'add', '-A'); git(source, 'commit', '-q', '-m', message); };

function bundle(source, ...args) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [path.join(source, 'scripts', 'package-release.mjs'), ...args], { env, encoding: 'utf8' });
  const last = stderr.trim().split('\n').at(-1);
  let refusal = null;
  try { refusal = JSON.parse(last); } catch { /* not a refusal */ }
  return { status, stdout, stderr, code: refusal?.code, result: status === 0 ? JSON.parse(stdout) : null };
}

test('a release has exactly the runtime files, and its manifest and sums match the bytes on disk', t => {
  const planted = ['node_modules/dep/index.js', 'server/node_modules/dep.js', 'server/.env', 'server/notes.tmp', 'server/key.pem', 'server/backup.mjs~', 'client/key.pem', 'shared/.env',
    'contract/.DS_Store', '.npmrc', '.env', 'notes.txt', 'test/extra.test.mjs', 'test-support/extra.mjs', 'scripts/extra.mjs'];
  const { base, source } = repository(t, folder => {
    for (const file of planted) { mkdirSync(path.dirname(path.join(folder, file)), { recursive: true }); writeFileSync(path.join(folder, file), 'secret=1\n'); }
  });
  const out = path.join(base, 'out'), head = git(source, 'rev-parse', 'HEAD');
  const { status, stderr, result } = bundle(source, '--out', out);
  assert.equal(status, 0, stderr);
  const { version } = JSON.parse(readFileSync(path.join(plugin, 'package.json'), 'utf8'));
  const tarball = `paseo-rooms-${version}-${head.slice(0, 7)}.tar.gz`;
  assert.deepEqual(readdirSync(out).sort(), ['MANIFEST.json', 'SHA256SUMS', 'paseo-rooms', tarball].sort());
  assert.equal(result.tarball, path.join(out, tarball));

  // The allowlist, from the plugin's own files: the root files above and these four folders, nothing else.
  const files = walk(path.join(out, 'paseo-rooms'));
  const expected = walk(plugin).filter(file => ROOT_FILES.includes(file) || /^(server|client|shared|contract)\//.test(file)).filter(file => !file.split('/').includes('node_modules'));
  assert.deepEqual(files, expected);
  for (const file of planted) assert.ok(!files.includes(file), `${file} is not shipped`);
  for (const file of files) {
    assert.ok(!/^(test|test-support|scripts|node_modules)\//.test(file), file);
    assert.ok(file === '.gitattributes' || !file.split('/').some(part => part.startsWith('.')), `no dotfile: ${file}`);
    assert.deepEqual(readFileSync(path.join(out, 'paseo-rooms', file)), readFileSync(path.join(source, file)), `${file} is copied byte for byte`);
  }
  for (const file of ['INSTALL.md', 'index.server.ts', 'index.client.tsx', 'client/page.html.txt', 'shared/page.ts', 'paseo-plugin.json', 'server/plugin.mjs', 'server/connector/cowork-mcp.txt', 'contract/pin.txt']) assert.ok(files.includes(file), file);

  const manifest = JSON.parse(readFileSync(path.join(out, 'MANIFEST.json'), 'utf8'));
  const pin = Object.fromEntries(readFileSync(path.join(plugin, 'contract', 'pin.txt'), 'utf8').trim().split('\n').map(line => line.split(': ')));
  assert.equal(manifest.plugin_id, 'paseo-rooms');
  assert.equal(manifest.version, version);
  assert.equal(manifest.git_commit, head);
  assert.match(manifest.git_commit, /^[0-9a-f]{40}$/);
  assert.equal(manifest.git_dirty, false);
  assert.equal(manifest.paseo_requirement, '>=0.21.4');
  assert.equal(manifest.node_requirement, '>=22');
  assert.equal(manifest.connector_pin_sha256, CONNECTOR.sha256);
  assert.equal(manifest.connector_pin_sha256, sha256(readFileSync(path.join(out, 'paseo-rooms', 'server', 'connector', 'cowork-mcp.txt'))));
  assert.equal(manifest.contract_version, pin.version);
  assert.equal(manifest.file_count, files.length);
  // Every file of the plugin folder and the tarball, sorted, each with the bytes on disk.
  const listed = manifest.files.map(item => item.path);
  assert.deepEqual(listed, [...files.map(file => `paseo-rooms/${file}`), tarball].sort());
  for (const item of manifest.files) {
    const bytes = readFileSync(path.join(out, item.path));
    assert.deepEqual([item.sha256, item.size], [sha256(bytes), bytes.length], item.path);
  }

  const sums = readFileSync(path.join(out, 'SHA256SUMS'), 'utf8').trim().split('\n').map(line => /^([0-9a-f]{64}) {2}(.+)$/.exec(line));
  assert.ok(sums.every(Boolean), 'sha256sum format');
  assert.deepEqual(sums.map(match => match[2]), [...listed, 'MANIFEST.json'].sort());
  for (const [, hash, file] of sums) assert.equal(hash, sha256(readFileSync(path.join(out, file))), file);
  assert.match(execFileSync('sha256sum', ['--check', '--strict', 'SHA256SUMS'], { cwd: out, encoding: 'utf8' }), /MANIFEST\.json: OK/);
});

test('the tarball unpacks to the same files, with neutral owners and times, and a second build has the same bytes', t => {
  const { base, source } = repository(t);
  const first = path.join(base, 'first'), second = path.join(base, 'second'), unpacked = path.join(base, 'unpacked');
  assert.equal(bundle(source, '--out', first).status, 0);
  const [tarball] = readdirSync(first).filter(name => name.endsWith('.tar.gz'));
  mkdirSync(unpacked);
  execFileSync('tar', ['-xzf', path.join(first, tarball), '-C', unpacked]);
  assert.deepEqual(readdirSync(unpacked), ['paseo-rooms']);
  const files = walk(path.join(first, 'paseo-rooms'));
  assert.deepEqual(walk(path.join(unpacked, 'paseo-rooms')), files);
  for (const file of files) assert.deepEqual(readFileSync(path.join(unpacked, 'paseo-rooms', file)), readFileSync(path.join(first, 'paseo-rooms', file)), file);
  const entries = execFileSync('tar', ['--numeric-owner', '-tvzf', path.join(first, tarball)], { encoding: 'utf8', env: { ...env, TZ: 'UTC' } }).trim().split('\n');
  for (const line of entries) assert.match(line, /^\S+ 0\/0 +\d+ 1970-01-01 00:00 paseo-rooms(\/|$)/, line);
  for (const line of entries) assert.ok(line[5] !== 'w' && line[8] !== 'w', `nothing writable by group or others: ${line}`);

  assert.equal(bundle(source, '--out', second).status, 0);
  assert.deepEqual(readFileSync(path.join(second, tarball)), readFileSync(path.join(first, tarball)), 'the same tarball');
  assert.equal(readFileSync(path.join(second, 'MANIFEST.json'), 'utf8'), readFileSync(path.join(first, 'MANIFEST.json'), 'utf8'));
  assert.equal(readFileSync(path.join(second, 'SHA256SUMS'), 'utf8'), readFileSync(path.join(first, 'SHA256SUMS'), 'utf8'));
});

test('a connector or a contract that does not match its pin is refused, and nothing is written', t => {
  const { base, source } = repository(t);
  const out = path.join(base, 'out');
  const original = file => readFileSync(path.join(plugin, file));
  for (const [file, code] of [['server/connector/cowork-mcp.txt', 'connector_pin_mismatch'], ['contract/incident-contract-v1.md', 'contract_pin_mismatch'], ['contract/incident-fixtures-v1.json', 'contract_pin_mismatch']]) {
    appendFileSync(path.join(source, file), '\n');
    commit(source, `damage ${file}`);
    const refused = bundle(source, '--out', out);
    assert.deepEqual([refused.status, refused.code], [2, code], `${file}: ${refused.stderr}`);
    assert.equal(existsSync(out), false, 'nothing is written');
    writeFileSync(path.join(source, file), original(file));
    commit(source, `repair ${file}`);
  }
  // The pin itself is checked too: a pin that names other bytes is refused the same way.
  const pinFile = path.join(source, 'server', 'connector', 'pin.mjs');
  writeFileSync(pinFile, readFileSync(pinFile, 'utf8').replace(CONNECTOR.sha256, '0'.repeat(64)));
  commit(source, 'damage the pin');
  assert.equal(bundle(source, '--out', out).code, 'connector_pin_mismatch');
  assert.equal(existsSync(out), false);
});

test('a tree with changes is refused unless --allow-dirty is given', t => {
  const { base, source } = repository(t);
  const out = path.join(base, 'out');
  writeFileSync(path.join(source, 'untracked.txt'), 'x');
  let refused = bundle(source, '--out', out);
  assert.deepEqual([refused.status, refused.code], [2, 'dirty_tree'], refused.stderr);
  assert.equal(existsSync(out), false);
  execFileSync('rm', [path.join(source, 'untracked.txt')]);
  appendFileSync(path.join(source, 'README.md'), '\nA local change.\n');
  refused = bundle(source, '--out', out);
  assert.deepEqual([refused.status, refused.code], [2, 'dirty_tree']);
  assert.equal(existsSync(out), false);
  const allowed = bundle(source, '--out', out, '--allow-dirty');
  assert.equal(allowed.status, 0, allowed.stderr);
  const manifest = JSON.parse(readFileSync(path.join(out, 'MANIFEST.json'), 'utf8'));
  assert.equal(manifest.git_dirty, true);
  assert.match(readFileSync(path.join(out, 'paseo-rooms', 'README.md'), 'utf8'), /A local change\./);
});

test('a missing, linked or non-empty --out, or one inside the Git worktree, is refused and left unchanged', t => {
  const { base, source } = repository(t);
  for (const args of [[], ['--out'], ['--out', '']]) {
    const refused = bundle(source, ...args);
    assert.deepEqual([refused.status, refused.code], [2, 'missing_out'], JSON.stringify(args));
  }
  assert.equal(bundle(source, '--unknown').code, 'usage');

  // Inside this repository's worktree, and inside the scratch copy's own, also when reached through a link.
  const inPlugin = path.join(plugin, 'release-out'), top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: plugin, encoding: 'utf8' }).trim();
  for (const out of [inPlugin, top, path.join(top, 'release-out')]) {
    const refused = bundle(plugin, '--out', out);
    assert.deepEqual([refused.status, refused.code], [2, 'out_inside_worktree'], `${out}: ${refused.stderr}`);
  }
  assert.equal(existsSync(inPlugin), false);
  assert.equal(existsSync(path.join(top, 'release-out')), false);
  const viaLink = path.join(base, 'source-link');
  symlinkSync(source, viaLink);
  assert.equal(bundle(source, '--out', path.join(viaLink, 'release')).code, 'out_inside_worktree');
  assert.equal(existsSync(path.join(source, 'release')), false);

  const target = path.join(base, 'target'), link = path.join(base, 'link');
  mkdirSync(target);
  symlinkSync(target, link);
  assert.equal(bundle(source, '--out', link).code, 'out_is_symlink');
  assert.deepEqual(readdirSync(target), []);
  assert.ok(lstatSync(link).isSymbolicLink());

  const full = path.join(base, 'full');
  mkdirSync(full);
  writeFileSync(path.join(full, 'keep.txt'), 'keep');
  assert.equal(bundle(source, '--out', full).code, 'out_not_empty');
  assert.deepEqual(readdirSync(full), ['keep.txt']);
  assert.equal(readFileSync(path.join(full, 'keep.txt'), 'utf8'), 'keep');

  assert.equal(bundle(source, '--out', path.join(base, 'no', 'such', 'parent')).code, 'out_parent_missing');
  assert.equal(existsSync(path.join(base, 'no')), false);
  writeFileSync(path.join(base, 'a-file'), '');
  assert.equal(bundle(source, '--out', path.join(base, 'a-file')).code, 'out_not_directory');

  // An empty folder that exists is fine.
  const empty = path.join(base, 'empty');
  mkdirSync(empty);
  const made = bundle(source, '--out', empty);
  assert.equal(made.status, 0, made.stderr);
  assert.ok(existsSync(path.join(empty, 'MANIFEST.json')));
});

test('Cabinet is a separate build with the policy fixed in the packaged entry', t => {
  const { base, source } = repository(t);
  const out = path.join(base, 'cabinet');
  const { status, stderr, result } = bundle(source, '--cabinet', '--out', out);
  assert.equal(status, 0, stderr);
  assert.match(readFileSync(path.join(result.bundle, 'index.server.ts'), 'utf8'), /createPlugin\(\{ cabinet: true,/);
  assert.equal(JSON.parse(readFileSync(result.manifest)).cabinet, true);
  assert.match(result.tarball, /-cabinet\.tar\.gz$/);
  assert.doesNotMatch(readFileSync(path.join(source, 'index.server.ts'), 'utf8'), /cabinet: true/);
});
