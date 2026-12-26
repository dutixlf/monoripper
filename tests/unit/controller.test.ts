import { expect, test } from 'bun:test'
import { MonoripperError, type Ownership } from '../../src/definitions'
import { breakStorage, digest, harness } from '../helpers/controller'
import { until } from '../helpers/control'

const [v1, v2, v3] = [digest('1'), digest('2'), digest('3')]
const path = (value: string) => [{ method: '*', path: value }]
const releases: Record<string, Record<string, Ownership[]>> = {
  [v1]: { api: path('/api/*'), web: path('/web/*') },
  [v2]: { api: path('/moved/*'), web: path('/moved/*'), extra: path('/extra/*') },
  [v3]: { api: path('/api/*'), web: path('/web/*') },
}
/** Blocks a start until open() is called. */
function gate() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { wait, open }
}

test('a slow deployment of one context does not delay another context, and shutdown waits for both', async () => {
  const slow = gate()
  const h = await harness({ releases, initial: { api: 1, web: 1 } })
  await h.controller.initialize()
  h.hooks.start = context => context === 'api' ? slow.wait : undefined
  const deploying = await h.set('api', { release: v3 })
  await until(() => h.controller.operation(deploying.id).step === 'starting')
  h.ready('web')[0]!.die()
  await until(() => h.ready('web').length === 1)
  expect(await h.done((await h.set('web', { replicas: 3 })).id)).toMatchObject({ phase: 'succeeded' })
  expect(h.controller.operation(deploying.id).phase).toBe('applying')
  let closed = false
  const closing = h.controller.close().then(() => { closed = true })
  await Bun.sleep(20)
  expect(closed).toBe(false)
  slow.open()
  await closing
  expect(h.alive()).toEqual([])
})

test('parallel deployments cannot take the same routes: one switches, the other stops its new replicas and keeps serving', async () => {
  const h = await harness({ releases, initial: { api: 1, web: 1 } })
  await h.controller.initialize()
  const both = gate()
  let starting = 0
  h.hooks.start = () => { starting++; return both.wait }
  const operations = [await h.set('api', { release: v2 }), await h.set('web', { release: v2 })]
  await until(() => starting === 2) // Both passed the first ownership check.
  both.open()
  const results = await Promise.all(operations.map(operation => h.done(operation.id)))
  expect(results.map(result => result.phase).sort()).toEqual(['failed', 'succeeded'])
  expect(results.find(result => result.phase === 'failed')!.error!.code).toBe('OWNERSHIP_CONFLICT')
  const loser = results.find(result => result.phase === 'failed')!.context
  expect(h.controller.owner('GET', `/${loser}/x`)).toBe(loser)
  expect(h.controller.owner('GET', '/moved/x')).toBe(loser === 'api' ? 'web' : 'api')
  expect(h.alive()).toHaveLength(2)
  await h.controller.close()
})

test('contexts scaling in parallel get all their processes or none', async () => {
  const h = await harness({ releases, initial: { api: 0, web: 0 }, settings: { capacity: { maxReplicas: 4 } }, start: () => Bun.sleep(5) })
  await h.controller.initialize()
  const operations = [await h.set('api', { replicas: 3 }), await h.set('web', { replicas: 3 })]
  const results = await Promise.all(operations.map(operation => h.done(operation.id)))
  expect(results.map(result => result.error?.code ?? result.phase)).toEqual(['succeeded', 'CAPACITY_EXCEEDED'])
  expect(h.alive()).toHaveLength(3)
  expect(await h.done((await h.set('web', { replicas: 1 })).id)).toMatchObject({ phase: 'succeeded' }) // Reservations are returned.
  await h.controller.close()
})

test('replicas a running deployment may restore count toward the total limit, so its rollback always fits', async () => {
  const slow = gate()
  const h = await harness({ releases, initial: { api: 40, web: 1 }, settings: { capacity: { maxReplicas: 64 } } })
  await h.controller.initialize()
  h.hooks.start = async context => { if (context === 'api') { await slow.wait; throw new Error('broken release') } }
  const deploying = await h.set('api', { release: v3, replicas: 10 })
  await expect(h.set('web', { replicas: 50 })).rejects.toMatchObject({ code: 'CAPACITY_EXCEEDED' })
  slow.open()
  expect(await h.done(deploying.id)).toMatchObject({ phase: 'failed' })
  expect(h.context('api')).toMatchObject({ desiredReplicas: 40, readyReplicas: 40, release: v1 })
  await h.controller.close()
})

test('a new replica that dies between readiness and the switch fails the deployment and the old release keeps serving', async () => {
  const h = await harness({ releases, initial: { api: 1 } })
  await h.controller.initialize()
  const update = h.store.update.bind(h.store)
  h.store.update = async change => {
    const result = await update(change)
    if (h.store.current.operations.some(operation => operation.step === 'switching')) for (const worker of h.alive()) if (!worker.published) worker.die()
    return result
  }
  expect(await h.done((await h.set('api', { release: v3 })).id)).toMatchObject({ phase: 'failed', error: { code: 'CONTEXT_START_FAILED' } })
  expect(h.context('api')).toMatchObject({ readyReplicas: 1, release: v1, servingRelease: v1 })
  await h.controller.close()
})

test('a replica that dies during a failing operation is still replaced', async () => {
  const slow = gate()
  const h = await harness({ releases, initial: { api: 1 }, settings: { recovery: { backoffMs: 1 } } })
  await h.controller.initialize()
  h.hooks.start = async (_context, source) => { if (source.release === v3) { await slow.wait; throw new Error('broken release') } }
  // The exit is handled while the operation is accepted but not finished, where recovery leaves the context to the operation.
  const deploying = h.set('api', { release: v3 })
  h.ready('api')[0]!.die()
  const { id } = await deploying
  await Bun.sleep(20)
  slow.open()
  expect(await h.done(id)).toMatchObject({ phase: 'failed' })
  await until(() => h.ready('api').length === 1)
  expect(h.ready('api')[0]!.release).toBe(v1)
  await h.controller.close()
})

test('a storage failure after the switch still drains the old replicas, and the operation finishes once storage works', async () => {
  const h = await harness({ releases, initial: { api: 2 } })
  await h.controller.initialize()
  let repair = () => {}
  const switchTo = h.pool.switchTo.bind(h.pool)
  h.pool.switchTo = (...args) => { repair = breakStorage(h.store); return switchTo(...args) }
  const { id } = await h.set('api', { release: v3 })
  await until(() => h.context('api')?.error?.code === 'STATE_WRITE_FAILED')
  expect(h.alive().map(worker => worker.release)).toEqual([v3, v3])
  expect(h.inUse()).toEqual(new Set([v1, v3])) // The route runs v3 although the state still serves v1.
  expect(h.controller.status()).toMatchObject({ healthy: false, error: { code: 'STATE_WRITE_FAILED' } })
  await expect(h.set('api', { replicas: 1 })).rejects.toMatchObject({ code: 'STATE_UNAVAILABLE' })
  // Recovery needs no storage and uses the release that serves now, not the last stored one.
  h.ready('api')[0]!.die()
  await until(() => h.ready('api').length === 2)
  expect(h.ready('api').map(worker => worker.release)).toEqual([v3, v3])
  const processes = h.started.length
  repair()
  expect(await h.done(id)).toMatchObject({ phase: 'succeeded' })
  expect(h.started).toHaveLength(processes) // Finished without another rollout.
  expect(h.controller.status()).toMatchObject({ healthy: true, contexts: [{ servingRelease: v3, lastGoodRelease: v3 }] })
  expect(h.controller.status().error).toBeUndefined()
  await h.controller.close()
})

test('several replicas crashing at once are replaced one by one, keeping those that start', async () => {
  const h = await harness({ releases, initial: { api: 4 }, settings: { recovery: { backoffMs: 5, maxBackoffMs: 40 } } })
  await h.controller.initialize()
  let allowed = 2
  h.hooks.start = () => { if (allowed-- <= 0) throw new MonoripperError('CONTEXT_START_FAILED', 'dependency has two free slots') }
  for (const worker of h.ready('api').slice(0, 3)) worker.die()
  await until(() => h.ready('api').length === 3)
  allowed = 10
  await until(() => h.ready('api').length === 4)
  expect(h.alive()).toHaveLength(4)
  await h.controller.close()
})

test('an exhausted restart budget slows recovery down but does not end it; a stable period resets it', async () => {
  const h = await harness({ releases, initial: { api: 1 }, settings: { recovery: { maxRestarts: 2, backoffMs: 5, maxBackoffMs: 150, resetAfterMs: 100 } } })
  await h.controller.initialize()
  let broken = true
  const attempts: number[] = []
  h.hooks.start = () => { attempts.push(performance.now()); if (broken) throw new Error('dependency is down') }
  h.ready('api')[0]!.die()
  await until(() => h.context('api')?.error?.code === 'RESTART_BUDGET_EXHAUSTED')
  expect(attempts).toHaveLength(2)
  expect(h.context('api')).toMatchObject({ restarts: 2, readyReplicas: 0 })
  await until(() => attempts.length === 4)
  expect(attempts[2]! - attempts[1]!).toBeGreaterThanOrEqual(145)
  expect(h.context('api')!.error!.code).toBe('RESTART_BUDGET_EXHAUSTED')
  broken = false
  await until(() => h.ready('api').length === 1)
  expect(h.context('api')!.restarts).toBeGreaterThan(2)
  expect(h.context('api')!.error).toBeUndefined()
  await until(() => h.context('api')!.restarts === 0)
  h.ready('api')[0]!.die()
  await until(() => h.ready('api').length === 1)
  expect(h.context('api')!.restarts).toBe(1)
  await h.controller.close()
})

test('a recovery that completes while the controller closes leaves no timer behind', async () => {
  const slow = gate()
  const h = await harness({ releases, initial: { api: 1 }, settings: { recovery: { backoffMs: 1, resetAfterMs: 60_000 } } })
  await h.controller.initialize()
  let starting = false
  h.hooks.start = () => { starting = true; return slow.wait }
  h.ready('api')[0]!.die()
  await until(() => starting)
  const closing = h.controller.close()
  slow.open()
  await closing
  const { recoveries } = h.controller as unknown as { recoveries: Map<string, { stable?: unknown }> }
  expect([...recoveries.values()].filter(recovery => recovery.stable)).toEqual([])
  expect(h.alive()).toEqual([])
})

test('the revision limit is reported and leaves room to roll back the running operation', async () => {
  const h = await harness({ releases, initial: { api: 1 }, state: next => { next.revision = 0xffffffff - 2 } })
  await h.controller.initialize()
  h.hooks.start = () => { throw new Error('broken') }
  expect(await h.done((await h.set('api', { replicas: 2 })).id)).toMatchObject({ phase: 'failed' })
  expect(h.store.current.revision).toBe(0xffffffff)
  await expect(h.set('api', { replicas: 2 })).rejects.toMatchObject({ code: 'CAPACITY_EXCEEDED', message: expect.stringContaining('new dataDir') })
  await expect(h.controller.setAutoscale({ project: 'unit', environment: 'development', context: 'api' })).rejects.toMatchObject({ code: 'CAPACITY_EXCEEDED' })
  expect(h.controller.status().healthy).toBe(true)
  await h.controller.close()
})

test('maxRestarts 0 disables recovery until an operator change', async () => {
  const h = await harness({ releases, initial: { api: 1 }, settings: { recovery: { maxRestarts: 0, backoffMs: 1, maxBackoffMs: 1 } } })
  await h.controller.initialize()
  h.ready('api')[0]!.die()
  await Bun.sleep(50)
  expect(h.started).toHaveLength(1)
  expect(h.context('api')).toMatchObject({ readyReplicas: 0, error: { code: 'RESTART_BUDGET_EXHAUSTED' } })
  expect(await h.done((await h.set('api', { replicas: 1 })).id)).toMatchObject({ phase: 'succeeded' })
  expect(h.context('api')).toMatchObject({ readyReplicas: 1 })
  expect(h.context('api')!.error).toBeUndefined()
  await h.controller.close()
})

test('a node connecting during cold start does not start replicas twice; replicas that fit serve while others wait', async () => {
  const cluster = { placeable: () => [], status: () => [] }
  const h = await harness({ releases, initial: { api: 2, web: 2 }, cluster, settings: { capacity: { maxReplicas: 3 } }, start: () => Bun.sleep(5) })
  const starting = h.controller.initialize()
  h.controller.capacityChanged()
  await starting
  expect(h.context('api')!.readyReplicas).toBe(2)
  expect(h.context('web')).toMatchObject({ readyReplicas: 1, error: { code: 'CAPACITY_EXCEEDED' } })
  h.controller.capacityChanged()
  await Bun.sleep(50)
  expect(h.alive()).toHaveLength(3)
  await h.controller.close()
})

test('a failing autoscaler change waits for the cooldown instead of repeating every interval', async () => {
  const h = await harness({ releases, initial: { api: 1 }, settings: { autoscale: { intervalMs: 5, upWindowMs: 10, downWindowMs: 20, cooldownMs: 60_000 } } })
  await h.controller.initialize()
  h.hooks.start = () => { throw new Error('broken') }
  await h.controller.setAutoscale({ project: 'unit', environment: 'development', context: 'api', policy: { min: 2, max: 3, targetInFlight: 1 } })
  h.controller.autoscaler.start()
  await until(() => h.store.current.operations.some(operation => operation.phase === 'failed'))
  await Bun.sleep(100)
  expect(h.store.current.operations).toHaveLength(1)
  await h.controller.close()
})

const pending = (context: string, release: string, extra: object = {}) => ({ id: crypto.randomUUID(), requestId: crypto.randomUUID(), context, replicas: 1, release,
  previousReplicas: 0, payloadHash: 'a'.repeat(64), revision: 0, phase: 'applying' as const, createdAt: 1, updatedAt: 1, ...extra })

test('a crash during the first deployment of an undeclared context does not prevent the next start', async () => {
  const operation = pending('ghost', v2)
  const h = await harness({ releases, initial: { api: 1 }, state: next => {
    next.desired.ghost = 1; next.releases.ghost = v2; next.operations.push(operation)
  } })
  await h.controller.initialize()
  expect(h.controller.operation(operation.id)).toMatchObject({ phase: 'failed', error: { code: 'RELEASE_CONTEXT_MISSING' } })
  expect(h.controller.status().contexts).toMatchObject([{ name: 'api', readyReplicas: 1 }])
  await h.controller.close()
})

test('an operation the controller never survives is rolled back after three replays, also when its switch was already stored', async () => {
  for (const serving of [v1, v2]) {
    const operation = pending('api', v2, { previousReplicas: 2, previousRelease: v1, replays: 3 })
    const h = await harness({ releases, initial: { api: 2 }, state: next => {
      next.desired.api = 1; next.releases.api = v2; next.serving.api = serving; next.operations.push(operation)
    } })
    await h.controller.initialize()
    expect(h.controller.operation(operation.id)).toMatchObject({ phase: 'failed', error: { code: 'REPLAY_LIMIT' } })
    expect(h.started.map(worker => worker.release)).toEqual([v1, v1])
    expect(h.context('api')).toMatchObject({ release: v1, servingRelease: v1, desiredReplicas: 2, readyReplicas: 2 })
    expect(h.controller.owner('GET', '/api/x')).toBe('api')
    expect(h.controller.owner('GET', '/moved/x')).toBeUndefined()
    await h.controller.close()
  }
})

test('cleanup keeps releases of routes, active operations and draining workers', async () => {
  const h = await harness({ releases, initial: { api: 1 }, settings: { lifecycle: { shutdownTimeoutMs: 5000 } } })
  await h.controller.initialize()
  expect(h.inUse()).toEqual(new Set([v1]))
  const starting = gate()
  h.hooks.start = () => starting.wait
  const old = h.ready('api')[0]!
  old.inFlight = 1 // Keeps v1 draining after the switch.
  const { id } = await h.set('api', { release: v3 })
  await until(() => h.controller.operation(id).step === 'starting')
  expect(h.inUse()).toEqual(new Set([v1, v3]))
  starting.open()
  await until(() => h.controller.operation(id).step === 'draining')
  expect(h.inUse()).toEqual(new Set([v1, v3]))
  old.inFlight = 0
  await h.done(id)
  expect(h.inUse()).toEqual(new Set([v3]))
  await h.controller.close()
})
