import { afterAll, afterEach, beforeAll } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monoripper, publishRelease, startRegistry, type Registry, type Runtime, type RuntimeSettings } from '../../src/index'
import { buildRelease, caFile, freePort, launchCli, tls, token } from './releases'

/** Room for a flood that a stalled client does not read, so backpressure pauses the relays instead of closing the socket. */
const websocket = { maxMessageBytes: 64 * 1024, maxBufferedBytes: 32 * 1024 * 1024, maxConnections: 2 }

/** The `slow` version needs a while to start, so a test can interrupt its deployment. */
const app = (version: string) => ({
  'app.ts': `export default { project: 'shop', contexts: { api: { entry: './api.ts', owns: [{ method: '*', path: '/api/*' }] } } }\n`,
  'api.ts': `import { defineContext } from '{{sdk}}'
export default defineContext({ async create({ serve }) {
  ${version === 'slow' ? 'await Bun.sleep(1500)' : ''}
  return serve({ async fetch(request, server) {
    const path = new URL(request.url).pathname
    if (path === '/api/whoami') return Response.json({ version: '${version}', pid: process.pid, ppid: process.ppid })
    if (path === '/api/block') { Bun.sleepSync(6000); return new Response('late') }
    if (path === '/api/wait') { await Bun.sleep(20000); return new Response('late') }
    if (path === '/api/stream') return new Response(new ReadableStream({ async pull(controller) { controller.enqueue(new TextEncoder().encode('part;')); await Bun.sleep(50) } }))
    if (path === '/api/live') return server.upgrade(request) ? undefined : new Response('upgrade', { status: 426 })
    return new Response('not found', { status: 404 })
  }, websocket: { message(ws, message) {
    if (message !== 'flood') { ws.send(message); return }
    for (let index = 0; index < 200; index++) ws.send(Buffer.alloc(60000))
  } } })
} })
`,
})

/** A registry with the releases above, and factories for a gateway and for agents in processes of their own. Call it at the top of a test file. */
export function nodeCluster(prefix: string) {
  const variable = `${prefix.toUpperCase().replaceAll('-', '_')}_`
  const names = { read: `${variable}REGISTRY_READ`, write: `${variable}REGISTRY_WRITE`, cluster: `${variable}CLUSTER_TOKEN` }
  const secrets = { read: token(), write: token(), cluster: token() }
  const digests: Record<string, string> = {}
  const cleanup: (() => unknown)[] = []
  let directory: string, registry: Registry

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), `monoripper-${prefix}-`))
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
  async function gateway(replicas: number, options: { heartbeatTimeoutMs?: number; recovery?: RuntimeSettings['recovery'] } = {}): Promise<Runtime> {
    const runtime = await monoripper.serve({ release: `shop@${digests.v1}`, registry: { url: registry.url.href, tokenEnv: names.read }, root: directory,
      dataDir: await mkdtemp(join(directory, 'controller-')), initial: { api: { replicas } }, http: { port: 0, websocket }, admin: { port: 0 }, capacity: { maxReplicas: 0 },
      lifecycle: { shutdownTimeoutMs: 2000 }, ...(options.recovery ? { recovery: options.recovery } : {}), cluster: { tls: tls('server'), caFile, tokenEnv: names.cluster, heartbeatTimeoutMs: options.heartbeatTimeoutMs ?? 1500 } })
    cleanup.push(() => runtime.stop())
    return runtime
  }
  async function agent(id: string, runtime: Runtime, port = freePort()) {
    const config = join(directory, `${id}.config.ts`)
    await writeFile(config, `export default ${JSON.stringify({ id, project: 'shop', controller: { url: runtime.clusterUrl!.href, tokenEnv: names.cluster, caFile },
      listen: { port, tls: tls('server') }, advertise: `https://127.0.0.1:${port}/`, registry: { url: registry.url.href, tokenEnv: names.read },
      dataDir: join(directory, id), heartbeatMs: 100, capacity: { maxReplicas: 4 }, http: { websocket } })}`)
    const launched = await launchCli(['node', '--config', config])
    cleanup.push(() => launched.stop())
    return { ...launched, port }
  }
  return { gateway, agent, digests, cleanup }
}
export const ready = (runtime: Runtime) => runtime.status().filter(worker => worker.ready)
export const whoami = async (runtime: Runtime) => await (await fetch(new URL('/api/whoami', runtime.url))).json() as { version: string; pid: number; ppid: number }
