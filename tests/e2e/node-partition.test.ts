import { expect, test } from 'bun:test'
import { until } from '../helpers/control'
import { nodeCluster, ready, whoami } from '../helpers/nodes'

const { gateway, agent, digests } = nodeCluster('partition')

test('an agent restarted with the same id takes over without waiting for the heartbeat timeout', async () => {
  const runtime = await gateway(1, { heartbeatTimeoutMs: 60_000 })
  const first = await agent('restarted', runtime)
  await until(() => ready(runtime).length === 1, 10_000)
  await first.stop('SIGKILL')
  const second = await agent('restarted', runtime, first.port)
  await until(async () => ready(runtime).length === 1 && (await whoami(runtime).catch(() => undefined))?.ppid === second.child.pid, 10_000)
  expect(runtime.getStatus().nodes!.map(node => node.id)).toEqual(['local', 'restarted'])
}, 60_000)

test('an agent that dies while it starts a deployment does not fail the deployment if another node has room', async () => {
  const runtime = await gateway(1)
  await agent('steady', runtime)
  await until(() => ready(runtime).length === 1, 10_000)
  // The empty node is chosen first.
  const dying = await agent('dying', runtime)
  await until(() => runtime.getStatus().nodes!.filter(node => node.healthy).length === 3)
  const operation = await runtime.setContext({ project: 'shop', environment: 'development', context: 'api', release: digests.slow!, requestId: crypto.randomUUID(), expectedRevision: runtime.getStatus().revision })
  await until(() => runtime.getOperation(operation.id).step === 'starting')
  await Bun.sleep(500)
  expect((await whoami(runtime)).version).toBe('v1')
  dying.child.kill('SIGKILL')
  expect(await runtime.waitOperation(operation.id, 20_000)).toMatchObject({ phase: 'succeeded' })
  expect((await whoami(runtime)).version).toBe('slow')
  expect(ready(runtime).map(worker => worker.node)).toEqual(['steady'])
}, 60_000)
