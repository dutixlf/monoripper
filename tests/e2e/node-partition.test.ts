import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monoripper, publishRelease, startRegistry, type Registry, type Runtime } from '../../src/index'
import { buildRelease, caFile, freePort, launchCli, tls, token } from '../helpers/releases'
import { until } from '../helpers/control'

const names = { read: 'PARTITION_REGISTRY_READ', write: 'PARTITION_REGISTRY_WRITE', cluster: 'PARTITION_CLUSTER_TOKEN' }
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
  directory = await mkdtemp(join(tmpdir(), 'monoripper-partition-'))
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

test('an agent restarted with the same id takes over without waiting for the heartbeat timeout', async () => {
  const runtime = await gateway(1, 60_000)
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
