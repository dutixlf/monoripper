import { expect, test } from 'bun:test'
import { digest, harness } from '../helpers/controller'
import { until } from '../helpers/control'

const v1 = digest('1'), v2 = digest('2')
const route = (path: string) => [{ method: '*', path }]
const releases = {
  [v1]: { api: route('/api/*'), web: route('/web/*') },
  [v2]: { api: route('/new/*'), web: route('/api/*') },
}

test('a replay cannot roll a switched release back onto routes another deployment has taken', async () => {
  const h = await harness({ releases, initial: { api: 1, web: 1 }, settings: { lifecycle: { shutdownTimeoutMs: 5000 } } })
  await h.controller.initialize()
  const previous = h.ready('api')[0]!
  previous.inFlight = 1
  const { id } = await h.set('api', { release: v2 })
  await until(() => h.controller.operation(id).step === 'draining')
  expect(await h.done((await h.set('web', { release: v2 })).id)).toMatchObject({ phase: 'succeeded' })
  const snapshot = h.store.read()
  previous.inFlight = 0
  await h.controller.close()

  snapshot.operations.find(op => op.id === id)!.replays = 3
  const restart = await harness({ releases, initial: {}, state: next => Object.assign(next, snapshot) })
  try {
    await restart.controller.initialize()
    expect(restart.controller.operation(id)).toMatchObject({ phase: 'failed', error: { code: 'REPLAY_LIMIT', message: expect.stringContaining('routes') } })
    expect(restart.controller.owner('GET', '/api/x')).toBe('web')
    expect(restart.controller.owner('GET', '/new/x')).toBe('api')
    expect(restart.context('api')).toMatchObject({ servingRelease: v2, release: v2, lastGoodRelease: v1, readyReplicas: 1 })
    expect(restart.ready('api')[0]!.release).toBe(v2)
  } finally { await restart.controller.close() }
})
