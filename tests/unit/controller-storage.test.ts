import { expect, test } from 'bun:test'
import { breakStorage, digest, harness } from '../helpers/controller'
import { until } from '../helpers/control'

const v1 = digest('1'), v2 = digest('2')
const releases = { [v1]: { api: [{ method: '*', path: '/old' }] }, [v2]: { api: [{ method: '*', path: '/new' }] } }

test('a second deployment cannot durably claim old routes before the first switch is saved', async () => {
  const h = await harness({ releases: {
    [v1]: { ...releases[v1], web: [] }, [v2]: { ...releases[v2], web: releases[v1]!.api },
  }, initial: { api: 1, web: 1 }, settings: { lifecycle: { shutdownTimeoutMs: 5000 } } })
  await h.controller.initialize()
  const old = h.ready('api')[0]!
  old.inFlight = 1
  let repair = () => {}
  const switchTo = h.pool.switchTo.bind(h.pool)
  h.pool.switchTo = (...args) => { if (args[0] === 'api') repair = breakStorage(h.store); return switchTo(...args) }
  try {
    const { id } = await h.set('api', { release: v2 })
    await until(() => !h.store.healthy)
    repair()
    await until(() => h.store.healthy)
    const web = await h.done((await h.set('web', { release: v2 })).id)
    expect(h.controller.operation(id).phase).toBe('applying') // The first drain still blocks completion.
    expect(web.phase).toBe('succeeded')
    expect(h.store.current.serving).toEqual({ api: v2, web: v2 })
  } finally { old.inFlight = 0; await h.controller.close() }
})

test('a storage interruption before the switch recovers only the old deployment, not its proposed growth', async () => {
  const h = await harness({ releases, initial: { api: 1 }, settings: { capacity: { maxReplicas: 4 } } })
  await h.controller.initialize()
  let repair = () => {}
  h.hooks.start = () => {
    repair = breakStorage(h.store)
    h.hooks.start = () => {}
  }
  try {
    const { id } = await h.set('api', { release: v2, replicas: 3 })
    await until(() => !h.store.healthy)
    h.ready('api')[0]!.die()
    await until(() => h.ready('api').length > 0)
    repair()
    expect(await h.done(id)).toMatchObject({ phase: 'succeeded' })
    expect(h.ready('api').map(worker => worker.release)).toEqual([v2, v2, v2])
  } finally { await h.controller.close() }
})

test('a storage interruption after the switch never rolls routes back under live workers', async () => {
  const h = await harness({ releases, initial: { api: 2 }, settings: { recovery: { maxRestarts: 0 } } })
  await h.controller.initialize()
  let repair = () => {}
  const switchTo = h.pool.switchTo.bind(h.pool)
  h.pool.switchTo = (...args) => { repair = breakStorage(h.store); return switchTo(...args) }
  try {
    const { id } = await h.set('api', { release: v2 })
    await until(() => h.context('api')?.error?.code === 'STATE_WRITE_FAILED')
    h.ready('api')[0]!.die()
    h.hooks.start = () => { throw new Error('dependency down') }
    repair()
    const operation = await h.done(id)
    expect(h.ready('api').map(worker => worker.release)).toEqual([v2])
    expect(h.controller.owner('GET', '/old')).toBeUndefined()
    expect(h.controller.owner('GET', '/new')).toBe('api')
    expect(h.context('api')).toMatchObject({ servingRelease: v2, release: v2 })
    expect(operation.phase).toBe('succeeded')
  } finally { await h.controller.close() }
})

test('a storage interruption during a replay starts the old replica count, leaving the deployment its capacity', async () => {
  const id = crypto.randomUUID()
  const h = await harness({ releases, initial: { api: 1 }, settings: { capacity: { maxReplicas: 4 } }, state: next => {
    next.desired.api = 3; next.releases.api = v2
    next.operations.push({ id, requestId: id, context: 'api', replicas: 3, release: v2, previousReplicas: 1, previousRelease: v1,
      payloadHash: 'a'.repeat(64), revision: 0, phase: 'accepted', createdAt: 1, updatedAt: 1 })
  } })
  const repair = breakStorage(h.store)
  try {
    await h.controller.initialize()
    expect(h.ready('api').map(worker => worker.release)).toEqual([v1])
    repair()
    expect(await h.done(id)).toMatchObject({ phase: 'succeeded' })
    expect(h.ready('api').map(worker => worker.release)).toEqual([v2, v2, v2])
  } finally { await h.controller.close() }
})
