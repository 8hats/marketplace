// Builds a release of the plugin for an operator: the plugin folder with runtime files only, a
// deterministic tarball of it, MANIFEST.json and SHA256SUMS. Usage:
//   node scripts/package-release.mjs --out <empty or new folder outside the Git worktree> [--allow-dirty] [--cabinet]
// It checks the connector and contract pins and that the Git tree is clean before it writes anything.
// It needs Node and the system's GNU tar, and no npm package.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const plugin = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const BUNDLE = 'paseo-rooms';
/** The files an operator needs. Everything else stays behind: tests, test support, scripts, dependencies. */
const ROOT_FILES = ['paseo-plugin.json', 'package.json', 'index.server.ts', 'index.client.tsx', 'LICENSE', 'README.md', 'INSTALL.md', '.gitattributes'];
const TREES = ['server', 'client', 'shared', 'contract'];
const EXCLUDED = ['test/', 'test-support/', 'scripts/', 'node_modules/', 'dotfiles other than .gitattributes', 'temporary, backup, key and environment files'];
// Temporary, backup and secret files are never shipped, even if someone committed one below server/.
const unwanted = /(~|\.(tmp|temp|swp|swo|bak|orig|rej|log|pem|key|p12|pfx|crt))$/i;

class Refusal extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const refuse = (code, message) => { throw new Refusal(code, message); };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const run = (command, args, options = {}) => execFileSync(command, args, { cwd: plugin, encoding: 'utf8', maxBuffer: 1 << 28, ...options });

function parse(argv) {
  const options = { out: null, allowDirty: false };
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === '--cabinet') options.cabinet = true;
    else if (argv[index] === '--allow-dirty') options.allowDirty = true;
    else if (argv[index] === '--out') options.out = argv[++index] ?? '';
    else refuse('usage', `Unknown argument ${JSON.stringify(argv[index])}. Usage: package-release.mjs --out <folder> [--allow-dirty] [--cabinet]`);
  }
  if (!options.out) refuse('missing_out', 'Give --out <folder>: an empty or new folder outside the Git worktree.');
  return options;
}

const inside = (child, parent) => child === parent || child.startsWith(`${parent}${path.sep}`);

/** The output folder, checked. Returns whether it exists already. Nothing is created here. */
function checkOut(out, top) {
  const realTop = realpathSync(top);
  let info = null;
  try { info = lstatSync(out); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const parent = path.dirname(out);
  if (!info && !(existsSync(parent) && statSync(parent).isDirectory())) refuse('out_parent_missing', `${parent} does not exist. Create it first.`);
  // Where the files would really go, links resolved.
  const real = info ? realpathSync(out) : path.join(realpathSync(parent), path.basename(out));
  if ([out, real].some(where => inside(where, top) || inside(where, realTop))) refuse('out_inside_worktree', `${out} is inside the Git worktree ${top}. Choose a folder outside it.`);
  if (!info) return false;
  if (info.isSymbolicLink()) refuse('out_is_symlink', `${out} is a link. Give the real folder.`);
  if (!info.isDirectory()) refuse('out_not_directory', `${out} is not a folder.`);
  if (readdirSync(out).length > 0) refuse('out_not_empty', `${out} is not empty. Give an empty or new folder.`);
  return true;
}

function checkPins() {
  const pinSource = readFileSync(path.join(plugin, 'server', 'connector', 'pin.mjs'), 'utf8');
  const connector = { package: /package: '([^']+)'/.exec(pinSource)?.[1], version: /version: '([^']+)'/.exec(pinSource)?.[1], sha256: /sha256: '([0-9a-f]{64})'/.exec(pinSource)?.[1] };
  const actual = sha256(readFileSync(path.join(plugin, 'server', 'connector', 'cowork-mcp.txt')));
  if (!connector.sha256 || connector.sha256 !== actual) refuse('connector_pin_mismatch', `server/connector/cowork-mcp.txt has sha256 ${actual}, server/connector/pin.mjs pins ${connector.sha256 ?? 'nothing'}.`);
  const pin = Object.fromEntries(readFileSync(path.join(plugin, 'contract', 'pin.txt'), 'utf8').trim().split('\n').map(line => line.trim().split(': ')));
  for (const [key, file] of [['sha256_contract', 'incident-contract-v1.md'], ['sha256_fixtures', 'incident-fixtures-v1.json']]) {
    const found = sha256(readFileSync(path.join(plugin, 'contract', file)));
    if (pin[key] !== found) refuse('contract_pin_mismatch', `contract/${file} has sha256 ${found}, contract/pin.txt pins ${pin[key] ?? 'nothing'}.`);
  }
  if (!pin.version) refuse('contract_pin_mismatch', 'contract/pin.txt names no version.');
  return { connector, contract: { name: pin.contract, version: pin.version, sha256_contract: pin.sha256_contract, sha256_fixtures: pin.sha256_fixtures } };
}

function shipped(file) {
  if (ROOT_FILES.includes(file)) return true;
  const parts = file.split('/');
  return TREES.includes(parts[0]) && parts.length > 1 && !parts.some(part => part.startsWith('.') || part === 'node_modules' || unwanted.test(part));
}

/** The plugin's files that Git tracks or would track, filtered by the allowlist. */
function selectFiles() {
  const listed = run('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.']).split('\0').filter(Boolean);
  const files = [...new Set(listed)].filter(shipped).filter(file => existsSync(path.join(plugin, file))).sort();
  for (const file of files) if (!lstatSync(path.join(plugin, file)).isFile()) refuse('unsafe_file', `${file} is not a regular file.`);
  const missing = ROOT_FILES.filter(file => !files.includes(file));
  if (missing.length > 0) refuse('missing_file', `The release needs ${missing.join(', ')}.`);
  return files;
}

function walk(directory, prefix = '') {
  return readdirSync(path.join(directory, prefix), { withFileTypes: true }).flatMap(entry => {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? walk(directory, relative) : [relative];
  });
}
const folders = directory => [directory, ...readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).flatMap(entry => folders(path.join(directory, entry.name)))];
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const describe = (out, file) => { const bytes = readFileSync(path.join(out, file)); return { path: file, sha256: sha256(bytes), size: bytes.length }; };

/** A tarball that depends only on the files: sorted names, time 0, owner 0, no group or other write. */
function tarball(out, filename) {
  const tar = run('tar', ['--create', '--format=gnu', '--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '--mode=u=rwX,go=rX',
    '--file=-', '--directory', out, BUNDLE], { encoding: 'buffer', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });
  writeFileSync(path.join(out, filename), gzipSync(tar, { level: 9 }), { mode: 0o644 });
  const entries = run('tar', ['-tzf', path.join(out, filename)]).split('\n').filter(entry => entry && !entry.endsWith('/')).sort();
  const expected = walk(path.join(out, BUNDLE)).map(file => `${BUNDLE}/${file}`).sort();
  if (JSON.stringify(entries) !== JSON.stringify(expected)) refuse('tarball_mismatch', 'The tarball does not list the files of the plugin folder.');
}

function packageRelease({ out: given, allowDirty, cabinet }) {
  // `npm run` starts scripts in the package folder; a relative path means the caller's folder.
  const out = path.resolve(process.env.INIT_CWD ?? process.cwd(), given);
  let top;
  try { top = run('git', ['rev-parse', '--show-toplevel']).trim(); } catch { refuse('not_a_git_worktree', `${plugin} is not in a Git worktree, so the release would name no commit.`); }
  const existed = checkOut(out, top);
  const pins = checkPins();
  const changes = run('git', ['status', '--porcelain'], { cwd: top }).split('\n').filter(Boolean);
  if (changes.length > 0 && !allowDirty) refuse('dirty_tree', `The Git tree has changes (${changes.slice(0, 5).join('; ')}${changes.length > 5 ? '; …' : ''}). Commit them, or pass --allow-dirty for a test build.`);
  const commit = run('git', ['rev-parse', 'HEAD']).trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) refuse('not_a_git_worktree', `HEAD is ${commit}, not a commit.`);
  const files = selectFiles();
  const manifestOf = JSON.parse(readFileSync(path.join(plugin, 'paseo-plugin.json'), 'utf8')), packageOf = JSON.parse(readFileSync(path.join(plugin, 'package.json'), 'utf8'));
  if (manifestOf.id !== BUNDLE) refuse('unexpected_plugin_id', `paseo-plugin.json names ${manifestOf.id}, not ${BUNDLE}.`);
  const name = `${BUNDLE}-${packageOf.version}-${commit.slice(0, 7)}${cabinet ? '-cabinet' : ''}.tar.gz`;

  // Everything is checked. From here on a failure removes what was written.
  try {
    if (!existed) mkdirSync(out, { mode: 0o755 });
    for (const file of files) {
      const target = path.join(out, BUNDLE, file);
      let bytes = readFileSync(path.join(plugin, file));
      if (cabinet && file === 'index.server.ts') {
        const entry = 'export default createPlugin({ connectorSource, shimSource, commandSource, pageCalls });';
        const source = bytes.toString('utf8');
        if (!source.endsWith(entry + '\n')) refuse('unexpected_entry', 'Cannot set Cabinet mode on this entry.');
        bytes = source.slice(0, -entry.length - 1) + 'export default createPlugin({ cabinet: true, connectorSource, shimSource, commandSource, pageCalls });\n';
      }
      mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
      writeFileSync(target, bytes, { mode: 0o644, flag: 'wx' });
      chmodSync(target, 0o644);
    }
    // The umask may have narrowed the folders' mode.
    for (const directory of folders(path.join(out, BUNDLE))) chmodSync(directory, 0o755);
    tarball(out, name);
    const listed = [...walk(path.join(out, BUNDLE)).map(file => describe(out, `${BUNDLE}/${file}`)), describe(out, name)].sort(byPath);
    const manifest = {
      ...(cabinet ? { cabinet: true } : {}),
      plugin_id: BUNDLE, version: packageOf.version, git_commit: commit, git_dirty: changes.length > 0,
      paseo_requirement: manifestOf.requirements?.paseo ?? null, node_requirement: packageOf.engines?.node ?? null,
      connector_pin_sha256: pins.connector.sha256, connector: pins.connector,
      contract_version: pins.contract.version, contract: pins.contract,
      tarball: name, file_count: listed.length - 1, excluded: EXCLUDED, files: listed,
    };
    writeFileSync(path.join(out, 'MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });
    const sums = [...listed, describe(out, 'MANIFEST.json')].sort(byPath).map(item => `${item.sha256}  ${item.path}\n`).join('');
    writeFileSync(path.join(out, 'SHA256SUMS'), sums, { mode: 0o644 });
    return { result: 'ok', out, bundle: path.join(out, BUNDLE), tarball: path.join(out, name), manifest: path.join(out, 'MANIFEST.json'), files: manifest.file_count, git_commit: commit, git_dirty: manifest.git_dirty };
  } catch (error) {
    if (existed) for (const entry of readdirSync(out)) rmSync(path.join(out, entry), { recursive: true, force: true });
    else rmSync(out, { recursive: true, force: true });
    throw error;
  }
}

try {
  console.log(JSON.stringify(packageRelease(parse(process.argv.slice(2))), null, 2));
} catch (error) {
  console.error(JSON.stringify({ result: 'refused', code: error.code ?? 'failed', message: error.message }));
  process.exitCode = 2;
}
