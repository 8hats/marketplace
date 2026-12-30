import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});
const accepts = port => new Promise(resolve => {
  const socket = net.connect(port, '127.0.0.1', () => { socket.destroy(); resolve(true); }).once('error', () => resolve(false));
});

/**
 * A real Paseo daemon with its own home, storage, port and a copy of this plugin, for the checks in
 * `scripts`. It never uses the owner's daemon (port 6767) or home folder.
 */
export class ThrowawayDaemon {
  constructor(paseoBin = process.env.PASEO_BIN) {
    assert.ok(paseoBin && path.isAbsolute(paseoBin), 'Set PASEO_BIN to the absolute path of the paseo command to test.');
    const work = mkdtempSync('/var/tmp/paseo-rooms-daemon-');
    Object.assign(this, { paseoBin, work, home: path.join(work, 'paseo-home'), root: path.join(work, 'storage'), plugin: path.join(work, 'plugin') });
    // A clean environment: nothing from the calling shell, its Paseo agent or its home folder.
    this.env = {
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, LANG: 'C.UTF-8', HOME: path.join(work, 'user-home'),
      PASEO_HOME: this.home, PASEO_ROOMS_HOME: this.root, NODE_EXTRA_CA_CERTS: path.join(work, 'cert.pem'),
      // Without this, the plugin would write into the account's real incident files. test/daemon-root.test.mjs checks it.
      INCIDENTS_ROOT_FOR_TESTS: path.join(work, 'incidents'),
    };
  }

  /** Starts the room on localhost and writes the daemon's settings. @param settings more of them. */
  async prepare(room, settings = {}) {
    const { work, env, home, root } = this;
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(env.HOME, { mode: 0o700 });
    // Start untied like an upgraded 0.5.0 so scripts never write to ~/.8hats-packages of this account.
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const bindingsFile = path.join(root, 'bindings.json');
    if (!existsSync(bindingsFile)) writeFileSync(bindingsFile, '{"version":1,"agents":{}}\n', { mode: 0o600 });
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost', '-keyout', path.join(work, 'key.pem'), '-out', env.NODE_EXTRA_CA_CERTS], { stdio: 'ignore' });
    await room.listen({ key: readFileSync(path.join(work, 'key.pem')), cert: readFileSync(env.NODE_EXTRA_CA_CERTS) });
    // The plugin accepts links only from this server.
    env.AC_COWORK_URL = room.origin;
    // Install a copy, so the check also shows that the plugin needs nothing outside its folder.
    cpSync(fileURLToPath(new URL('..', import.meta.url)), this.plugin, { recursive: true });
    do this.port = await freePort(); while (this.port === 6767);
    writeFileSync(path.join(home, 'config.json'), JSON.stringify({ version: 1, pluginsEnabled: true,
      daemon: { listen: `127.0.0.1:${this.port}`, relay: { enabled: false } }, features: { dictation: { enabled: false }, voiceMode: { enabled: false } }, ...settings }));
    return execFileSync(this.paseoBin, ['--version'], { env, encoding: 'utf8' }).trim();
  }

  paseo = async (...args) => {
    const { stdout } = await promisify(execFile)(this.paseoBin, [...args, '--home', this.home], { env: this.env, cwd: this.work, timeout: 120000 });
    return stdout.trim();
  };

  /** Stops the daemon and deletes its folder. Returns what is left. */
  async remove() {
    let stopError;
    await this.paseo('daemon', 'stop', '--force').catch(error => { stopError = String(error); });
    const portOpen = this.port ? await accepts(this.port) : false;
    // Keep the folder while the daemon still runs; deleting it would hide the process.
    if (!portOpen) rmSync(this.work, { recursive: true, force: true });
    return { portOpen, folderExists: existsSync(this.work), ...(stopError ? { stopError } : {}) };
  }
}
