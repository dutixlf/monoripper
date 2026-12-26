import { expect, test } from 'bun:test'
import { digest, harness } from '../helpers/controller'
import { StateStore } from '../../src/state-store'

const release = digest('1')
test('valid context names do not inherit policies, previous releases or replica counts', async () => {
  const h = await harness({ initial: { constructor: 0 }, releases: { [release]: { constructor: [], toString: [] } } })
  try {
    await h.controller.initialize()
    expect(h.context('constructor')?.autoscale).toBeUndefined()
    expect(await h.done((await h.set('constructor', { replicas: 1 })).id)).toMatchObject({ phase: 'succeeded' })
    expect(await h.done((await h.set('toString', { release })).id)).toMatchObject({ phase: 'succeeded', replicas: 1 })
    expect(await h.done((await h.set('valueOf', { release })).id)).toMatchObject({ phase: 'failed', error: { code: 'RELEASE_CONTEXT_MISSING' } })
  } finally { await h.controller.close() }
})

test('unselected source contexts named like Object properties start disabled', async () => {
  const store = await StateStore.open({ project: 'unit', environment: 'development', contexts: ['constructor', 'valueOf'], initial: {} })
  try { expect(store.current.desired).toEqual({ constructor: 0, valueOf: 0 }) } finally { await store.close() }
})
