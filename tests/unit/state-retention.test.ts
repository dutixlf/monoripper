import { expect, test } from 'bun:test'
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StoredOperation } from '../../src/control-types'
import { retainedOperations, StateStore } from '../../src/state-store'
import { until } from '../helpers/control'

const scope = { project: 'retention', environment: 'development', contexts: ['api', 'jobs'], initial: { api: 1 } }
const operation = (index: number, extra: Partial<StoredOperation> = {}): StoredOperation => ({ id: crypto.randomUUID(), requestId: `r-${index}`, context: 'api', replicas: 1,
  previousReplicas: 1, payloadHash: 'a'.repeat(64), revision: index, phase: 'succeeded', createdAt: 1, updatedAt: 1, ...extra })
async function temporary(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'monoripper-retention-'))
  try { await run(directory) } finally { await chmod(directory, 0o700); await rm(directory, { recursive: true, force: true }) }
}
const snapshot = (operations: StoredOperation[], revision = 10_000) => JSON.stringify({ schemaVersion: 2, project: scope.project, environment: scope.environment, revision,
  desired: { api: 1, jobs: 2 }, releases: {}, serving: {}, lastGood: {}, autoscale: {}, operations })

test('a state file at the old 10000 operation limit opens, keeps the newest and every active operation, and accepts changes', () => temporary(async directory => {
  const active = operation(0, { context: 'jobs', replicas: 2, phase: 'applying' })
  await writeFile(join(directory, 'state.json'), snapshot([active, ...Array.from({ length: 9999 }, (_, index) => operation(index + 1))]))
  const store = await StateStore.open({ ...scope, directory })
  try {
    const kept = store.current.operations
    expect(kept).toHaveLength(retainedOperations.operator + 1)
    expect(kept[0]!.id).toBe(active.id)
    expect(kept[1]!.requestId).toBe(`r-${10_000 - retainedOperations.operator}`)
    expect(kept.at(-1)!.requestId).toBe('r-9999')
    await store.update(next => { next.revision++; next.operations.push(operation(10_001)) })
    expect(JSON.parse(await readFile(join(directory, 'state.json'), 'utf8')).operations).toHaveLength(retainedOperations.operator + 1)
  } finally { await store.close() }
}))

test('autoscaler operations never displace operator operations', async () => {
  const store = await StateStore.open(scope)
  await store.update(next => {
    next.revision = 5000
    next.operations.push(operation(0), ...Array.from({ length: 3000 }, (_, index) => operation(index + 1, { origin: 'autoscaler' })))
  })
  expect(store.current.operations).toHaveLength(retainedOperations.autoscaler + 1)
  expect(store.current.operations[0]!.requestId).toBe('r-0')
  await store.close()
})

test('hot reads share one frozen snapshot that updates replace', async () => {
  const store = await StateStore.open(scope)
  const before = store.current
  expect(store.current).toBe(before)
  expect(() => { (before.desired as Record<string, number>).api = 9 }).toThrow()
  await store.update(next => { next.revision++; next.desired.api = 2 })
  expect(before.desired.api).toBe(1)
  expect(store.current.desired.api).toBe(2)
  await store.close()
})

test('storage that works again accepts changes without a restart, and the rejected change is not in the file', () => temporary(async directory => {
  const store = await StateStore.open({ ...scope, directory, retryMs: 20 })
  try {
    let recovered = 0
    store.onRecovered = () => { recovered++ }
    await chmod(directory, 0o500)
    await expect(store.update(next => { next.desired.api = 7 })).rejects.toMatchObject({ code: 'STATE_WRITE_FAILED', message: expect.stringContaining('EACCES') })
    await Bun.sleep(60) // Several failed retries.
    expect(store.healthy).toBe(false)
    await chmod(directory, 0o700)
    await until(() => store.healthy)
    await until(() => recovered === 1)
    expect(JSON.parse(await readFile(join(directory, 'state.json'), 'utf8')).desired.api).toBe(1)
    await store.update(next => { next.desired.api = 3 })
    expect(JSON.parse(await readFile(join(directory, 'state.json'), 'utf8')).desired.api).toBe(3)
  } finally { await chmod(directory, 0o700); await store.close() }
}))

test('temporary files of a killed controller are removed; other files stay', () => temporary(async directory => {
  await writeFile(join(directory, `.state-${crypto.randomUUID()}.tmp`), '{"half":')
  await writeFile(join(directory, 'notes.tmp'), '')
  const store = await StateStore.open({ ...scope, directory })
  await store.close()
  expect((await readdir(directory)).sort()).toEqual(['notes.tmp', 'state.json', 'state.lock'])
}))

test('a rejected state file names the reason and is left unchanged', () => temporary(async directory => {
  const valid = snapshot([])
  const cases: [string, string][] = [
    [valid.slice(0, -20), 'truncated or corrupted'], ['', 'truncated or corrupted'],
    [valid.replace('"retention"', '"other"'), 'another project'], [valid.replace('"jobs":2', '"old":2'), '+jobs, -old'],
  ]
  for (const [content, reason] of cases) {
    await writeFile(join(directory, 'state.json'), content)
    await expect(StateStore.open({ ...scope, directory })).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringContaining(reason) })
    expect(await readFile(join(directory, 'state.json'), 'utf8')).toBe(content)
  }
}))
