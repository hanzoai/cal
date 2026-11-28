import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'

const root = resolve(import.meta.dirname, '..')

test('cal app: core entrypoints, api client, and embed bundle exist', () => {
  for (const rel of ['src/main.tsx', 'src/App.tsx', 'src/api.ts', 'src/embed.ts', 'index.html']) {
    assert.equal(existsSync(resolve(root, rel)), true, `Missing ${rel}`)
  }
  const api = readFileSync(resolve(root, 'src/api.ts'), 'utf8')
  assert.ok(api.length > 0, 'api.ts is non-empty')
})
