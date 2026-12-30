/**
 * Opt-in soak test: `bun run test:soak [--minutes 10] [--concurrency 24] [--seed 1] [--cluster | --compiled]`.
 * Runs the CLI in its own process under mixed HTTP/WebSocket load while it kills and freezes workers, scales and restarts
 * contexts, and kills or restarts the controller. Fails on any wrong response, on errors that no injected fault explains,
 * on lost recovery, on leaked processes, and on growth of memory, descriptors or in-flight accounting.
 * With --compiled the gateway and its replicas are one executable built by `monoripper compile`; needs Bun 1.5.
 * With --cluster the runtime serves releases on itself and two node agents, and the run also deploys and kills or stops agents.
 */
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { connectControl, pack, publishRelease, startRegistry, type ControlClient, type Registry } from '../../src/index'
import { compile } from '../../src/compile'
import { processStart, sameProcessAlive, until } from '../helpers/control'
import { caFile, freePort, launchCli, tls } from '../helpers/releases'

const { values } = parseArgs({ options: { minutes: { type: 'string', default: '10' }, concurrency: { type: 'string', default: '24' }, seed: { type: 'string', default: '1' }, cluster: { type: 'boolean', default: false }, compiled: { type: 'boolean', default: false } } })
const minutes = Number(values.minutes), concurrency = Number(values.concurrency)
let state = Number(values.seed) >>> 0
if (!(minutes > 0) || !Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error('Invalid --minutes or --concurrency')
if (values.cluster && values.compiled) throw new Error('An executable cannot serve releases; use --cluster or --compiled')
/** Deterministic choices (mulberry32); timing still varies between runs. */
const random = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
const pick = (max: number) => Math.floor(random() * max)

const dataDir = await mkdtemp(join(tmpdir(), 'monoripper-soak-'))
const token = crypto.randomUUID() + crypto.randomUUID()
interface Controller { child: Bun.Subprocess<'ignore', 'pipe', 'pipe'>; url: string; admin: string; control: ControlClient }
let controller: Controller
let stopped = false
const started = performance.now()
const elapsed = () => Math.round((performance.now() - started) / 1000)
const failures: string[] = []
let lastEvent = 'none'
const fail = (message: string) => { failures.push(`${elapsed()}s ${message}`); console.error(`FAIL ${elapsed()}s ${message} (last event: ${lastEvent})`); if (failures.length >= 50) stopped = true }
const seen = new Map<number, string | undefined>() // Every worker PID with its start time, for the orphan check.
const logTail: string[] = []

/** Registry, two versions of the app and two agents. The agents' ports are fixed, because a restarted agent must return to its address. */
interface Agent { id: string; config: string; process: Awaited<ReturnType<typeof launchCli>> }
let registry: Registry | undefined
const digests: string[] = [], agents: Agent[] = []
const launchAgent = (config: string) => launchCli(['node', '--config', config])
async function prepareCluster(): Promise<string> {
  const secrets = { SOAK_REGISTRY_READ: crypto.randomUUID() + crypto.randomUUID(), SOAK_REGISTRY_WRITE: crypto.randomUUID() + crypto.randomUUID(), SOAK_CLUSTER_TOKEN: crypto.randomUUID() + crypto.randomUUID() }
  Object.assign(process.env, secrets)
  registry = await startRegistry({ dataDir: join(dataDir, 'registry'), projects: { soak: { readTokenEnv: 'SOAK_REGISTRY_READ', writeTokenEnv: 'SOAK_REGISTRY_WRITE' } } })
  for (const label of ['v1', 'v2']) {
    const { file, digest } = await pack({ app: join(import.meta.dir, 'app.ts'), out: join(dataDir, `${label}.tar.gz`), label })
    await publishRelease({ url: registry.url.href, token: secrets.SOAK_REGISTRY_WRITE }, new Uint8Array(await readFile(file)))
    digests.push(digest)
  }
  const origin = { url: registry.url.href, tokenEnv: 'SOAK_REGISTRY_READ' }, port = freePort()
  const { default: base } = await import('./config')
  const { app: _app, ...settings } = base
  const config = join(dataDir, 'controller.config.ts')
  await writeFile(config, `export default ${JSON.stringify({ ...settings, release: `soak@${digests[0]}`, registry: origin, dataDir: join(dataDir, 'controller'),
    capacity: { maxReplicas: 2 }, cluster: { port, tls: tls('server'), caFile, tokenEnv: 'SOAK_CLUSTER_TOKEN', heartbeatTimeoutMs: 3000 } })}`)
  for (const id of ['node-a', 'node-b']) {
    const own = freePort(), file = join(dataDir, `${id}.config.ts`)
    await writeFile(file, `export default ${JSON.stringify({ id, project: 'soak', controller: { url: `https://127.0.0.1:${port}/`, tokenEnv: 'SOAK_CLUSTER_TOKEN', caFile },
      listen: { port: own, tls: tls('server') }, advertise: `https://127.0.0.1:${own}/`, registry: origin, dataDir: join(dataDir, id), heartbeatMs: 250, capacity: { maxReplicas: 8 }, logging: { format: 'json' } })}`)
    agents.push({ id, config: file, process: await launchAgent(file) })
  }
  return config
}

async function start(): Promise<Controller> {
  const child = Bun.spawn(command, {
    env: { ...process.env, MONORIPPER_CONTROL_TOKEN: token, SOAK_DATA_DIR: dataDir }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  const listening = Promise.withResolvers<{ url: string; adminUrl: string; controlAddress: string }>()
  const read = async (stream: ReadableStream<Uint8Array>) => {
    let rest = ''
    for await (const chunk of stream.pipeThrough(new TextDecoderStream() as unknown as ReadableWritablePair<string, Uint8Array>)) {
      const lines = (rest + chunk).split('\n')
      rest = lines.pop()!
      for (const line of lines) {
        logTail.push(line); if (logTail.length > 40) logTail.shift()
        if (line.includes('"event":"listening"')) listening.resolve(JSON.parse(line))
      }
    }
  }
  void read(child.stdout); void read(child.stderr)
  void child.exited.then(code => listening.reject(new Error(`Controller exited with ${code} before listening:\n${logTail.join('\n')}`)))
  const address = await listening.promise
  return { child, url: address.url, admin: address.adminUrl, control: await connectControl({ address: address.controlAddress, token, project: 'soak', timeoutMs: 20_000 }) }
}
async function trackWorkers() { for (const { pid } of (await controller.control.getStatus()).workers) if (!seen.has(pid)) seen.set(pid, processStart(pid)) }

/** Wrong or silently truncated data. No fault excuses it: a broken transfer must surface as an error. */
class Corrupt extends Error {}
const intact = (condition: unknown, message: string) => { if (!condition) throw new Corrupt(message) }
// Before 1.4.0 Bun's fetch repeats a request whose reused connection died and joins both bodies (see src/request-context.ts).
const fetch = Bun.semver.satisfies(Bun.version, '>=1.4.0') ? globalThis.fetch : (url: string, init: RequestInit = {}) => globalThis.fetch(url, { ...init, keepalive: false })
// Faults that may explain a failed request. A request is excused only if it overlaps one.
const faults: { context: string; from: number; to: number }[] = []
async function fault(context: string, run: () => Promise<void>, windowMs = Infinity) {
  const entry = { context, from: performance.now(), to: performance.now() + windowMs }
  faults.push(entry)
  try { await run() } finally { entry.to = Math.min(entry.to, performance.now() + 100); if (faults.length > 500) faults.splice(0, 100) }
}
const excused = (context: string, from: number, to: number) => faults.some(item => (item.context === '*' || item.context === context) && item.from <= to && item.to >= from)

const counts: Record<string, { ok: number; excused: number }> = {}
async function attempt(name: string, context: string, run: (base: string) => Promise<void>) {
  const count = counts[name] ??= { ok: 0, excused: 0 }
  const from = performance.now()
  try { await run(controller.url); count.ok++ } catch (error) {
    if (!(error instanceof Corrupt) && excused(context, from, performance.now())) { count.excused++; await Bun.sleep(20) } else fail(`${name}: ${error instanceof Error ? error.message : error}`)
  }
}
const assert = (condition: unknown, message: string) => { if (!condition) throw new Error(message) }
const timeout = () => AbortSignal.timeout(30_000)
const scenarios: [weight: number, name: string, context: string, run: (base: string) => Promise<void>][] = [
  [40, 'get', 'api', async base => {
    const nonce = crypto.randomUUID()
    const response = await fetch(`${base}api/echo/${nonce}?q=1`, { signal: timeout() })
    const body = await response.text()
    assert(response.status === 200, `status ${response.status} ${body}`)
    intact(JSON.parse(body).nonce === nonce, 'response of another request')
  }],
  [20, 'post', 'api', async base => {
    const nonce = crypto.randomUUID(), body = crypto.getRandomValues(new Uint8Array(1 + pick(60_000)))
    const response = await fetch(`${base}api/echo/${nonce}`, { method: 'POST', body, signal: timeout() })
    const text = await response.text()
    assert(response.status === 200, `status ${response.status} ${text}`)
    const result = JSON.parse(text)
    intact(result.nonce === nonce && result.bytes === body.length && result.sha256 === createHash('sha256').update(body).digest('hex'), 'corrupted upload')
  }],
  [8, 'blob', 'api', async base => {
    const bytes = pick(2_000_000)
    const response = await fetch(`${base}api/blob/${bytes}`, { signal: timeout() })
    assert(response.status === 200, `status ${response.status}`)
    intact((await response.arrayBuffer()).byteLength === bytes, 'truncated download')
  }],
  [8, 'stream', 'api', async base => {
    const chunks = 1 + pick(40)
    const response = await fetch(`${base}api/stream/${chunks}`, { signal: timeout() })
    assert(response.status === 200, `status ${response.status}`)
    intact((await response.text()) === Array.from({ length: chunks }, (_, index) => `${index}\n`).join(''), 'truncated stream')
  }],
  [4, 'slow', 'api', async base => {
    const response = await fetch(`${base}api/slow/${pick(1500)}`, { signal: timeout() })
    assert(response.status === 200 && await response.text() === 'slow', `status ${response.status}`)
  }],
  [4, 'client-abort', 'api', async base => {
    const abort = new AbortController()
    setTimeout(() => abort.abort(), pick(60))
    try { await (await fetch(`${base}api/${pick(2) ? 'stream/50' : 'slow/1000'}`, { signal: abort.signal })).text() } catch (error) { if (!abort.signal.aborted) throw error }
  }],
  [3, 'app-error', 'api', async base => {
    const response = await fetch(`${base}api/fail`, { signal: timeout() })
    assert(response.status === 500 && await response.text() === '{"error":"INTERNAL_ERROR"}', `status ${response.status}`)
  }],
  [3, 'not-found', '-', async base => { const response = await fetch(`${base}nobody`, { signal: timeout() }); await response.text(); assert(response.status === 404, `status ${response.status}`) }],
  [10, 'websocket', 'live', async base => {
    const socket = new WebSocket(`${base.replace('http', 'ws')}live/echo`)
    const messages = 1 + pick(20)
    let received = 0
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error('socket timed out')); socket.close() }, 30_000)
      const expected = Array.from({ length: messages }, (_, index) => `${index}:${'x'.repeat(pick(5000))}`)
      socket.onopen = () => socket.send(expected[0]!)
      socket.onmessage = event => {
        if (event.data !== expected[received]) { clearTimeout(timer); reject(new Corrupt('wrong message')); socket.close(); return }
        if (++received === messages) { clearTimeout(timer); socket.close(1000); resolve() } else socket.send(expected[received]!)
      }
      socket.onclose = event => { clearTimeout(timer); if (received < messages) reject(new Error(`closed with ${event.code} after ${received}/${messages}`)) }
    })
  }],
]
const total = scenarios.reduce((sum, [weight]) => sum + weight, 0)
async function client() {
  while (!stopped) {
    let choice = random() * total
    const [, name, context, run] = scenarios.find(([weight]) => (choice -= weight) < 0) ?? scenarios[0]!
    await attempt(name, context, run)
    await Bun.sleep(pick(10))
  }
}

const events: Record<string, number> = {}
const countEvent = (name: string) => { events[name] = (events[name] ?? 0) + 1 }
const ready = async () => (await fetch(`${controller.admin}-/readyz`).catch(() => undefined))?.status === 200
const settled = async () => { const status = await controller.control.getStatus(); return status.contexts.every(item => item.readyReplicas === item.desiredReplicas) }
async function chaos() {
  let round = 0
  while (!stopped) {
    await Bun.sleep(2000 + pick(3000))
    if (stopped) return
    round++
    try {
      await trackWorkers()
      const choice = round % 12 === 0 ? 'controller' : round % 7 === 0 ? 'restart' : round % 6 === 1 ? 'hang' : values.cluster && round % 5 === 0 ? 'agent' : values.cluster && round % 4 === 0 ? 'deploy' : random() < 0.3 ? 'scale' : 'worker'
      lastEvent = `${choice} at ${elapsed()}s`
      if (choice === 'controller') {
        const hard = pick(2) === 0
        events[hard ? 'controller-sigkill' : 'controller-sigterm'] = (events[hard ? 'controller-sigkill' : 'controller-sigterm'] ?? 0) + 1
        await fault('*', async () => {
          controller.child.kill(hard ? 'SIGKILL' : 'SIGTERM')
          const code = await controller.child.exited
          if (!hard && code !== 0) fail(`controller exited with ${code} after SIGTERM: ${logTail.slice(-3).join(' | ')}`)
          controller.control.close()
          controller = await start()
          // With node agents the runtime listens before they reconnect; replicas without a local slot follow.
          if (values.cluster) await until(settled, 30_000)
        })
      } else if (choice === 'agent') {
        const agent = agents[pick(agents.length)]!, hard = pick(2) === 0
        countEvent(hard ? 'agent-sigkill' : 'agent-sigterm')
        const { workers } = await controller.control.getStatus()
        const replace = async () => {
          await agent.process.stop(hard ? 'SIGKILL' : 'SIGTERM')
          if (!hard && agent.process.child.exitCode !== 0) fail(`${agent.id} exited with ${agent.process.child.exitCode} after SIGTERM`)
          await until(async () => !(await controller.control.getStatus()).workers.some(worker => worker.node === agent.id && worker.ready), 30_000)
          await until(settled, 30_000)
          agent.process = await launchAgent(agent.config)
          await until(async () => !!(await controller.control.getStatus()).nodes?.find(node => node.id === agent.id)?.healthy, 30_000)
        }
        // A stopping agent leaves first and finishes its requests: only sockets and contexts without a replica elsewhere may notice.
        const elsewhere = workers.some(worker => worker.context === 'api' && worker.ready && worker.node !== agent.id)
        await fault(hard || !elsewhere ? '*' : 'live', replace)
      } else if (choice === 'deploy') {
        // Like scaling, a deployment must be invisible to HTTP clients.
        const context = pick(2) ? 'api' : 'live'
        countEvent('deploy')
        const deploy = async () => {
          const status = await controller.control.getStatus()
          const release = digests.find(digest => digest !== status.contexts.find(item => item.name === context)!.servingRelease)!
          const operation = await controller.control.setContext({ context, release, requestId: crypto.randomUUID(), expectedRevision: status.revision })
          const result = await controller.control.waitOperation(operation.id, 40_000)
          if (result.phase !== 'succeeded' || result.warning) fail(`deploy ${context}: ${JSON.stringify(result.error ?? result.warning)}`)
        }
        await (context === 'live' ? fault(context, deploy) : deploy())
      } else if (choice === 'restart') {
        // Invisible to HTTP clients as well, and afterwards none of the old processes serves.
        const status = await controller.control.getStatus()
        const context = status.contexts[pick(status.contexts.length)]!.name
        countEvent('restart')
        const restart = async () => {
          const operation = await controller.control.setContext({ context, restart: true, requestId: crypto.randomUUID(), expectedRevision: status.revision })
          const result = await controller.control.waitOperation(operation.id, 40_000)
          if (result.phase !== 'succeeded' || result.warning) fail(`restart ${context}: ${JSON.stringify(result.error ?? result.warning)}`)
          const old = new Set(status.workers.filter(worker => worker.context === context).map(worker => worker.pid))
          if ((await controller.control.getStatus()).workers.some(worker => old.has(worker.pid))) fail(`restart ${context} kept an old replica`)
        }
        await (context === 'live' ? fault(context, restart) : restart())
      } else if (choice === 'hang') {
        // A stopped process answers nothing, like one with a blocked event loop. recovery.unresponsiveMs has to replace it.
        const workers = (await controller.control.getStatus()).workers.filter(worker => worker.ready)
        const victim = workers[pick(workers.length)]
        if (!victim) { fail('no ready workers'); continue }
        countEvent('hang')
        await fault(victim.context, async () => {
          process.kill(victim.pid, 'SIGSTOP')
          await until(async () => !(await controller.control.getStatus()).workers.some(worker => worker.pid === victim.pid && worker.ready), 10_000)
          await until(settled, 30_000)
        })
      } else if (choice === 'scale') {
        // Scaling must be invisible to HTTP clients. Scale-down closes the sockets of withdrawn replicas with 1001 by contract.
        const context = pick(3) ? 'api' : 'live', replicas = 1 + pick(4)
        events.scale = (events.scale ?? 0) + 1
        const scale = async () => {
          const operation = await controller.control.setContext({ context, replicas, requestId: crypto.randomUUID(), expectedRevision: (await controller.control.getStatus()).revision })
          const result = await controller.control.waitOperation(operation.id, 40_000)
          if (result.phase !== 'succeeded') fail(`scale ${context} to ${replicas}: ${JSON.stringify(result.error)}`)
        }
        await (context === 'live' ? fault(context, scale) : scale())
      } else {
        const workers = (await controller.control.getStatus()).workers.filter(worker => worker.ready)
        const victim = workers[pick(workers.length)]
        if (!victim) { fail('no ready workers'); continue }
        events['worker-sigkill'] = (events['worker-sigkill'] ?? 0) + 1
        // With another ready replica only requests on the killed one may fail, until its exit is noticed.
        const survives = workers.some(worker => worker.context === victim.context && worker.pid !== victim.pid)
        // The controller learns about a remote exit from the agent's next heartbeat; until then it may still pick that replica.
        const remote = victim.node !== undefined && victim.node !== 'local'
        await fault(victim.context, async () => {
          process.kill(victim.pid, 'SIGKILL')
          // The controller still counts the replica as ready until it notices the exit; only then does `settled` mean recovered.
          await until(async () => !(await controller.control.getStatus()).workers.some(worker => worker.pid === victim.pid && worker.ready), 30_000)
          if (!survives) await until(settled, 30_000)
        }, survives && !remote ? 100 : Infinity)
      }
      await until(settled, 30_000)
    } catch (error) { fail(`chaos round ${round}: ${error instanceof Error ? error.message : error} ${JSON.stringify((await controller.control.getStatus().catch(() => undefined))?.contexts)}`) }
  }
}

const usage = async (pid: number) => ({ rssMb: Math.round(Number((await readFile(`/proc/${pid}/status`, 'utf8')).match(/VmRSS:\s+(\d+)/)![1]) / 1024), fds: (await readdir(`/proc/${pid}/fd`)).length })
const samples: { at: number; pid: number; rssMb: number; fds: number }[] = []
async function sample() { try { samples.push({ at: elapsed(), pid: controller.child.pid, ...await usage(controller.child.pid) }) } catch { /* the controller is being replaced */ } }

const configFile = values.cluster ? await prepareCluster() : join(import.meta.dir, 'config.ts')
const command = values.compiled ? [(await compile({ config: configFile, out: join(dataDir, 'soak') })).file]
  : [process.execPath, join(import.meta.dir, '../../src/cli.ts'), 'serve', '--config', configFile]
controller = await start()
try {
  await until(settled, 30_000) // With node agents the runtime may start before they connect.
  const clients = Array.from({ length: concurrency }, client)
  const faultsDone = chaos()
  const end = performance.now() + minutes * 60_000
  let next = 0
  while (!stopped && performance.now() < end) {
    await sample()
    if (performance.now() >= next) {
      next = performance.now() + 60_000
      const done = Object.values(counts).reduce((sum, count) => sum + count.ok, 0)
      console.log(`${elapsed()}s requests=${done} failures=${failures.length} events=${JSON.stringify(events)} controller=${JSON.stringify(samples.at(-1))}`)
    }
    await Bun.sleep(1000)
  }
  stopped = true
  await Promise.all([...clients, faultsDone])
  await until(ready, 30_000).catch(() => fail('not ready after the load stopped'))
  await until(settled, 30_000).catch(() => fail('replicas did not settle after the load stopped'))
  await Bun.sleep(1000)
  await trackWorkers()
  const metrics = await (await fetch(`${controller.admin}-/metrics`)).text()
  for (const [, context, value] of metrics.matchAll(/^monoripper_(?:http_in_flight|websocket_connections)\{context="([^"]+)"\} (\d+)$/gm)) if (value !== '0') fail(`${value} requests or sockets of ${context} leaked`)
  // Same load on the same process: compare the second and the last fifth of the longest-lived controller.
  const byPid = Object.values(Object.groupBy(samples, item => item.pid)).sort((a, b) => b!.length - a!.length)[0]!
  const average = (from: number, to: number, key: 'rssMb' | 'fds') => { const part = byPid.slice(Math.floor(byPid.length * from), Math.ceil(byPid.length * to)); return part.reduce((sum, item) => sum + item[key], 0) / part.length }
  const memory = [average(0.2, 0.4, 'rssMb'), average(0.8, 1, 'rssMb')] as const, descriptors = [average(0.2, 0.4, 'fds'), average(0.8, 1, 'fds')] as const
  console.log(`longest controller: ${byPid.length} samples, RSS ${memory.map(Math.round).join(' -> ')} MB, descriptors ${descriptors.map(Math.round).join(' -> ')}`)
  if (byPid.length >= 100 && memory[1] > memory[0] * 1.5 + 30) fail('controller memory keeps growing')
  if (byPid.length >= 100 && descriptors[1] > descriptors[0] + concurrency) fail('controller descriptors keep growing')
} finally {
  stopped = true
  controller.control.close()
  controller.child.kill('SIGTERM')
  const code = await controller.child.exited
  if (code !== 0) fail(`final shutdown exited with ${code}: ${logTail.slice(-3).join(' | ')}`)
  for (const agent of agents) {
    await agent.process.stop()
    if (agent.process.child.exitCode !== 0) fail(`${agent.id} exited with ${agent.process.child.exitCode} at the end`)
  }
  await registry?.stop()
  await until(() => [...seen].every(([pid, start]) => !sameProcessAlive(pid, start)), 15_000).catch(() => fail('orphan workers survived their controller'))
  await rm(dataDir, { recursive: true, force: true })
}
console.log(JSON.stringify({ seconds: elapsed(), workers: seen.size, events, counts, failures: failures.length }, null, 2))
if (failures.length) { console.error(logTail.join('\n')); process.exit(1) }
console.log('PASS: soak')
