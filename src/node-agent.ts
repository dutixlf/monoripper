import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { MonoripperError, type RuntimeOptions } from './definitions'
import { assertKeys, validateRuntimeConfig } from './config'
import { collectReleases, ReleaseCache } from './release-cache'
import { runtimeCompatibility } from './release'
import { validDigest } from './archive'
import { registryBase, validToken } from './registry-client'
import { bypassProxyForLoopback } from './loopback'
import { assertCanStartWorkers } from './embedded'
import { publicError, stripHopByHop } from './http'
import { clientIdleSeconds, proxy as relayRequest } from './proxy'
import { startWorker, websocketLimits, type ManagedWorker } from './process-worker'
import { connectWebSocket, type WebSocketRelay } from './websocket'
import type { AssignmentSettings, Heartbeat } from './cluster'
import { postJson, readControlBody, sameSecret } from './cluster-request'
import { logEvent } from './log'

export interface NodeConfig {
  /** Stable node name, unique in the cluster. */
  id: string
  project: string
  environment?: string
  /** The controller's cluster endpoint (HTTPS) and the shared cluster credential. */
  controller: { url: string; tokenEnv: string; caFile: string }
  /** This agent's private HTTPS listener; worker ports stay on loopback. */
  listen: { host?: string; port?: number; tls: { certFile: string; keyFile: string } }
  /** HTTPS URL the controller and gateway use to reach `listen`. */
  advertise: string
  /** Release origin; the agent downloads only digests the controller assigns. */
  registry?: { url: string; tokenEnv: string; caFile?: string }
  dataDir: string
  capacity?: { maxReplicas?: number }
  /** Pause between heartbeats. Default 1000; shortened to a quarter of the controller's `heartbeatTimeoutMs` if longer. */
  heartbeatMs?: number
  /** Keep equal to the controller's limits; the agent relays WebSockets with them. */
  http?: { websocket?: NonNullable<RuntimeOptions['http']>['websocket'] }
  logging?: RuntimeOptions['logging']
  env?: Record<string, string>
}
export interface NodeAgent { readonly url: URL; stop(): Promise<void> }

const fail: (message: string) => never = message => { throw new MonoripperError('INVALID_CONFIG', message) }
const env = /^[A-Za-z_][A-Za-z0-9_]*$/
export function validateNodeConfig(config: NodeConfig): void {
  assertKeys(config, ['id', 'project', 'environment', 'controller', 'listen', 'advertise', 'registry', 'dataDir', 'capacity', 'heartbeatMs', 'http', 'logging', 'env'], 'node')
  if (typeof config.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(config.id) || config.id === 'local') fail('Invalid node id')
  if (typeof config.project !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(config.project)) fail('Invalid node project')
  assertKeys(config.controller, ['url', 'tokenEnv', 'caFile'], 'node.controller')
  let controller: URL | undefined
  try { controller = new URL(config.controller.url) } catch { /* reported below */ }
  if (controller?.protocol !== 'https:' || controller.username || !env.test(config.controller.tokenEnv ?? '') || typeof config.controller.caFile !== 'string') fail('node.controller needs an https url, tokenEnv and caFile')
  assertKeys(config.listen, ['host', 'port', 'tls'], 'node.listen')
  assertKeys(config.listen.tls, ['certFile', 'keyFile'], 'node.listen.tls')
  if (typeof config.listen.tls.certFile !== 'string' || typeof config.listen.tls.keyFile !== 'string') fail('node.listen.tls needs certFile and keyFile')
  if (config.listen.host !== undefined && (typeof config.listen.host !== 'string' || !config.listen.host)) fail('Invalid node.listen.host')
  if (config.listen.port !== undefined && (!Number.isInteger(config.listen.port) || config.listen.port < 0 || config.listen.port > 65535)) fail('Invalid node.listen.port')
  let advertised: URL | undefined
  try { advertised = new URL(config.advertise) } catch { /* reported below */ }
  if (!advertised || advertised.protocol !== 'https:' || advertised.pathname !== '/' || advertised.search || advertised.username) fail('node.advertise must be an https origin such as https://10.0.0.5:7443/')
  if (config.registry !== undefined) {
    assertKeys(config.registry, ['url', 'tokenEnv', 'caFile'], 'node.registry')
    registryBase(config.registry.url)
    if (!env.test(config.registry.tokenEnv ?? '')) fail('node.registry.tokenEnv must name an environment variable')
  }
  if (typeof config.dataDir !== 'string' || !config.dataDir) fail('node.dataDir is required')
  if (config.capacity !== undefined) {
    assertKeys(config.capacity, ['maxReplicas'], 'node.capacity')
    const max = config.capacity.maxReplicas
    if (max !== undefined && (!Number.isSafeInteger(max) || max < 0 || max > 64)) fail('Invalid node.capacity.maxReplicas')
  }
  if (config.heartbeatMs !== undefined && (!Number.isSafeInteger(config.heartbeatMs) || config.heartbeatMs < 10 || config.heartbeatMs > 60_000)) fail('Invalid node.heartbeatMs')
  if (config.http !== undefined) assertKeys(config.http, ['websocket'], 'node.http')
  validateRuntimeConfig({ initial: {}, ...(config.environment !== undefined ? { environment: config.environment } : {}), ...(config.http ? { http: config.http } : {}),
    ...(config.logging ? { logging: config.logging } : {}), ...(config.env ? { env: config.env } : {}) })
}

export async function loadNodeConfig(filename: string): Promise<NodeConfig> {
  const path = resolve(filename)
  const config = (await import(pathToFileURL(path).href)).default as NodeConfig
  validateNodeConfig(config)
  const base = dirname(path)
  return { ...config, dataDir: resolve(base, config.dataDir),
    controller: { ...config.controller, caFile: resolve(base, config.controller.caFile) },
    listen: { ...config.listen, tls: { certFile: resolve(base, config.listen.tls.certFile), keyFile: resolve(base, config.listen.tls.keyFile) } },
    ...(config.registry ? { registry: { ...config.registry, ...(config.registry.caFile ? { caFile: resolve(base, config.registry.caFile) } : {}) } } : {}) }
}

const integer = (value: unknown, low: number, high = 0x7fffffff) => Number.isSafeInteger(value) && Number(value) >= low && Number(value) <= high
/** The controller validated its own config, but these numbers reach timers and buffers here. */
function validSettings(value: unknown): value is AssignmentSettings {
  const settings = value as AssignmentSettings | null | undefined
  const websocket = settings?.websocket
  return !!settings && !!websocket && integer(settings.startupTimeoutMs, 1) && integer(settings.shutdownTimeoutMs, 1) && integer(settings.maxRequestBodyBytes, 1)
    && (settings.unresponsiveMs === undefined || integer(settings.unresponsiveMs, 1000))
    && integer(websocket.maxMessageBytes, 1) && integer(websocket.idleTimeoutSeconds, 1, 960) && integer(websocket.maxBufferedBytes, websocket.maxMessageBytes)
}

/** Rejects as soon as `signal` aborts; the work itself goes on, for example a download other assignments share. */
function orAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const aborted = () => reject(new MonoripperError('SHUTTING_DOWN', 'The assignment was cancelled'))
    if (signal.aborted) aborted()
    signal.addEventListener('abort', aborted, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted))
  })
}

/** The gateway and the worker enforce `http.maxRequestBodyBytes`; the agent streams bodies through and must not be stricter. */
const maxProxiedBytes = 0x7fffffff

interface Assigned { worker: ManagedWorker; context: string; release: string; settings: AssignmentSettings }

/**
 * A node agent: starts assigned replicas from verified releases, proxies authenticated gateway traffic to their loopback
 * ports, relays their services calls to the controller, and reports liveness. It never decides placement itself.
 */
export async function startNode(input: NodeConfig): Promise<NodeAgent> {
  assertCanStartWorkers(true)
  validateNodeConfig(input)
  const config = structuredClone(input)
  bypassProxyForLoopback()
  const token = process.env[config.controller.tokenEnv]
  if (!validToken(token)) fail('The cluster credential must be 32–512 printable ASCII characters')
  const controllerCa = readFileSync(config.controller.caFile, 'utf8')
  let registry
  if (config.registry) {
    const credential = process.env[config.registry.tokenEnv]
    if (!validToken(credential)) fail('Registry read credential must be 32–512 printable ASCII characters')
    registry = { url: config.registry.url, token: credential, ...(config.registry.caFile ? { ca: readFileSync(config.registry.caFile, 'utf8') } : {}) }
  }
  const dataDir = resolve(config.dataDir)
  const cache = await ReleaseCache.open(join(dataDir, 'releases'), registry)
  const instance = crypto.randomUUID()
  const compatibility = runtimeCompatibility() // Reads package files; constant for the life of the process.
  const workers = new Map<string, Assigned>()
  const abort = new AbortController()
  const limits = websocketLimits({ initial: {}, ...(config.http ? { http: config.http } : {}) })
  const maxReplicas = config.capacity?.maxReplicas ?? 64
  let generation = 0
  /** Releases of assignments that are not in `workers` yet, by assignment id. */
  const starting = new Map<string, string>()
  const startups = new Set<Promise<unknown>>()
  const collect = () => {
    if (!stopping) void collectReleases(cache, config.project, () => [...starting.values(), ...[...workers.values()].map(item => item.release)], config.logging?.format)
  }
  let stopping = false
  const relays = new Set<WebSocketRelay>()
  const authorized = (request: Request) => sameSecret(request.headers.get('x-monoripper-cluster-token'), token)
  /** Codes and identities only, like the runtime's own events. */
  const report = (level: 'info' | 'error', event: string, fields: Record<string, unknown> = {}) => {
    const format = config.logging?.format ?? 'text'
    if (format === 'json') logEvent(format, level, { event, node: config.id, ...fields })
    else console.error(`[monoripper] node ${config.id}: ${[event, ...Object.values(fields)].join(' ')}`)
  }

  // Loopback listener for services.fetch from this node's workers, relayed to the controller with the caller's identity.
  const controllerUrl = new URL(config.controller.url)
  const controllerPeer = { endpoint: { hostname: controllerUrl.hostname.replace(/^\[(.*)\]$/, '$1'), port: Number(controllerUrl.port || 443), tls: { ca: controllerCa, rejectUnauthorized: true as const }, headers: {} }, inFlight: 0, streams: new Set<never>() }
  const services = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: clientIdleSeconds, development: false, maxRequestBodySize: maxProxiedBytes, async fetch(request, server) {
    const supplied = request.headers.get('x-monoripper-services-token') ?? ''
    const caller = supplied ? [...workers.entries()].find(([, item]) => sameSecret(supplied, item.worker.servicesToken) && !item.worker.exited) : undefined
    if (!caller) return publicError(401, 'UNAUTHENTICATED')
    const url = new URL(request.url)
    const headers = stripHopByHop(new Headers(request.headers))
    headers.delete('host'); headers.delete('x-monoripper-services-token')
    headers.set('x-monoripper-cluster-token', token); headers.set('x-monoripper-node', config.id); headers.set('x-monoripper-caller-worker', caller[0])
    // The controller enforces the deadline and the body idle limit; this timer only covers a controller that stopped answering.
    const budget = Number(request.headers.get('x-monoripper-deadline-ms'))
    const result = await relayRequest({ worker: controllerPeer, client: { signal: request.signal, timeout: seconds => server.timeout(request, seconds) },
      request: { method: request.method, target: '/v1/services' + url.pathname + url.search, headers, body: request.method === 'GET' || request.method === 'HEAD' ? null : request.body },
      timeoutMs: integer(budget, 1) ? Math.min(budget + 1000, 0x7fffffff) : 0x7fffffff, idleTimeoutMs: 0, maxRequestBytes: maxProxiedBytes })
    return result instanceof Response ? result : publicError(result.status, result.code)
  }, error() { return publicError(500, 'INTERNAL_ERROR') } })

  async function start(request: Request): Promise<Response> {
    const body = await readControlBody(request)
    if ('status' in body) return publicError(body.status, 'INVALID_ASSIGNMENT')
    const { id, context, release, project, settings } = body.value
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || typeof context !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(context)
      || !validDigest(release) || project !== config.project || !validSettings(settings)) return publicError(400, 'INVALID_ASSIGNMENT')
    if (workers.has(id) || starting.has(id)) return publicError(409, 'ALREADY_EXISTS')
    if (stopping) return publicError(503, 'SHUTTING_DOWN')
    if (workers.size + starting.size >= maxReplicas) return publicError(507, 'CAPACITY_EXCEEDED')
    starting.set(id, release)
    // Once the controller gave up on this request, nobody would route to the replica.
    const cancelled = AbortSignal.any([abort.signal, request.signal])
    try {
      const loaded = await orAborted(cache.ensure(config.project, release), cancelled)
      if (!loaded.manifest.contexts[context]) return publicError(422, 'RELEASE_CONTEXT_MISSING')
      const cwd = join(dataDir, 'work', context)
      await mkdir(cwd, { recursive: true, mode: 0o700 })
      const options: RuntimeOptions = { initial: {}, root: cwd, lifecycle: { startupTimeoutMs: settings.startupTimeoutMs, shutdownTimeoutMs: settings.shutdownTimeoutMs },
        ...(settings.unresponsiveMs ? { recovery: { unresponsiveMs: settings.unresponsiveMs } } : {}),
        http: { maxRequestBodyBytes: settings.maxRequestBodyBytes, websocket: settings.websocket }, ...(config.logging ? { logging: config.logging } : {}),
        env: { ...config.env, [config.controller.tokenEnv]: '', ...(config.registry ? { [config.registry.tokenEnv]: '' } : {}) } }
      const startup = startWorker(context, { app: loaded.app, cwd, release, services: services.url.href }, options, exited => {
        if (workers.get(id)?.worker === exited) { workers.delete(id); generation++ }
      }, cancelled)
      startups.add(startup)
      const worker = await startup.finally(() => startups.delete(startup))
      worker.published = true
      workers.set(id, { worker, context, release, settings })
      generation++
      if (worker.exited) { workers.delete(id); throw new MonoripperError('CONTEXT_START_FAILED', `${context} exited after startup`) }
      if (cancelled.aborted) { await stopWorker(id); throw new MonoripperError('SHUTTING_DOWN', 'The assignment was cancelled') }
      return Response.json({ id, pid: worker.pid, generation }, { status: 201 })
    } catch (error) {
      const code = error instanceof MonoripperError ? error.code : 'CONTEXT_START_FAILED'
      // The controller gets only the code; the reason stays on the machine where it happened.
      if (!cancelled.aborted) report('error', 'worker_start_failed', { context, code, message: (error instanceof Error ? error.message : String(error)).slice(0, 2000) })
      return publicError(code === 'RELEASE_NOT_FOUND' || code === 'SHUTTING_DOWN' || code.startsWith('DOWNLOAD') || code.startsWith('REGISTRY') ? 503 : 500, code)
    } finally {
      starting.delete(id)
      collect()
    }
  }

  async function stopWorker(id: string, timeoutMs?: number, force = false): Promise<Response> {
    const assigned = workers.get(id)
    if (!assigned) return publicError(404, 'NOT_FOUND')
    assigned.worker.draining = true
    try {
      if (force) await assigned.worker.kill()
      else await assigned.worker.stop(timeoutMs ?? assigned.settings.shutdownTimeoutMs)
      return Response.json({ id, stopped: true })
    } catch (error) {
      const code = error instanceof MonoripperError ? error.code : 'CONTEXT_STOP_FAILED'
      report('error', 'worker_stop_failed', { context: assigned.context, code })
      return publicError(500, code)
    } finally { workers.delete(id); generation++; collect() }
  }

  async function proxy(request: Request, server: Bun.Server<WebSocketRelay>, assigned: Assigned): Promise<Response | undefined> {
    const { worker } = assigned
    if (worker.exited) return publicError(503, 'CONTEXT_UNAVAILABLE')
    const url = new URL(request.url)
    const headers = stripHopByHop(new Headers(request.headers))
    headers.delete('host'); headers.delete('x-monoripper-cluster-token'); headers.delete('x-monoripper-worker')
    headers.set('x-monoripper-token', worker.token)
    const budget = Number(request.headers.get('x-monoripper-deadline-ms'))
    const timeoutMs = integer(budget, 1) ? budget : 30_000
    if (request.headers.get('upgrade')?.trim().toLowerCase() === 'websocket') {
      const deadline = AbortSignal.timeout(timeoutMs)
      server.timeout(request, 0)
      try {
        const result = await connectWebSocket({ port: worker.port, target: url.pathname + url.search, headers, signal: AbortSignal.any([request.signal, deadline]),
          maxMessageBytes: limits.maxMessageBytes, maxBufferedBytes: limits.maxBufferedBytes, closeTimeoutMs: 1000, idleTimeoutMs: limits.idleTimeoutSeconds * 1000 })
        if (!('relay' in result)) return new Response(result.body, { status: result.status, headers: result.headers })
        const { relay } = result
        relays.add(relay); worker.sockets.add(relay)
        relay.onDone = () => { relays.delete(relay); worker.sockets.delete(relay) }
        let upgraded = false
        try { upgraded = server.upgrade(request, { data: relay, headers: result.headers }) } catch { /* not upgraded */ }
        if (!upgraded) { relays.delete(relay); worker.sockets.delete(relay); relay.abort(); return publicError(400, 'INVALID_UPGRADE') }
        return undefined
      } catch { return publicError(deadline.aborted ? 504 : 502, deadline.aborted ? 'DEADLINE_EXCEEDED' : 'UPSTREAM_ERROR') }
    }
    // The gateway bounds a silent body and closes its connection, which ends the request here.
    const result = await relayRequest({ worker, client: { signal: request.signal, timeout: seconds => server.timeout(request, seconds) },
      request: { method: request.method, target: url.pathname + url.search, headers, body: request.method === 'GET' || request.method === 'HEAD' ? null : request.body },
      timeoutMs, idleTimeoutMs: 0, maxRequestBytes: assigned.settings.maxRequestBodyBytes })
    return result instanceof Response ? result : publicError(result.status, result.code)
  }

  const server = Bun.serve<WebSocketRelay>({
    hostname: config.listen.host ?? '127.0.0.1', port: config.listen.port ?? 0, idleTimeout: clientIdleSeconds, development: false, maxRequestBodySize: maxProxiedBytes,
    tls: { cert: readFileSync(config.listen.tls.certFile, 'utf8'), key: readFileSync(config.listen.tls.keyFile, 'utf8') },
    websocket: {
      maxPayloadLength: Math.min(limits.maxMessageBytes * 2, 0x7fffffff), idleTimeout: limits.idleTimeoutSeconds, sendPings: true, perMessageDeflate: false,
      backpressureLimit: limits.maxBufferedBytes, closeOnBackpressureLimit: true,
      open(ws) { ws.data.attach(ws) }, message(ws, message) { ws.data.fromClient(message) },
      close(ws, code, reason) { ws.data.clientClosed(code, reason) }, drain(ws) { ws.data.clientDrained() },
    },
    async fetch(request, gateway) {
      if (!authorized(request)) return publicError(401, 'UNAUTHENTICATED')
      const target = request.headers.get('x-monoripper-worker')
      if (target !== null) {
        const assigned = workers.get(target)
        return assigned ? proxy(request, gateway, assigned) : publicError(503, 'CONTEXT_UNAVAILABLE')
      }
      const path = new URL(request.url).pathname
      if (path === '/v1/workers' && request.method === 'GET') {
        return Response.json([...workers.entries()].map(([id, item]) => ({ id, context: item.context, release: item.release, pid: item.worker.pid, ready: !item.worker.exited })))
      }
      if (request.method !== 'POST') return publicError(405, 'METHOD_NOT_ALLOWED')
      // A start may download a release first, and a stop waits for a drain. The controller bounds both.
      gateway.timeout(request, 0)
      try {
        if (path === '/v1/workers') return await start(request)
        const match = /^\/v1\/workers\/([a-f0-9-]{36})\/(stop|kill)$/.exec(path)
        if (!match) return publicError(404, 'NOT_FOUND')
        const body = await readControlBody(request)
        if ('status' in body) return publicError(body.status, 'INVALID_STOP')
        const { timeoutMs } = body.value
        if (timeoutMs !== undefined && !integer(timeoutMs, 1)) return publicError(400, 'INVALID_STOP')
        return await stopWorker(match[1]!, timeoutMs as number | undefined, match[2] === 'kill')
      } finally { gateway.timeout(request, clientIdleSeconds) }
    },
    error() { return publicError(500, 'INTERNAL_ERROR') },
  })

  const interval = config.heartbeatMs ?? 1000
  let sequence = 0
  /** The controller's `heartbeatTimeoutMs`, once it has told us. */
  let limit: number | undefined
  let connected: boolean | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const control = (path: string, body: unknown, timeoutMs: number, signal?: AbortSignal) =>
    postJson(new URL(path, config.controller.url), body, { ca: controllerCa, token, timeoutMs, ...(signal ? { signal } : {}) })
  const connection = (state: boolean, reason?: string) => {
    if (connected === state || stopping) return
    connected = state
    report(state ? 'info' : 'error', state ? 'controller_connected' : 'controller_unavailable', reason ? { reason } : {})
  }
  const beat = async () => {
    const body: Heartbeat = { instance, id: config.id, url: config.advertise, project: config.project, environment: config.environment ?? 'development',
      maxReplicas, compatibility, generation, sequence: sequence++,
      workers: [...workers.entries()].map(([id, item]) => ({ id, context: item.context, release: item.release, pid: item.worker.pid, ready: !item.worker.exited })) }
    try {
      const response = await control('/v1/nodes/heartbeat', body, limit ?? 5000, abort.signal)
      const answer = (response.body ?? {}) as { stop?: unknown; error?: unknown; heartbeatTimeoutMs?: unknown }
      if (integer(answer.heartbeatTimeoutMs, 1)) limit = answer.heartbeatTimeoutMs as number
      connection(response.status === 200, response.status === 200 ? undefined : typeof answer.error === 'string' ? answer.error : `HTTP_${response.status}`)
      // Replicas the controller no longer counts (replaced during a partition, or from a previous controller) must not serve.
      if (Array.isArray(answer.stop)) for (const id of answer.stop) if (typeof id === 'string' && workers.get(id)?.worker.draining === false) void stopWorker(id)
    } catch (error) { connection(false, error instanceof Error ? error.message : 'unknown') } // Keep serving and retry.
  }
  /**
   * A heartbeat that has no answer after a quarter of the controller's timeout is left running, and the next one goes out on
   * a new connection. So a hung connection or a slow controller does not silence this node, and at most a few overlap.
   */
  const heartbeats = async () => {
    const quarter = () => Math.max(10, Math.floor((limit ?? 5000) / 4))
    await Promise.race([beat(), Bun.sleep(quarter())])
    if (!stopping) timer = setTimeout(heartbeats, Math.min(interval, quarter()))
  }
  void heartbeats()

  let stopPromise: Promise<void> | undefined
  return {
    url: new URL(server.url),
    stop() {
      return stopPromise ??= (async () => {
        stopping = true
        clearTimeout(timer)
        abort.abort()
        cache.cancel()
        // Leave first: the gateway sends new requests elsewhere while the replicas here finish the running ones.
        await control('/v1/nodes/leave', { id: config.id, instance }, 2000).catch(() => { /* the controller is down; heartbeat expiry covers it */ })
        for (const relay of relays) relay.goAway()
        await Promise.allSettled([...startups, ...[...workers.keys()].map(id => stopWorker(id))])
        server.stop(false).catch(() => {})
        await server.stop(true)
        await services.stop(true)
      })()
    },
  }
}
