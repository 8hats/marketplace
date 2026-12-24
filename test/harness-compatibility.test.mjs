import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'

for (const name of ['au-cowork-personal', 'au-cowork-moderator']) {
  test(`${name} declares independently executable Harness MCP compatibility`, async () => {
    const root = resolve('plugins', name)
    const manifest = JSON.parse(await readFile(resolve(root, 'harness.json'), 'utf8'))
    assert.deepEqual(manifest, { schemaVersion: 1, mcp: '.mcp.json' })
    const mcp = JSON.parse(await readFile(resolve(root, manifest.mcp), 'utf8'))
    const native = JSON.parse(await readFile(resolve(root, '.codex-plugin/plugin.json'), 'utf8'))
    assert.equal(native.name, name)
    for (const server of Object.values(mcp.mcpServers)) {
      assert.equal(server.type, 'stdio')
      assert.equal(server.command, 'node')
      assert.equal(server.cwd, '${CODEX_PLUGIN_ROOT}')
      assert.equal(server.args.length, 1)
      assert.equal((await stat(resolve(root, server.args[0]))).isFile(), true)
    }
  })
}

// Codex does not expand ${CODEX_PLUGIN_ROOT} in cwd, resolves "." to the installed plugin, and hands over only the variables
// that env_vars names. Harness requires .mcp.json as it is, so Codex has a file of its own.
for (const name of ['au-cowork-personal', 'au-cowork-moderator']) {
  test(`${name} can be installed in Codex, starts there and gets its settings`, async () => {
    const root = resolve('plugins', name)
    const index = JSON.parse(await readFile('.agents/plugins/marketplace.json', 'utf8'))
    assert.deepEqual(index.plugins.filter((plugin) => plugin.name === name).map((plugin) => plugin.source), [{ source: 'local', path: `./plugins/${name}` }])
    const native = JSON.parse(await readFile(resolve(root, '.codex-plugin/plugin.json'), 'utf8'))
    const { mcpServers } = JSON.parse(await readFile(resolve(root, native.mcpServers), 'utf8'))
    assert.deepEqual(Object.keys(mcpServers), ['au-cowork'])
    const server = mcpServers['au-cowork']
    assert.equal(server.command, 'node')
    assert.equal(server.cwd, '.')
    assert.equal((await stat(resolve(root, server.args[0]))).isFile(), true)
    const source = await readFile(resolve(root, 'src/central-client.mjs'), 'utf8') + await readFile(resolve(root, 'src/server.mjs'), 'utf8')
    const settings = new Set(source.match(/(?<=\benv\.)(?:AC_COWORK|PASEO_ROOMS)_[A-Z_]+/g))
    assert.deepEqual([...server.env_vars].sort(), [...settings].sort())
  })
}
