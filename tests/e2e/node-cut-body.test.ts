import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monoripper, publishRelease, startRegistry, type Registry, type Runtime } from '../../src/index'
import { buildRelease, caFile, freePort, launchCli, tls, token } from '../helpers/releases'
import { processStart, sameProcessAlive, until } from '../helpers/control'

const names = { read: 'CUT_BODY_REGISTRY_READ', write: 'CUT_BODY_REGISTRY_WRITE', cluster: 'CUT_BODY_CLUSTER_TOKEN' }
const secrets = { read: token(), write: token(), cluster: token() }
const digests: Record<string, string> = {}
const cleanup: (() => unknown)[] = []
let directory: string, registry: Registry

/** The `slow` version needs a while to start, so a test can interrupt its deployment. */
const app = (version: string) => ({
  'app.ts': `export default { project: 'shop', contexts: { api: { entry: './api.ts', owns: [{ method: '*', path: '/api/*' }] } } }\n`,
  'api.ts': `import { defineContext } from '{{sdk}}'
export default defineContext({ async create({ serve }) {
  ${version === 'slow' ? 'await Bun.sleep(1500)' : ''}
  return serve({ async fetch(request, server) {
    const path = new URL(request.url).pathname
    if (path === '/api/whoami') return Response.json({ version: '${version}', pid: process.pid, ppid: process.ppid })
    if (path === '/api/wait') { await Bun.sleep(20000); return new Response('late') }
    if (path === '/api/stream') return new Response(new ReadableStream({ async pull(controller) { controller.enqueue(new TextEncoder().encode('part;')); await Bun.sleep(50) } }))
    return new Response('not found', { status: 404 })
  } })
} })
`,
})

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'monoripper-cut-body-'))
  for (const [key, name] of Object.entries(names)) process.env[name] = secrets[key as keyof typeof secrets]
  registry = await startRegistry({ dataDir: join(directory, 'registry'), projects: { shop: { readTokenEnv: names.read, writeTokenEnv: names.write } } })
  for (const version of ['v1', 'slow']) {
    const built = await buildRelease(app(version))
    await publishRelease({ url: registry.url.href, token: secrets.write }, new Uint8Array(await readFile(built.file)))
    digests[version] = built.digest
  }
})
afterEach(async () => { for (const action of cleanup.splice(0).reverse()) await action() })
afterAll(async () => {
  await registry?.stop()
  for (const name of Object.values(names)) delete process.env[name]
  await rm(directory, { recursive: true, force: true })
})

/** A gateway without local replicas: everything runs on agents. */
async function gateway(replicas: number, heartbeatTimeoutMs = 1500): Promise<Runtime> {
  const runtime = await monoripper.serve({ release: `shop@${digests.v1}`, registry: { url: registry.url.href, tokenEnv: names.read }, root: directory,
    dataDir: await mkdtemp(join(directory, 'controller-')), initial: { api: { replicas } }, http: { port: 0 }, capacity: { maxReplicas: 0 },
    lifecycle: { shutdownTimeoutMs: 2000 }, cluster: { tls: tls('server'), caFile, tokenEnv: names.cluster, heartbeatTimeoutMs } })
  cleanup.push(() => runtime.stop())
  return runtime
}
async function agent(id: string, runtime: Runtime, port = freePort()) {
  const config = join(directory, `${id}.config.ts`)
  await writeFile(config, `export default ${JSON.stringify({ id, project: 'shop', controller: { url: runtime.clusterUrl!.href, tokenEnv: names.cluster, caFile },
    listen: { port, tls: tls('server') }, advertise: `https://127.0.0.1:${port}/`, registry: { url: registry.url.href, tokenEnv: names.read },
    dataDir: join(directory, id), heartbeatMs: 100, capacity: { maxReplicas: 4 } })}`)
  const launched = await launchCli(['node', '--config', config])
  cleanup.push(() => launched.stop())
  return { ...launched, port }
}
const ready = (runtime: Runtime) => runtime.status().filter(worker => worker.ready)
const whoami = async (runtime: Runtime) => await (await fetch(new URL('/api/whoami', runtime.url))).json() as { version: string; pid: number; ppid: number }

/** Reads one response from the socket, so a cut body cannot be mistaken for a complete one by an HTTP client. */
function rawGet(url: URL, onBody: () => void, timeoutMs = 10_000): Promise<{ text: string; ended: 'complete' | 'cut' }> {
  return new Promise((resolve, reject) => {
    let text = ''
    const socket = connect(Number(url.port), url.hostname, () => socket.write(`GET ${url.pathname} HTTP/1.1\r\nHost: ${url.host}\r\n\r\n`))
    const timer = setTimeout(() => { socket.destroy(); reject(new Error(`The response neither ended nor failed: ${JSON.stringify(text.slice(-40))}`)) }, timeoutMs)
    const finish = (ended: 'complete' | 'cut') => { clearTimeout(timer); socket.destroy(); resolve({ text, ended }) }
    socket.on('data', data => {
      const before = text.includes('part;')
      text += data.toString('latin1')
      if (!before && text.includes('part;')) onBody()
      if (text.endsWith('\r\n0\r\n\r\n')) finish('complete')
    })
    socket.on('close', () => finish('cut'))
    socket.on('error', () => {})
  })
}

test('a remote worker killed in the middle of a body cuts the client connection instead of ending the body', async () => {
  const runtime = await gateway(1)
  await agent('cut', runtime)
  await until(() => ready(runtime).length === 1, 10_000)
  const { pid } = ready(runtime)[0]!
  const { text, ended } = await rawGet(new URL('/api/stream', runtime.url), () => process.kill(pid, 'SIGKILL'))
  expect(text).toStartWith('HTTP/1.1 200')
  expect(ended).toBe('cut')
}, 40_000)

test('a killed agent fails its running requests, leaves no worker processes, and its replicas move', async () => {
  const runtime = await gateway(2)
  const a = await agent('killed', runtime)
  await until(() => ready(runtime).length === 2, 10_000)
  const pids = ready(runtime).map(worker => [worker.pid, processStart(worker.pid)] as const)
  const b = await agent('survivor', runtime)
  await until(() => runtime.getStatus().nodes!.filter(node => node.healthy).length === 3)
  const started = performance.now()
  const waiting = fetch(new URL('/api/wait', runtime.url)).then(response => response.status, () => 0)
  const stream = rawGet(new URL('/api/stream', runtime.url), () => a.child.kill('SIGKILL'))
  expect((await stream).ended).toBe('cut')
  expect(await waiting).toBe(502)
  expect(performance.now() - started).toBeLessThan(8000)
  await until(() => pids.every(([pid, start]) => !sameProcessAlive(pid, start)), 10_000)
  await until(() => ready(runtime).length === 2 && ready(runtime).every(worker => worker.node === 'survivor'), 10_000)
  expect((await whoami(runtime)).ppid).toBe(b.child.pid)
}, 60_000)
