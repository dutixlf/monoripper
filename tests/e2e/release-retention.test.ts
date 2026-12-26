import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monoripper, publishRelease, startRegistry, type Registry, type Runtime } from '../../src/index'
import { sha256Digest } from '../../src/archive'
import { keepReleases } from '../../src/release-cache'
import { buildRelease, caFile, freePort, launchCli, relabel, tls, token, versionedApp } from '../helpers/releases'
import { until } from '../helpers/control'

const names = { read: 'RETENTION_READ', write: 'RETENTION_WRITE', cluster: 'RETENTION_CLUSTER' }
const secrets = { read: token(), write: token(), cluster: token() }
let directory: string, registry: Registry
const digests: string[] = []

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'monoripper-retention-'))
  for (const [key, name] of Object.entries(names)) process.env[name] = secrets[key as keyof typeof secrets]
  registry = await startRegistry({ dataDir: join(directory, 'registry'), projects: { shop: { readTokenEnv: names.read, writeTokenEnv: names.write } } })
  const base = new Uint8Array(await readFile((await buildRelease(versionedApp('v1'))).file))
  for (let index = 0; index < keepReleases + 4; index++) {
    const archive = relabel(base, `r${index}`)
    await publishRelease({ url: registry.url.href, token: secrets.write }, archive)
    digests.push(sha256Digest(archive))
  }
})
afterAll(async () => {
  await registry?.stop()
  for (const name of Object.values(names)) delete process.env[name]
  await rm(directory, { recursive: true, force: true })
})
const cached = async (dataDir: string) => (await readdir(join(dataDir, 'releases/shop'))).map(name => `sha256:${name}`).sort()
async function deploy(runtime: Runtime, context: string, release: string) {
  const { project, environment, revision } = runtime.getStatus()
  const accepted = await runtime.setContext({ project, environment, context, release, requestId: crypto.randomUUID(), expectedRevision: revision })
  expect(await runtime.waitOperation(accepted.id, 20_000)).toMatchObject({ phase: 'succeeded' })
}

test('the controller and a node agent keep used and recent releases only, across restarts', async () => {
  const dataDir = join(directory, 'controller'), nodeDir = join(directory, 'node')
  const serve = (local: number) => monoripper.serve({ release: `shop@${digests[0]}`, registry: { url: registry.url.href, tokenEnv: names.read }, root: directory, dataDir,
    initial: { api: { replicas: 1 }, billing: { replicas: 0 } }, http: { port: 0 }, capacity: { maxReplicas: local },
    cluster: { tls: tls('server'), caFile, tokenEnv: names.cluster, heartbeatTimeoutMs: 2000 } })
  let runtime = await serve(0) // Every replica runs on the agent; the controller caches releases too.
  const port = freePort(), config = join(directory, 'node.config.ts')
  await writeFile(config, `export default ${JSON.stringify({ id: 'node-a', project: 'shop', controller: { url: runtime.clusterUrl!.href, tokenEnv: names.cluster, caFile },
    listen: { port, tls: tls('server') }, advertise: `https://127.0.0.1:${port}/`, registry: { url: registry.url.href, tokenEnv: names.read }, dataDir: nodeDir, heartbeatMs: 100 })}`)
  const agent = await launchCli(['node', '--config', config])
  try {
    await until(() => runtime.getStatus().contexts.find(context => context.name === 'api')!.readyReplicas === 1, 15_000)
    for (const digest of digests.slice(1)) await deploy(runtime, 'api', digest)
    // billing still names the first release as desired and serving, although it is the oldest and has no replicas.
    const controller = [digests[0]!, ...digests.slice(-keepReleases - 1)].sort()
    await until(async () => (await cached(dataDir)).join() === controller.join())
    // The agent knows only its workers: the running release and the most recent others.
    const node = digests.slice(-keepReleases - 1).sort()
    await until(async () => (await cached(nodeDir)).join() === node.join())
  } finally { await runtime.stop(); await agent.stop() }

  // Leftovers of a crash go at the next start, and the releases in use still start without the registry.
  await mkdir(join(dataDir, 'releases/.extract-crashed'))
  runtime = await serve(4)
  try {
    expect((await fetch(new URL('/api/version', runtime.url))).status).toBe(200)
    await until(async () => !(await readdir(join(dataDir, 'releases'))).includes('.extract-crashed'))
    expect(await cached(dataDir)).toContain(digests[0]!)
    expect(await cached(dataDir)).toContain(digests.at(-1)!)
    await deploy(runtime, 'api', digests[0]!) // Rolling back to a release kept for another context.
  } finally { await runtime.stop() }
}, 90_000)
