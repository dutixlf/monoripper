import { expect, test } from 'bun:test'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineApp, monoripper } from '../../src/index'
import { app, change, processStart, root, sameProcessAlive, until } from '../helpers/control'

const temporary = () => mkdtemp(join(tmpdir(), 'monoripper-longevity-'))

test('while state storage fails, traffic and crash recovery go on and status and readyz report it', async () => {
  const dataDir = await temporary()
  const runtime = await monoripper.serve({ app, root, dataDir, initial: { api: { replicas: 1 } }, http: { port: 0 }, admin: { port: 0 }, recovery: { backoffMs: 20 } })
  try {
    await chmod(dataDir, 0o500)
    await expect(runtime.setContext(change(runtime, 'unused', 1))).rejects.toMatchObject({ code: 'STATE_WRITE_FAILED' })
    expect(runtime.getStatus()).toMatchObject({ healthy: false, error: { code: 'STATE_WRITE_FAILED' } })
    const ready = await fetch(new URL('/-/readyz', runtime.adminUrl!))
    expect(ready.status).toBe(503)
    expect(await ready.json()).toEqual({ status: 'not_ready', contexts: [], storage: 'unavailable' })
    const pid = runtime.status()[0]!.pid
    expect((await fetch(new URL('/api/pid', runtime.url))).status).toBe(200)
    process.kill(pid, 'SIGKILL')
    await until(() => runtime.status().some(worker => worker.ready && worker.pid !== pid))
    expect((await fetch(new URL('/api/pid', runtime.url))).status).toBe(200)
  } finally { await chmod(dataDir, 0o700); await runtime.stop(); await rm(dataDir, { recursive: true, force: true }) }
})

test('a cold start failure names the context, stops workers that already started and releases the lock', async () => {
  const dataDir = await temporary(), pidFile = join(dataDir, 'pid')
  const options = { app, root, dataDir, http: { port: 0 }, env: { STARTUP_PID_FILE: pidFile } }
  let start: string | undefined
  try {
    const failing = monoripper.serve({ ...options, initial: { api: { replicas: 1 }, bad: { replicas: 1 } } })
    const watch = (async () => { await until(async () => await Bun.file(pidFile).exists() && (await Bun.file(pidFile).text()) !== ''); start = processStart(Number(await Bun.file(pidFile).text())) })()
    await expect(failing).rejects.toMatchObject({ code: 'CONTEXT_START_FAILED', message: expect.stringMatching(/^bad: /) })
    await watch
    expect(sameProcessAlive(Number(await Bun.file(pidFile).text()), start)).toBe(false)
    // The lock is free: the next start gets as far as the same context.
    await expect(monoripper.serve({ ...options, initial: {} })).rejects.toMatchObject({ code: 'CONTEXT_START_FAILED' })
  } finally { await rm(dataDir, { recursive: true, force: true }) }
})

test('a context scales to zero and back without counting as a crash', async () => {
  const runtime = await monoripper.serve({ app, root, initial: { api: { replicas: 2 } }, http: { port: 0 } })
  try {
    for (const [replicas, status] of [[0, 503], [2, 200]] as const) {
      expect(await runtime.waitOperation((await runtime.setContext(change(runtime, 'api', replicas))).id)).toMatchObject({ phase: 'succeeded' })
      expect((await fetch(new URL('/api/pid', runtime.url))).status).toBe(status)
    }
    const api = runtime.getStatus().contexts.find(context => context.name === 'api')!
    expect(api).toMatchObject({ readyReplicas: 2, restarts: 0 })
    expect(api.error).toBeUndefined()
  } finally { await runtime.stop() }
})

test('programmatic serve() applies the same validation as config files', async () => {
  const base = { app, root, initial: {}, http: { port: 0 } }
  const invalid: object[] = [
    { app: defineApp({ contexts: app.contexts } as never) },
    { registry: { url: 'https://registry.example/', tokenEnv: 'TOKEN' } },
    { autoscale: { upWindowMs: 20_000, downWindowMs: 5000 } },
    { autoscale: { intervalMs: 60_000 } },
    { recovery: { backoffMs: 1000, maxBackoffMs: 10 } },
    { recovery: { resetAfterMs: 0 } },
  ]
  for (const extra of invalid) {
    const result = await monoripper.serve({ ...base, ...extra } as never).then(runtime => runtime.stop().then(() => 'accepted'), error => error.code)
    expect([extra, result]).toEqual([extra, 'INVALID_CONFIG'])
  }
})
