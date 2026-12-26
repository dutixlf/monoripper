import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Cluster, type Heartbeat } from '../../src/cluster'
import type { ManagedWorker } from '../../src/process-worker'
import { runtimeCompatibility } from '../../src/release'
import { assignment, ca, heartbeat, serverTls } from '../helpers/cluster'
import { caFile, tls, token } from '../helpers/releases'
import { until } from '../helpers/control'

const secret = token()
const heartbeatTimeoutMs = 400
let cluster: Cluster, ready = 0
const agents: { stop(force: boolean): Promise<void> }[] = []

beforeEach(() => {
  ready = 0
  cluster = new Cluster({ tls: tls('server'), caFile, tokenEnv: 'UNUSED', heartbeatTimeoutMs }, secret, { project: 'shop', environment: 'development' },
    async () => new Response('service'), () => { ready++ })
  cluster.start()
})
afterEach(async () => {
  await cluster.stop()
  await Promise.all(agents.splice(0).map(agent => agent.stop(true)))
})

/** An agent endpoint whose answers the test decides. By default every start succeeds. */
function fakeAgent(respond: (path: string, body: Record<string, unknown>, request: Request) => Response | Promise<Response> = () => Response.json({ pid: 1, generation: 1 }, { status: 201 })) {
  const calls: string[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, tls: serverTls, async fetch(request) {
    const path = new URL(request.url).pathname
    calls.push(path)
    if (/\/(stop|kill)$/.test(path)) return Response.json({ stopped: true })
    return respond(path, await request.json() as Record<string, unknown>, request)
  } })
  agents.push(server)
  return { url: server.url.href, calls }
}
const post = (path: string, body: unknown, headers: Record<string, string> = { 'x-monoripper-cluster-token': secret }) =>
  fetch(new URL(path, cluster.url!), { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers, tls: { ca }, keepalive: false })
const beat = async (body: Heartbeat) => {
  const response = await post('/v1/nodes/heartbeat', body)
  return { status: response.status, ...await response.json() as { stop?: string[]; error?: string } }
}
const node = (id: string) => cluster.status().find(item => item.id === id)
async function assign(id: string) {
  const lost: ManagedWorker[] = []
  const worker = await cluster.startWorker(id, 'api', `sha256:${'a'.repeat(64)}`, assignment, item => { lost.push(item) })
  return { worker, lost }
}

test('malformed heartbeats and leaves are refused and never reach placement', async () => {
  const agent = fakeAgent()
  expect((await beat(heartbeat('good', agent.url))).status).toBe(200)
  const valid = heartbeat('bad', agent.url)
  const { compatibility: _, ...withoutCompatibility } = valid
  const malformed: unknown[] = [null, [], 'text', 7, withoutCompatibility, { ...valid, compatibility: null }, { ...valid, compatibility: { bun: 1 } }, { ...valid, workers: [null] },
    { ...valid, workers: [{ id: 5 }] }, { ...valid, workers: {} }, { ...valid, url: 'http://127.0.0.1:1/' }, { ...valid, url: 'nope' }, { ...valid, id: 'local' }, { ...valid, id: '../x' },
    { ...valid, maxReplicas: 65 }, { ...valid, instance: '' }, { ...valid, generation: -1 }]
  for (const body of malformed) expect([JSON.stringify(body), (await post('/v1/nodes/heartbeat', body)).status]).toEqual([JSON.stringify(body), 400])
  expect((await post('/v1/nodes/heartbeat', '{')).status).toBe(400)
  expect((await post('/v1/nodes/heartbeat', JSON.stringify({ ...valid, padding: 'x'.repeat(2 * 1024 * 1024) }))).status).toBe(413)
  for (const body of [null, 'text', {}]) expect((await post('/v1/nodes/leave', body)).status).toBe(400)
  expect((await post('/v1/nodes/heartbeat', { ...valid, project: 'other' })).status).toBe(403)
  expect(cluster.status().map(item => item.id)).toEqual(['good'])
  expect(cluster.placeable(runtimeCompatibility()).map(item => item.id)).toEqual(['good'])
})

test('every cluster endpoint requires the credential', async () => {
  for (const path of ['/v1/nodes/heartbeat', '/v1/nodes/leave', '/v1/services/billing', '/unknown']) {
    for (const headers of [{}, { 'x-monoripper-cluster-token': '' }, { 'x-monoripper-cluster-token': `${secret}x` }, { 'x-monoripper-cluster-token': token() }] as Record<string, string>[]) {
      expect((await post(path, heartbeat('intruder', 'https://127.0.0.1:1/'), headers)).status).toBe(401)
    }
  }
  expect(cluster.status()).toEqual([])
  // The cluster credential alone does not identify a calling replica.
  expect((await post('/v1/services/billing', {}, { 'x-monoripper-cluster-token': secret, 'x-monoripper-node': 'x', 'x-monoripper-caller-worker': 'x' })).status).toBe(401)
})

test('a replica that starts on a node which was lost meanwhile is not routed', async () => {
  let answer!: () => void
  const gate = new Promise<void>(resolve => { answer = resolve })
  const agent = fakeAgent(async () => { await gate; return Response.json({ pid: 1, generation: 1 }, { status: 201 }) })
  await beat(heartbeat('n', agent.url))
  const starting = assign('n').then(() => 'routed', error => error.code)
  await until(() => node('n')?.healthy === false)
  answer()
  expect(await starting).toBe('NODE_UNREACHABLE')
  expect(node('n')).toMatchObject({ healthy: false, replicas: 0 })
})

test('a replica that starts while its agent is replaced by a new process is not routed', async () => {
  let answer!: () => void
  const gate = new Promise<void>(resolve => { answer = resolve })
  const agent = fakeAgent(async () => { await gate; return Response.json({ pid: 1, generation: 1 }, { status: 201 }) })
  await beat(heartbeat('n', agent.url))
  const starting = assign('n').then(() => 'routed', error => error.code)
  await until(() => agent.calls.length === 1)
  await beat(heartbeat('n', agent.url, { instance: 'n-2' }))
  answer()
  expect(await starting).toBe('NODE_UNREACHABLE')
  expect(node('n')).toMatchObject({ healthy: true, replicas: 0 })
})

test('a second agent with an id in use cannot displace the first one', async () => {
  const first = fakeAgent(), second = fakeAgent()
  await beat(heartbeat('n', first.url))
  const { worker, lost } = await assign('n')
  const held = [{ id: worker.id, context: 'api', release: 'r', pid: 1, ready: true }]
  const foreign = crypto.randomUUID()
  for (let round = 1; round <= 5; round++) {
    expect(await beat(heartbeat('n', second.url, { instance: 'intruder', sequence: round, workers: [{ ...held[0]!, id: foreign }] }))).toMatchObject({ status: 409, error: 'NODE_ID_IN_USE', stop: [foreign] })
    expect(await beat(heartbeat('n', first.url, { sequence: round, generation: 1, workers: held }))).toMatchObject({ status: 200, stop: [] })
  }
  expect(lost).toEqual([])
  // Once the first agent is gone, the id is free again.
  await until(() => node('n')?.healthy === false)
  expect(lost).toEqual([worker])
  expect((await beat(heartbeat('n', second.url, { instance: 'intruder', sequence: 6 }))).status).toBe(200)
})

test('a restarted agent takes over at once, and its predecessor cannot take the id back', async () => {
  const agent = fakeAgent()
  await beat(heartbeat('n', agent.url))
  const { worker, lost } = await assign('n')
  expect((await beat(heartbeat('n', agent.url, { instance: 'n-2' }))).status).toBe(200)
  expect(lost).toEqual([worker])
  const again = await assign('n')
  // Two live agents that copied one config, address included: the newer one keeps the id instead of both losing replicas in turn.
  expect(await beat(heartbeat('n', agent.url, { sequence: 9, workers: [{ id: worker.id, context: 'api', release: 'r', pid: 1, ready: true }] }))).toMatchObject({ status: 409, stop: [worker.id] })
  expect(again.lost).toEqual([])
})

test('a stalled controller does not blame its nodes for the time it was not running', async () => {
  const agent = fakeAgent()
  await beat(heartbeat('n', agent.url))
  const { worker, lost } = await assign('n')
  Bun.sleepSync(heartbeatTimeoutMs * 3)
  await Bun.sleep(1) // Let the overdue health check run before the next heartbeat can arrive.
  expect(lost).toEqual([])
  expect((await beat(heartbeat('n', agent.url, { sequence: 1, generation: 1, workers: [{ id: worker.id, context: 'api', release: 'r', pid: 1, ready: true }] }))).status).toBe(200)
  expect(lost).toEqual([])
  // Real silence still withdraws the node.
  await until(() => lost.length === 1, 3000)
})

test('an overtaken heartbeat does not undo newer state', async () => {
  const agent = fakeAgent(() => Response.json({ pid: 1, generation: 5 }, { status: 201 }))
  await beat(heartbeat('n', agent.url, { sequence: 1 }))
  const { worker, lost } = await assign('n')
  const held = [{ id: worker.id, context: 'api', release: 'r', pid: 1, ready: true }]
  expect((await beat(heartbeat('n', agent.url, { sequence: 3, generation: 5, maxReplicas: 2, workers: held }))).stop).toEqual([])
  expect((await beat(heartbeat('n', agent.url, { sequence: 2, generation: 5, maxReplicas: 4, workers: [] }))).status).toBe(200)
  expect(lost).toEqual([])
  expect(node('n')?.maxReplicas).toBe(2)
  // A current heartbeat without the replica still reports it as gone.
  await beat(heartbeat('n', agent.url, { sequence: 4, generation: 6 }))
  expect(lost).toEqual([worker])
})

test('replicas of a previous controller occupy their slots until they stop, then placement is retried', async () => {
  const agent = fakeAgent()
  const old = [1, 2].map(() => ({ id: crypto.randomUUID(), context: 'api', release: 'r', pid: 1, ready: true }))
  expect((await beat(heartbeat('n', agent.url, { sequence: 1, maxReplicas: 2, workers: old }))).stop).toEqual(old.map(worker => worker.id))
  expect(cluster.placeable(runtimeCompatibility())).toEqual([])
  await until(() => ready === 1)
  await beat(heartbeat('n', agent.url, { sequence: 2, maxReplicas: 2, generation: 1, workers: old.slice(1) }))
  await until(() => ready === 2)
  expect(cluster.placeable(runtimeCompatibility())).toEqual([{ id: 'n', free: 1, replicas: 1 }])
})

test('a heartbeat that arrives after the agent left does not bring it back', async () => {
  const agent = fakeAgent()
  await beat(heartbeat('n', agent.url))
  const { worker, lost } = await assign('n')
  expect((await post('/v1/nodes/leave', { id: 'n', instance: 'n-1' })).status).toBe(200)
  expect(lost).toEqual([worker])
  expect((await beat(heartbeat('n', agent.url, { sequence: 1 }))).status).toBe(409)
  expect(node('n')?.healthy).toBe(false)
  expect((await beat(heartbeat('n', agent.url, { instance: 'n-2' }))).status).toBe(200)
})

test('a lost start response leaves no routed replica, and the orphan is told to stop', async () => {
  let id = ''
  const agent = fakeAgent((_path, body, request) => { id = String(body.id); request.signal.throwIfAborted(); return new Response('not json', { status: 201 }) })
  await beat(heartbeat('n', agent.url))
  expect(await assign('n').then(() => 'routed', error => error.code)).toBe('CONTEXT_START_FAILED')
  expect((await beat(heartbeat('n', agent.url, { sequence: 1, generation: 1, workers: [{ id, context: 'api', release: 'r', pid: 1, ready: true }] }))).stop).toEqual([id])
})

test('a remote start can be cancelled, so shutdown does not wait for a slow agent', async () => {
  const agent = fakeAgent(() => new Promise<Response>(() => {}))
  await beat(heartbeat('n', agent.url))
  const abort = new AbortController()
  const starting = cluster.startWorker('n', 'api', `sha256:${'a'.repeat(64)}`, assignment, () => {}, abort.signal).then(() => 'started', error => error.code)
  await until(() => agent.calls.length === 1)
  abort.abort()
  expect(await Promise.race([starting, Bun.sleep(2000).then(() => 'still waiting')])).toBe('SHUTTING_DOWN')
})

test('an advertised origin without a port means 443', async () => {
  const { agentAddress } = await import('../../src/cluster')
  expect(agentAddress(new URL('https://agent.internal/'))).toEqual({ hostname: 'agent.internal', port: 443 })
  expect(agentAddress(new URL('https://[::1]:7443/'))).toEqual({ hostname: '::1', port: 7443 })
})
