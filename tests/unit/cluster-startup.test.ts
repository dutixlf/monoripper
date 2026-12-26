import { expect, test } from 'bun:test'
import { NodeUnavailableError } from '../../src/cluster'
import { MonoripperError } from '../../src/definitions'
import { digest, harness } from '../helpers/controller'
import { until } from '../helpers/control'

const releases = { [digest('1')]: { api: [{ method: '*' as const, path: '/api/*' }] } }
const cluster = { status: () => [], placeable: () => [] }

test('a controller starts although the only node cannot take replicas yet, and places them later', async () => {
  for (const code of ['NODE_UNREACHABLE', 'REGISTRY_UNAVAILABLE', 'SHUTTING_DOWN']) {
    let down = true
    const h = await harness({ releases, initial: { api: 1 }, cluster, start: () => { if (down) throw new NodeUnavailableError(code, 'node n') } })
    await h.controller.initialize()
    expect(h.context('api')).toMatchObject({ desiredReplicas: 1, readyReplicas: 0, error: { code: 'CAPACITY_EXCEEDED' } })
    down = false
    await until(() => h.ready('api').length === 1)
    await h.controller.close()
  }
})

test('a context that is broken itself still fails startup in a cluster', async () => {
  const h = await harness({ releases, initial: { api: 1 }, cluster, start: () => { throw new MonoripperError('CONTEXT_START_FAILED', 'broken') } })
  await expect(h.controller.initialize()).rejects.toThrow('broken')
  await h.controller.close()
})
