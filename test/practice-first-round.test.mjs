import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

const name = 'practice-first-round'
const root = join('plugins', name)
const json = async path => JSON.parse(await readFile(path, 'utf8'))

test('both catalogues point to the same Practice Coach release', async () => {
  const claude = await json('.claude-plugin/marketplace.json')
  const codex = await json('.agents/plugins/marketplace.json')
  const entry = catalogue => {
    const matches = catalogue.plugins.filter(plugin => plugin.name === name)
    assert.equal(matches.length, 1)
    return matches[0]
  }
  assert.equal(entry(claude).source, './plugins/' + name)
  assert.deepEqual(entry(codex).source, { source: 'local', path: entry(claude).source })
  const plugin = await json(join(root, '.claude-plugin', 'plugin.json'))
  const other = await json(join(root, '.codex-plugin', 'plugin.json'))
  assert.equal(plugin.name, name)
  assert.equal(other.name, name)
  assert.equal(other.version, plugin.version)
  assert.equal(other.skills, './skills/')
  assert.equal(other.interface.displayName, 'Practice Coach: First Round')
})

test('one self-contained skill includes six questions with coaching notes', async () => {
  const skills = join(root, 'skills')
  assert.deepEqual(await readdir(skills), [name])
  assert.deepEqual(await readdir(join(skills, name)), ['SKILL.md'])
  const skill = await readFile(join(skills, name, 'SKILL.md'), 'utf8')
  assert.ok(skill.startsWith('---\nname: ' + name + '\n'))
  const exercises = skill.split(/^## /m).slice(1)
  assert.equal(exercises.length, 6)
  for (const exercise of exercises) {
    assert.doesNotMatch(exercise, /^[A-Z]\d+\./)
    const parts = exercise.split('### For the coach')
    assert.equal(parts.length, 2)
    assert.match(parts[0], /\*\*Your turn\.\*\*/)
    assert.doesNotMatch(parts[0], /\*\*(Good|Also fine|Missing|Great agent)\.\*\*/)
    for (const label of ['Good', 'Also fine', 'Missing', 'Great agent']) {
      assert.ok(parts[1].includes('**' + label + '.**'))
    }
  }
})
