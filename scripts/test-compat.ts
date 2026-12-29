/**
 * Runs the published 1.0.0 next to this checkout and mixes them: state files in both directions, each CLI with the other
 * controller, releases, registries and node agents. Needs access to npm; MONORIPPER_BASELINE can name a local archive instead.
 */
import { strict as assert } from 'node:assert'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const project = resolve(import.meta.dir, '..')
const baseline = process.env.MONORIPPER_BASELINE ? resolve(process.env.MONORIPPER_BASELINE) : '1.0.0'
const secret = () => crypto.randomUUID() + crypto.randomUUID()
const env = { ...process.env, MONORIPPER_CONTROL_TOKEN: secret(), MONORIPPER_REGISTRY_TOKEN: secret(), COMPAT_READ: secret(), COMPAT_CLUSTER: secret() }
type Side = 'old' | 'new'
const sides: Side[] = ['old', 'new']
const other = (side: Side): Side => side === 'old' ? 'new' : 'old'

async function run(args: string[], cwd: string, expected = 0) {
  const child = Bun.spawn(args, { cwd, env, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  assert.equal(code, expected, `${args.slice(0, 4).join(' ')} exited with ${code}, expected ${expected}\n${stdout}${stderr}`)
  return { stdout, stderr }
}
const temp = await mkdtemp(join(tmpdir(), 'monoripper-compat-'))
const directory = (side: Side) => join(temp, side)
const bin = (side: Side) => join(directory(side), 'node_modules/.bin/monoripper')
const cli = async (side: Side, ...args: string[]) => JSON.parse((await run([bin(side), ...args], directory(side))).stdout)

const running = new Set<{ stop(): Promise<void> }>()
async function launch(side: Side, command: 'serve' | 'node' | 'registry', config: object) {
  const file = join(directory(side), `${command}-${crypto.randomUUID()}.config.ts`)
  await writeFile(file, `export default ${JSON.stringify(config)}\n`)
  const child = Bun.spawn([bin(side), command, '--config', file], { cwd: directory(side), env, stdout: 'pipe', stderr: 'inherit' })
  const reader = child.stdout.getReader()
  let text = ''
  while (!text.includes('\n')) {
    const { value, done } = await reader.read()
    if (done) throw new Error(`${side} ${command} exited with ${await child.exited} before listening`)
    text += new TextDecoder().decode(value)
  }
  reader.releaseLock()
  void child.stdout.pipeTo(new WritableStream()).catch(() => {})
  const service = { info: JSON.parse(text.split('\n')[0]!) as { url: string; controlAddress: string; clusterUrl: string }, async stop() {
    running.delete(service)
    child.kill('SIGTERM')
    assert.equal(await child.exited, 0, `${side} ${command} did not stop cleanly`)
  } }
  running.add(service)
  return service
}
async function until(what: string, check: () => Promise<boolean>) {
  const deadline = performance.now() + 20_000
  while (!await check()) { if (performance.now() > deadline) throw new Error(`Timed out: ${what}`); await Bun.sleep(100) }
}
const passed = (text: string) => console.log(`PASS: ${text}`)
const control = { port: 0, tokenEnv: 'MONORIPPER_CONTROL_TOKEN' }
const target = (address: string) => ['--controller', address, '--project', 'compat']

const owns = (path: string, extra: object = {}) => [{ method: '*', path, ...extra }]
const app = (extra: object = {}) => `import { defineApp } from 'monoripper'
export default defineApp(${JSON.stringify({ project: 'compat', contexts: { api: { entry: './api.ts', owns: owns('/api/*', extra) }, billing: { entry: './billing.ts', owns: owns('/billing/*') } } })})
`
const sources = {
  'app.ts': app(),
  'timed.app.ts': app({ requestTimeoutMs: 60_000 }),
  'api.ts': `import { defineContext, requestContext, services } from 'monoripper'
export default defineContext({ create: ({ app }) => app
  .get('/api/pid', () => process.pid)
  .get('/api/call', async ({ request }) => {
    const response = await services.fetch('/billing/echo', { request, claims: { sub: 'user' } })
    return { trace: requestContext(request).traceId, back: await response.json() }
  }) })
`,
  'billing.ts': `import { defineContext, requestContext } from 'monoripper'
export default defineContext({ create: ({ serve }) => serve({ routes: { '/billing/echo': { GET: request => Response.json(requestContext(request)) } } }) })
`,
}
/** A request through the gateway, and one that comes back through services.fetch. */
async function serves(url: string) {
  assert.equal((await fetch(new URL('/api/pid', url))).status, 200)
  const { trace, back } = await (await fetch(new URL('/api/call', url))).json()
  assert.deepEqual([back.traceId, back.caller, back.claims], [trace, 'api', { sub: 'user' }])
}

async function install() {
  await run([process.execPath, 'run', 'build'], project)
  await run([process.execPath, 'pm', 'pack', '--ignore-scripts', '--filename', join(temp, 'current.tgz')], project)
  for (const side of sides) {
    await mkdir(directory(side))
    await writeFile(join(directory(side), 'package.json'), JSON.stringify({ type: 'module', dependencies: { monoripper: side === 'old' ? baseline : join(temp, 'current.tgz'), elysia: '1.4.30', typescript: '5.9.3' } }))
    await run([process.execPath, 'install', '--ignore-scripts'], directory(side))
    for (const [name, content] of Object.entries(sources)) await writeFile(join(directory(side), name), content)
  }
  assert.equal((await run([bin('old'), '--version'], temp)).stdout.trim(), '1.0.0')
}

async function stateAndCli() {
  const config = { app: './app.ts', initial: { api: { replicas: 1 }, billing: { replicas: 1 } }, http: { port: 0 }, control, dataDir: join(temp, 'state'), services: { claims: ['sub'] } }
  type Context = { name: string; desiredReplicas: number; readyReplicas: number; autoscale?: object }
  const check = async (side: Side, address: string, api: number) => {
    const status = await cli(side, 'status', ...target(address))
    assert.equal(status.healthy, true)
    assert.deepEqual(status.contexts.map((context: Context) => [context.name, context.desiredReplicas, context.readyReplicas, context.autoscale]),
      [['api', api, api, undefined], ['billing', 1, 1, { min: 1, max: 2, targetInFlight: 8 }]])
    return status.revision as number
  }
  const scale = (side: Side, address: string, replicas: number, ...more: string[]) => cli(side, 'scale', ...target(address), '--context', 'api', '--replicas', String(replicas), '--wait', ...more)

  let runtime = await launch('old', 'serve', config)
  let address = runtime.info.controlAddress
  const first = await scale('old', address, 2, '--request-id', 'first', '--expected-revision', '0')
  await cli('old', 'autoscale', ...target(address), '--context', 'billing', '--min', '1', '--max', '2', '--target-in-flight', '8')
  assert.equal((await scale('new', address, 3)).phase, 'succeeded')
  const revision = await check('new', address, 3)
  const refused = await run([bin('new'), 'restart', ...target(address), '--contexts', 'api'], directory('new'), 1)
  assert.match(refused.stderr, /INVALID_ARGUMENT/)
  await serves(runtime.info.url)
  await runtime.stop()
  passed('the current CLI controls a 1.0.0 controller, which refuses only restart')

  runtime = await launch('new', 'serve', config)
  address = runtime.info.controlAddress
  assert.equal(await check('old', address, 3), revision)
  assert.deepEqual(await scale('new', address, 2, '--request-id', 'first', '--expected-revision', '0'), first)
  const pid = await (await fetch(new URL('/api/pid', runtime.info.url))).text()
  assert.equal((await cli('new', 'restart', ...target(address), '--contexts', 'api', '--wait')).operations[0].phase, 'succeeded')
  for (let index = 0; index < 6; index++) assert.notEqual(await (await fetch(new URL('/api/pid', runtime.info.url))).text(), pid)
  const last = await scale('old', address, 1)
  assert.deepEqual(await cli('old', 'operation', ...target(address), '--id', last.id), last)
  await serves(runtime.info.url)
  await runtime.stop()
  passed('state of 1.0.0 opens here with counts, policies and request ids, and the 1.0.0 CLI controls this controller')

  runtime = await launch('old', 'serve', config)
  await check('old', runtime.info.controlAddress, 1)
  await serves(runtime.info.url)
  await runtime.stop()
  passed('1.0.0 opens state written here, a restart operation included')
}

async function releases() {
  const digests: Record<Side, string> = { old: '', new: '' }
  for (const side of sides) digests[side] = (await cli(side, 'pack', '--app', 'app.ts', '--out', join(temp, `${side}.tar.gz`))).digest
  assert.equal(digests.new, digests.old)
  passed('both versions pack the same sources into the same digest')
  await cli('new', 'pack', '--app', 'timed.app.ts', '--out', join(temp, 'timed.tar.gz'))
  for (const [side, archive] of [['new', 'old'], ['old', 'new'], ['old', 'timed']] as const) {
    const runtime = await launch(side, 'serve', { release: join(temp, `${archive}.tar.gz`), initial: { api: { replicas: 1 }, billing: { replicas: 1 } }, http: { port: 0 }, services: { claims: ['sub'] }, dataDir: join(temp, `release-${side}-${archive}`) })
    await serves(runtime.info.url)
    await runtime.stop()
  }
  passed('each version runs releases packed by the other, also one with route limits')
}

async function cluster() {
  const tls = (name: string) => join(project, 'tests/fixtures/tls', name)
  const server = { certFile: tls('server.crt'), keyFile: tls('server.key') }
  const freePort = () => { const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() }); const port = probe.port!; probe.stop(true); return port }
  for (const side of sides) {
    const registry = await launch(other(side), 'registry', { dataDir: join(temp, `registry-${side}`), projects: { compat: { readTokenEnv: 'COMPAT_READ', writeTokenEnv: 'MONORIPPER_REGISTRY_TOKEN' } } })
    const origin = { url: registry.info.url, tokenEnv: 'COMPAT_READ' }
    const { digest } = await cli(side, 'publish', join(temp, `${side}.tar.gz`), '--registry', registry.info.url)
    assert.equal((await cli(other(side), 'releases', '--registry', registry.info.url, '--project', 'compat')).releases[0].digest, digest)
    const controller = await launch(side, 'serve', { release: `compat@${digest}`, registry: origin, initial: { api: { replicas: 1 }, billing: { replicas: 1 } }, http: { port: 0 }, control,
      capacity: { maxReplicas: 0 }, services: { claims: ['sub'] }, dataDir: join(temp, `controller-${side}`), cluster: { tls: server, caFile: tls('ca.crt'), tokenEnv: 'COMPAT_CLUSTER' },
      ...(side === 'new' ? { recovery: { unresponsiveMs: 30_000 }, lifecycle: { startConcurrency: 4 } } : {}) })
    const port = freePort()
    const agent = await launch(other(side), 'node', { id: 'node-b', project: 'compat', controller: { url: controller.info.clusterUrl, tokenEnv: 'COMPAT_CLUSTER', caFile: tls('ca.crt') },
      listen: { port, tls: server }, advertise: `https://127.0.0.1:${port}/`, registry: origin, dataDir: join(temp, `node-${side}`), heartbeatMs: 200 })
    const address = target(controller.info.controlAddress)
    await until('replicas on the agent', async () => (await cli('new', 'status', ...address)).healthy)
    await serves(controller.info.url)
    assert.equal((await cli(side, 'scale', ...address, '--context', 'api', '--replicas', '2', '--wait')).phase, 'succeeded')
    assert.equal((await cli(side, 'deploy', ...address, '--contexts', 'api', '--release', digest, '--wait')).operations[0].phase, 'succeeded')
    if (side === 'new') assert.equal((await cli('new', 'restart', ...address, '--contexts', 'api,billing', '--wait')).operations[1].phase, 'succeeded')
    await serves(controller.info.url)
    const status = await cli(side, 'status', ...address)
    assert.deepEqual([...new Set(status.workers.map((worker: { node: string }) => worker.node))], ['node-b'])
    await agent.stop()
    await controller.stop()
    await registry.stop()
    passed(side === 'new' ? 'this controller works with a 1.0.0 agent and registry' : 'a 1.0.0 controller works with this agent and registry')
  }
}

try {
  await install()
  await stateAndCli()
  await releases()
  await cluster()
} finally {
  for (const service of [...running]) await service.stop().catch(error => console.error(error.message))
  await rm(temp, { recursive: true, force: true })
}
