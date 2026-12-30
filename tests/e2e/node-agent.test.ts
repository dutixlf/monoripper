import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startNode, type NodeAgent, type NodeConfig } from '../../src/node-agent'
import { ReleaseCache } from '../../src/release-cache'
import type { Heartbeat } from '../../src/cluster'
import { postJson } from '../../src/cluster-request'
import { clientIdleSeconds } from '../../src/proxy'
import { assignment, ca, serverTls } from '../helpers/cluster'
import { buildRelease, caFile, tls, token } from '../helpers/releases'
import { processStart, sameProcessAlive, until } from '../helpers/control'

const tokenEnv = 'NODE_AGENT_CLUSTER_TOKEN', registryEnv = 'NODE_AGENT_REGISTRY_TOKEN'
const secret = token()
let directory: string, digest: string
const cleanup: (() => unknown)[] = []

/** `api` controls its own timing, so the agent's proxy is the only thing under test. */
const app = {
  'app.ts': `export default { project: 'shop', contexts: { api: { entry: './api.ts', owns: [{ method: '*', path: '/api/*' }] } } }\n`,
  'api.ts': `import { defineContext, services } from '{{sdk}}'
const bytes = (text) => new TextEncoder().encode(text)
let aborted = 0
const stream = (request, first, ms, last) => new Response(new ReadableStream({ async start(controller) {
  controller.enqueue(bytes(first))
  await Bun.sleep(ms)
  try { controller.enqueue(bytes(last)); controller.close() } catch {}
} }))
export default defineContext({ create: ({ serve }) => serve({ async fetch(request, server) {
  server.timeout(request, 0)
  const url = new URL(request.url), ms = Number(url.searchParams.get('ms') ?? 0)
  if (url.pathname === '/api/pid') return Response.json({ pid: process.pid, aborted })
  if (url.pathname === '/api/slow') { await Bun.sleep(ms); return new Response('slow') }
  if (url.pathname === '/api/stream') return stream(request, 'first;', ms, 'last')
  if (url.pathname === '/api/watch') { request.signal.addEventListener('abort', () => { aborted++ }); return stream(request, 'first;', 60000, 'last') }
  if (url.pathname === '/api/call') { const answer = await services.fetch('/billing/' + url.searchParams.get('path')); return new Response(await answer.text(), { status: answer.status }) }
  return new Response('not found', { status: 404 })
} }) })
`,
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'monoripper-agent-'))
  process.env[tokenEnv] = secret
  process.env[registryEnv] = token()
  const built = await buildRelease(app)
  digest = built.digest
  await (await ReleaseCache.open(join(directory, 'releases'))).importArchive(new Uint8Array(await readFile(built.file)), 'shop')
})
afterEach(async () => { for (const action of cleanup.splice(0).reverse()) await action() })
afterAll(async () => { delete process.env[tokenEnv]; delete process.env[registryEnv]; await rm(directory, { recursive: true, force: true }) })

interface Call { path: string; at: number; body: Heartbeat }
/** A controller whose answers the test decides; heartbeats and leaves are recorded. */
function controller(options: { heartbeat?: (beat: Heartbeat, index: number) => object | Promise<object>; services?: (request: Request) => Response | Promise<Response> } = {}) {
  const calls: Call[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, tls: serverTls, idleTimeout: 0, async fetch(request) {
    const path = new URL(request.url).pathname
    if (path.startsWith('/v1/services/')) return options.services?.(request) ?? new Response(null, { status: 404 })
    const body = await request.json() as Heartbeat
    calls.push({ path, at: performance.now(), body })
    if (path !== '/v1/nodes/heartbeat') return Response.json({ ok: true })
    return Response.json(await options.heartbeat?.(body, calls.length - 1) ?? { stop: [], heartbeatTimeoutMs: 1000 })
  } })
  cleanup.push(() => server.stop(true))
  return { url: server.url.href, calls, beats: () => calls.filter(call => call.path === '/v1/nodes/heartbeat') }
}
async function agent(url: string, options: Partial<NodeConfig> = {}): Promise<NodeAgent> {
  const node = await startNode({ id: 'n', project: 'shop', controller: { url, tokenEnv, caFile }, listen: { port: 0, tls: tls('server') }, advertise: 'https://127.0.0.1:7443/',
    dataDir: directory, heartbeatMs: 100, ...options })
  let stopped: Promise<void> | undefined
  const stop = node.stop.bind(node)
  node.stop = () => stopped ??= stop()
  cleanup.push(() => node.stop())
  return node
}
type Init = Omit<RequestInit, 'headers'> & { headers?: Record<string, string> }
const call = (node: NodeAgent, path: string, init: Init = {}) =>
  fetch(new URL(path, node.url), { ...init, headers: { 'x-monoripper-cluster-token': secret, ...init.headers }, tls: { ca } })
async function assign(node: NodeAgent, id: string = crypto.randomUUID(), fields: object = {}) {
  const response = await call(node, '/v1/workers', { method: 'POST', body: JSON.stringify({ id, context: 'api', release: digest, project: 'shop', settings: assignment, ...fields }) })
  return { id, status: response.status, body: await response.json() as { pid: number; error?: string } }
}
const through = (node: NodeAgent, id: string, path: string, init: Init = {}) =>
  call(node, path, { ...init, headers: { 'x-monoripper-worker': id, ...init.headers } })
const gaps = (calls: Call[]) => calls.slice(1).map((item, index) => item.at - calls[index]!.at)

test('a heartbeat that hangs does not delay the next ones past the controller timeout', async () => {
  const heartbeatTimeoutMs = 800
  const master = controller({ heartbeat: (_beat, index) => index === 3 || index === 4 ? new Promise(() => {}) : { stop: [], heartbeatTimeoutMs } })
  await agent(master.url)
  await until(() => master.beats().length >= 8, 8000)
  expect(Math.max(...gaps(master.beats()))).toBeLessThan(heartbeatTimeoutMs)
}, 20_000)

test('a controller slower than one heartbeat interval still hears from the agent in time', async () => {
  const master = controller({ heartbeat: async () => { await Bun.sleep(1200); return { stop: [], heartbeatTimeoutMs: 800 } } })
  await agent(master.url)
  await until(() => master.beats().length >= 8, 10_000)
  expect(Math.max(...gaps(master.beats()).slice(2))).toBeLessThan(800)
  const order = master.beats().map(item => item.body.sequence)
  expect(order).toEqual([...order].sort((a, b) => a - b))
}, 20_000)

test('an interval longer than the controller timeout is shortened', async () => {
  const master = controller({ heartbeat: () => ({ stop: [], heartbeatTimeoutMs: 800 }) })
  await agent(master.url, { heartbeatMs: 3000 })
  await until(() => master.beats().length >= 4, 2500)
  expect(Math.max(...gaps(master.beats()))).toBeLessThan(800)
}, 20_000)

test('heartbeats continue while every pooled HTTP connection of the process is busy', async () => {
  const holding = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, fetch: () => new Response(new ReadableStream({ start(stream) { stream.enqueue(new Uint8Array(1)) } })) })
  const release = new AbortController()
  const master = controller()
  await agent(master.url)
  try {
    let open = 0
    // Bun 1.3 allows 256 concurrent fetches per process and queues the rest; Bun 1.5 opens all of them.
    const held = Array.from({ length: 300 }, () => fetch(holding.url, { signal: release.signal }).then(response => { open++; return response }, () => undefined))
    await until(() => open >= 256)
    const before = master.beats().length
    await until(() => master.beats().length >= before + 5, 3000)
    release.abort()
    await Promise.all(held)
  } finally { release.abort(); await holding.stop(true) }
}, 20_000)

test('the deadline bounds the time to response headers, not an established stream', async () => {
  const node = await agent(controller().url)
  const { id } = await assign(node)
  const late = await through(node, id, '/api/slow?ms=5000', { headers: { 'x-monoripper-deadline-ms': '300' } })
  expect([late.status, await late.json()]).toEqual([504, { error: 'DEADLINE_EXCEEDED' }])
  const stream = await through(node, id, '/api/stream?ms=1200', { headers: { 'x-monoripper-deadline-ms': '500' } })
  expect(await stream.text()).toBe('first;last')
}, 20_000)

test('silent starts, requests and streams outlive the idle limit of the agent listeners', async () => {
  const silence = (clientIdleSeconds + 6) * 1000 // Bun checks its idle timers every 4 s.
  // Sends a byte now and then, because a download without any data is given up after 30 s.
  const registry = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, fetch: () => new Response(new ReadableStream({ async start(stream) {
    for (let part = 0; part < 3; part++) { stream.enqueue(new Uint8Array(1)); await Bun.sleep(silence / 3) }
    stream.close()
  } })) })
  cleanup.push(() => registry.stop(true))
  const node = await agent(controller({ services: async () => { await Bun.sleep(silence); return new Response('late') } }).url, { registry: { url: registry.url.href, tokenEnv: registryEnv } })
  const { id } = await assign(node)
  // As the controller sends it: on a connection of its own. Bun times a reused one differently.
  const slowStart = postJson(new URL('/v1/workers', node.url), { id: crypto.randomUUID(), context: 'api', release: `sha256:${'c'.repeat(64)}`, project: 'shop', settings: assignment }, { ca, token: secret, timeoutMs: 60_000 })
  const headers = { 'x-monoripper-deadline-ms': '60000' }
  const read = async (path: string) => (await through(node, id, path, { headers })).text()
  expect(await Promise.all([read(`/api/slow?ms=${silence}`), read(`/api/stream?ms=${silence}`), read('/api/call?path=slow')])).toEqual(['slow', 'first;last', 'late'])
  expect(await slowStart).toMatchObject({ status: 500, body: { error: 'DIGEST_MISMATCH' } })
}, 60_000)

test('a client that leaves is reported to the worker', async () => {
  const node = await agent(controller().url)
  const { id } = await assign(node)
  const abort = new AbortController()
  const response = await through(node, id, '/api/watch', { signal: abort.signal })
  const reader = response.body!.getReader()
  await reader.read()
  abort.abort()
  await until(async () => (await (await through(node, id, '/api/pid')).json()).aborted === 1)
})

test('services responses keep their encoding across nodes', async () => {
  const text = 'invoice '.repeat(100)
  const node = await agent(controller({ services: () => new Response(Bun.gzipSync(Buffer.from(text)), { headers: { 'content-encoding': 'gzip' } }) }).url)
  const { id } = await assign(node)
  const response = await through(node, id, '/api/call?path=invoice')
  expect([response.status, await response.text()]).toEqual([200, text])
})

test('control requests are validated, and a bad stop cannot kill a replica', async () => {
  const node = await agent(controller().url)
  const { id, body } = await assign(node)
  const start = processStart(body.pid)
  const good = { id: crypto.randomUUID(), context: 'api', release: digest, project: 'shop', settings: assignment }
  const starts: unknown[] = [null, [], 'x', { ...good, id: 'x' }, { ...good, context: '../x' }, { ...good, release: 'latest' }, { ...good, project: 'other' }, { ...good, settings: null }, { ...good, settings: {} },
    { ...good, settings: { ...assignment, startupTimeoutMs: 2 ** 40 } }, { ...good, settings: { ...assignment, websocket: { ...assignment.websocket, maxMessageBytes: 'x' } } }]
  for (const item of starts) expect([JSON.stringify(item), (await call(node, '/v1/workers', { method: 'POST', body: JSON.stringify(item) })).status]).toEqual([JSON.stringify(item), 400])
  for (const item of [null, [], { timeoutMs: 2 ** 40 }, { timeoutMs: -1 }, { timeoutMs: '5' }]) {
    expect([JSON.stringify(item), (await call(node, `/v1/workers/${id}/stop`, { method: 'POST', body: JSON.stringify(item) })).status]).toEqual([JSON.stringify(item), 400])
  }
  expect((await call(node, '/v1/workers', { method: 'POST', body: 'x'.repeat(2 * 1024 * 1024) })).status).toBe(413)
  expect(sameProcessAlive(body.pid, start)).toBe(true)
  for (const headers of [{ 'x-monoripper-cluster-token': '' }, { 'x-monoripper-cluster-token': token() }, { 'x-monoripper-cluster-token': `${secret}x` }]) {
    for (const [method, path] of [['GET', '/v1/workers'], ['POST', '/v1/workers'], ['POST', `/v1/workers/${id}/stop`], ['POST', `/v1/workers/${id}/kill`]] as const) {
      expect((await call(node, path, { method, headers, ...(method === 'POST' ? { body: '{}' } : {}) })).status).toBe(401)
    }
    expect((await through(node, id, '/api/pid', { headers })).status).toBe(401)
  }
})

test('an assignment or a stop that arrives twice acts once', async () => {
  const node = await agent(controller().url)
  const id = crypto.randomUUID()
  // Both arrive before the first replica is ready.
  const both = await Promise.all([assign(node, id), assign(node, id)])
  expect(both.map(item => item.status).sort()).toEqual([201, 409])
  const { pid } = both.find(item => item.status === 201)!.body
  const start = processStart(pid)
  expect(await assign(node, id)).toMatchObject({ status: 409, body: { error: 'ALREADY_EXISTS' } })
  expect((await (await call(node, '/v1/workers')).json() as { id: string; pid: number }[]).map(item => [item.id, item.pid])).toEqual([[id, pid]])
  const children = (await Bun.file(`/proc/${process.pid}/task/${process.pid}/children`).text()).trim().split(' ').map(Number)
  const workers = await Promise.all(children.map(async child => (await Bun.file(`/proc/${child}/cmdline`).text().catch(() => '')).includes('/src/worker.ts')))
  expect(children.filter((_, index) => workers[index])).toEqual([pid])
  const stops = await Promise.all([0, 1].map(async () => (await call(node, `/v1/workers/${id}/stop`, { method: 'POST', body: '{}' })).status))
  expect(stops.every(status => status === 200 || status === 404)).toBe(true)
  expect(sameProcessAlive(pid, start)).toBe(false)
})

test('a replica the controller does not count is stopped, once', async () => {
  let unwanted: string[] = []
  const master = controller({ heartbeat: () => ({ stop: unwanted, heartbeatTimeoutMs: 1000 }) })
  const node = await agent(master.url)
  // As after a lost start response or a lost stop request: the agent holds a replica nobody routes to.
  const orphan = await assign(node), kept = await assign(node)
  const start = processStart(orphan.body.pid), keptStart = processStart(kept.body.pid)
  unwanted = [orphan.id, crypto.randomUUID()]
  await until(() => !sameProcessAlive(orphan.body.pid, start))
  await until(() => master.beats().at(-1)!.body.workers.length === 1)
  expect(master.beats().at(-1)!.body.workers[0]!.id).toBe(kept.id)
  expect(sameProcessAlive(kept.body.pid, keptStart)).toBe(true)
})

test('a replica whose start request was abandoned does not stay on the agent', async () => {
  const node = await agent(controller().url)
  const abort = new AbortController()
  const pending = call(node, '/v1/workers', { method: 'POST', signal: abort.signal, body: JSON.stringify({ id: crypto.randomUUID(), context: 'api', release: digest, project: 'shop', settings: assignment }) }).catch(() => undefined)
  await Bun.sleep(20)
  abort.abort()
  await pending
  // The slot is free again without waiting for the controller to reconcile.
  const single = async () => (await (await call(node, '/v1/workers')).json() as unknown[]).length
  const deadline = performance.now() + 1500
  let seen = 0
  while (performance.now() < deadline) { seen = await single(); await Bun.sleep(20) }
  expect(seen).toBe(0)
})

test('a stopping agent leaves the cluster first, then finishes running requests', async () => {
  const master = controller()
  const node = await agent(master.url)
  const { id, body } = await assign(node)
  const start = processStart(body.pid)
  const running = through(node, id, '/api/slow?ms=800').then(async response => [response.status, await response.text(), performance.now()] as const)
  await Bun.sleep(100)
  const stopping = node.stop()
  const [status, text, finished] = await running
  expect([status, text]).toEqual([200, 'slow'])
  await stopping
  const left = master.calls.find(item => item.path === '/v1/nodes/leave')!
  expect(left.at).toBeLessThan(finished - 300)
  expect(sameProcessAlive(body.pid, start)).toBe(false)
  // No heartbeat follows the leave.
  expect(master.calls.at(-1)!.path).toBe('/v1/nodes/leave')
})

test('a registry that never answers does not block shutdown', async () => {
  const hung = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, fetch: () => new Promise<Response>(() => {}) })
  cleanup.push(() => hung.stop(true))
  const node = await agent(controller().url, { registry: { url: hung.url.href, tokenEnv: registryEnv } })
  const pending = assign(node, crypto.randomUUID(), { release: `sha256:${'b'.repeat(64)}` }).catch(() => undefined)
  await Bun.sleep(100)
  expect(await Promise.race([node.stop().then(() => 'stopped'), Bun.sleep(5000).then(() => 'blocked')])).toBe('stopped')
  await pending
}, 20_000)
