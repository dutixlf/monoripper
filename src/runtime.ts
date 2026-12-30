import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { MonoripperError, type AppDefinition, type ReleaseServeOptions, type RuntimeOptions, type ServeOptions } from './definitions'
import { forwardingHeaders, publicError } from './http'
import { clientIdleSeconds, defaultStreamIdleTimeoutMs, proxy, type ClientConnection } from './proxy'
import { validPath, validateApp } from './ownership'
import { assertKeys, trustedProxyList, validateRuntimeConfig } from './config'
import { clientAddress, isTrustedPeer, stripForwarding } from './client-ip'
import { GatewayMetrics } from './metrics'
import { WorkerPool } from './worker-pool'
import { websocketLimits } from './process-worker'
import { connectWebSocket, type WebSocketRelay } from './websocket'
import { claimsHeader, newTraceId, parseClaims, traceFrom, traceRule } from './request-context'
import { StateStore } from './state-store'
import { Controller, type ControllerSource } from './controller'
import { Cluster } from './cluster'
import { ReleaseCache } from './release-cache'
import { inspectRelease } from './release'
import { validDigest } from './archive'
import { registryBase, validToken, type RegistryEndpoint } from './registry-client'
import { bypassProxyForLoopback } from './loopback'
import { assertCanStartWorkers } from './embedded'
import type { AutoscalePolicy, ControlStatus, Operation, SetAutoscaleRequest, SetContextRequest, WorkerStatus } from './control-types'

export interface Runtime {
  readonly url: URL
  readonly controlAddress?: string
  readonly adminUrl?: URL
  /** HTTPS endpoint node agents connect to, when `cluster` is configured. */
  readonly clusterUrl?: URL
  status(): WorkerStatus[]
  getStatus(): ControlStatus
  setContext(input: SetContextRequest): Promise<Operation>
  /** Enables (policy) or disables (no policy) autoscaling for one context; manual scaling is then rejected. */
  setAutoscale(input: SetAutoscaleRequest): Promise<{ context: string; policy?: AutoscalePolicy; revision: number }>
  getOperation(id: string): Operation
  waitOperation(id: string, timeoutMs?: number): Promise<Operation>
  stop(): Promise<void>
}
function resolveApp(app: AppDefinition, root: string): AppDefinition {
  return { ...app,
    contexts: Object.fromEntries(Object.entries(app.contexts).map(([name, context]) => [name, {
      ...context, entry: resolve(root, context.entry), root: context.root ? resolve(root, context.root) : undefined,
    }])),
    resources: Object.fromEntries(Object.entries(app.resources ?? {}).map(([name, resource]) => [name, { ...resource, entry: resolve(root, resource.entry) }])),
    tsconfig: app.tsconfig ? resolve(root, app.tsconfig) : undefined,
  }
}
/**
 * Closes the listener and every client connection. On Bun 1.3.13 a graceful stop() first would leave cut response bodies
 * open until their timeout, and without one the promise can stay pending after a WebSocket closed; the sockets are closed by then.
 */
async function closeGateway(server: Bun.Server<WebSocketRelay>): Promise<void> {
  await Promise.race([server.stop(true), Bun.sleep(200)])
  server.unref()
}
const hostRule = /^(?:[a-z0-9._~-]*|\[[0-9a-f:.]+\])(?::\d*)?$/i
interface Envelope { traceId: string; /** What is left of the caller's time, if it set a limit. */ deadlineMs?: number; caller?: string; claims?: Record<string, string>; client?: string }
type Bootstrap = { project: string; digest: string; archive?: Uint8Array }
/** `<project>@sha256:<hex>`, a `release.json` written by publish, or a release archive. */
async function bootstrapRelease(reference: string, root: string): Promise<Bootstrap> {
  const pinned = reference.match(/^([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})@(sha256:[a-f0-9]{64})$/)
  if (pinned) return { project: pinned[1]!, digest: pinned[2]! }
  const path = resolve(root, reference)
  if (path.endsWith('.json')) {
    const record = JSON.parse(await readFile(path, 'utf8')) as { project?: unknown; digest?: unknown }
    if (typeof record.project !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(record.project) || !validDigest(record.digest)) {
      throw new MonoripperError('INVALID_CONFIG', 'release.json needs project and digest')
    }
    return { project: record.project, digest: record.digest }
  }
  const archive = new Uint8Array(await readFile(path))
  const { manifest, digest } = inspectRelease(archive)
  return { project: manifest.project, digest, archive }
}

export async function serve(input: ServeOptions | ReleaseServeOptions): Promise<Runtime> {
  assertCanStartWorkers((input as RuntimeOptions | undefined)?.release !== undefined)
  let options = input as RuntimeOptions
  assertKeys(options, ['app', 'root', 'release', 'registry', 'capacity', 'cluster', 'services', 'autoscale', 'initial', 'http', 'lifecycle', 'env', 'onDiagnostic', 'control', 'dataDir', 'environment', 'recovery', 'startupSignal', 'admin', 'logging'], 'serve')
  validateRuntimeConfig(options)
  if ((options.app === undefined) === (options.release === undefined)) throw new MonoripperError('INVALID_CONFIG', 'Set exactly one of app (source mode) and release (release mode)')
  if (options.app !== undefined) validateApp(options.app)
  if (options.startupSignal !== undefined && !(options.startupSignal instanceof AbortSignal)) throw new MonoripperError('INVALID_CONFIG', 'startupSignal must be an AbortSignal')
  const assertStarting = () => { if (options.startupSignal?.aborted) throw new MonoripperError('SHUTTING_DOWN', 'Runtime startup cancelled') }
  assertStarting()
  if (options.root !== undefined && typeof options.root !== 'string') throw new MonoripperError('INVALID_CONFIG', 'root must be a path')
  if (options.onDiagnostic !== undefined && typeof options.onDiagnostic !== 'function') throw new MonoripperError('INVALID_CONFIG', 'onDiagnostic must be a function')
  options = { ...options, ...(options.app ? { app: structuredClone(options.app) } : {}), initial: structuredClone(options.initial),
    ...(options.registry ? { registry: { ...options.registry } } : {}), ...(options.capacity ? { capacity: { ...options.capacity } } : {}),
    ...(options.cluster ? { cluster: { ...options.cluster, tls: { ...options.cluster.tls } } } : {}),
    ...(options.services ? { services: { ...options.services, ...(options.services.claims ? { claims: [...options.services.claims] } : {}) } } : {}),
    ...(options.autoscale ? { autoscale: { ...options.autoscale } } : {}),
    http: { ...options.http, ...(options.http?.trustedProxies ? { trustedProxies: [...options.http.trustedProxies] } : {}),
      ...(options.http?.websocket ? { websocket: { ...options.http.websocket } } : {}) },
    lifecycle: { ...options.lifecycle }, recovery: { ...options.recovery },
    ...(options.control ? { control: { ...options.control, ...(options.control.tls ? { tls: { ...options.control.tls } } : {}) } } : {}), env: { ...options.env },
    ...(options.admin ? { admin: { ...options.admin } } : {}), ...(options.logging ? { logging: { ...options.logging } } : {}) }
  bypassProxyForLoopback()
  const trusted = options.http?.trustedProxies ? trustedProxyList(options.http.trustedProxies) : undefined
  const root = resolve(options.root ?? process.cwd())
  options.root = root
  const environment = options.environment ?? 'development'
  const token = options.control ? process.env[options.control.tokenEnv] : undefined
  if (options.control && (!token || !/^[\x21-\x7e]{32,512}$/.test(token))) throw new MonoripperError('INVALID_CONFIG', 'Control requires a 32–512 byte printable ASCII credential without whitespace in its configured environment variable')
  const initial = Object.fromEntries(Object.entries(options.initial).map(([name, value]) => [name, value.replicas]))
  let source: ControllerSource
  let store: StateStore
  if (options.app) {
    const app = resolveApp(options.app, root)
    for (const name of Object.keys(options.initial)) if (!Object.hasOwn(app.contexts, name)) throw new MonoripperError('INVALID_CONFIG', `Unknown initial context: ${name}`)
    const dataDir = options.dataDir ?? (options.control ? `.monoripper/${app.project}/${environment}` : undefined)
    source = { kind: 'source', app, root }
    store = await StateStore.open({ project: app.project, environment, directory: dataDir ? resolve(root, dataDir) : undefined, contexts: Object.keys(app.contexts), initial })
  } else {
    let registry: RegistryEndpoint | undefined
    if (options.registry) {
      registryBase(options.registry.url)
      const credential = process.env[options.registry.tokenEnv]
      if (!validToken(credential)) throw new MonoripperError('INVALID_CONFIG', 'Registry read credential must be 32–512 printable ASCII characters in its configured environment variable')
      registry = { url: options.registry.url, token: credential, ...(options.registry.caFile ? { ca: await readFile(resolve(root, options.registry.caFile), 'utf8') } : {}) }
    }
    const bootstrap = await bootstrapRelease(options.release!, root)
    // Release mode always persists: the cache and deployed digests must survive restarts.
    const directory = resolve(root, options.dataDir ?? `.monoripper/${bootstrap.project}/${environment}`)
    const cache = await ReleaseCache.open(join(directory, 'releases'), registry)
    const cancelDownload = () => cache.cancel() // Bootstrap only; the controller cancels later downloads when it closes.
    options.startupSignal?.addEventListener('abort', cancelDownload, { once: true })
    if (options.startupSignal?.aborted) cache.cancel()
    const fresh = !existsSync(join(directory, 'state.json'))
    let initialReleases: Record<string, string> = {}
    if (fresh) {
      const loaded = bootstrap.archive ? await cache.importArchive(bootstrap.archive, bootstrap.project) : await cache.ensure(bootstrap.project, bootstrap.digest)
      for (const name of Object.keys(options.initial)) if (!Object.hasOwn(loaded.manifest.contexts, name)) throw new MonoripperError('INVALID_CONFIG', `Unknown initial context: ${name}`)
      initialReleases = Object.fromEntries(Object.keys(loaded.manifest.contexts).map(name => [name, loaded.digest]))
    } else if (bootstrap.archive) await cache.importArchive(bootstrap.archive, bootstrap.project) // Keeps a bundled bootstrap usable offline.
    source = { kind: 'release', cache, workRoot: join(directory, 'work') }
    options.startupSignal?.removeEventListener('abort', cancelDownload)
    store = await StateStore.open({ project: bootstrap.project, environment, directory, initial, initialReleases })
  }
  let controller: Controller
  let cluster: Cluster | undefined
  if (options.cluster) {
    if (source.kind !== 'release') { await store.close(); throw new MonoripperError('INVALID_CONFIG', 'cluster requires release mode') }
    const credential = process.env[options.cluster.tokenEnv]
    if (!validToken(credential)) { await store.close(); throw new MonoripperError('INVALID_CONFIG', 'The cluster credential must be 32–512 printable ASCII characters') }
    const state = store.current
    try {
      cluster = new Cluster({ ...options.cluster, caFile: resolve(root, options.cluster.caFile),
        tls: { certFile: resolve(root, options.cluster.tls.certFile), keyFile: resolve(root, options.cluster.tls.keyFile) } },
        credential, { project: state.project, environment: state.environment },
        (request, caller, client) => route(request, undefined, servicesEnvelope(request, caller), client).then(response => response ?? publicError(501, 'UPGRADE_NOT_SUPPORTED')),
        () => controller.capacityChanged(), options.http?.maxRequestBodyBytes)
    } catch (error) { await store.close(); throw error } // For example an unreadable CA file: release the state lock.
  }
  const pool = new WorkerPool(options, context => controller.unexpectedExit(context), options.capacity?.maxReplicas ?? 64, cluster)
  controller = new Controller(store, pool, options, source)
  if (cluster) controller.cluster = cluster
  let server: Bun.Server<WebSocketRelay> | undefined
  let control: { address: string; close(): void } | undefined
  let admin: ReturnType<typeof Bun.serve> | undefined
  const metrics = new GatewayMetrics()
  let stopping = false
  let stopPromise: Promise<void> | undefined
  const requestTimeout = options.lifecycle?.requestTimeoutMs ?? 30_000
  const streamIdleTimeout = options.lifecycle?.streamIdleTimeoutMs ?? defaultStreamIdleTimeoutMs
  const maxRequestBytes = options.http?.maxRequestBodyBytes ?? 16 * 1024 * 1024
  const shutdownTimeout = options.lifecycle?.shutdownTimeoutMs ?? 10_000
  // Well inside the drain deadline, so an unanswered close cannot turn a drain into SHUTDOWN_TIMEOUT.
  const closeTimeout = Math.max(1, Math.min(Math.floor(shutdownTimeout / 2), 1000))
  const limits = websocketLimits(options)
  const relays = new Set<WebSocketRelay>()
  let handshakes = 0
  const allowedClaims = options.services?.claims ?? []
  /**
   * Routes one request to a ready replica of its owning context. Public ingress passes a fresh envelope;
   * services.fetch passes the caller's validated trace, remaining deadline, identity and claims.
   */
  async function route(request: Request, peer: string | undefined, envelope: Envelope, client: ClientConnection, gateway?: Bun.Server<WebSocketRelay>): Promise<Response | undefined> {
    const started = performance.now()
    let context = '' // Unowned requests have no context label value.
    const reject = (status: number, code: string) => { metrics.gatewayError(context, code); return publicError(status, code) }
    const response = await (async (): Promise<Response | undefined> => {
      if (stopping) return reject(503, 'SHUTTING_DOWN')
      const upgrade = request.headers.get('upgrade')
      const websocket = upgrade?.trim().toLowerCase() === 'websocket'
      if (upgrade !== null && (!websocket || !gateway)) return reject(501, 'UPGRADE_NOT_SUPPORTED')
      // Bun 1.3.13 builds request.url from the raw Host header, so a Host such as `x/admin?` would replace the path.
      if (!hostRule.test(request.headers.get('host') ?? '')) return reject(400, 'INVALID_HOST')
      // Bun gives us only the request target when an HTTP/1.0 client omits Host.
      const target = request.url
      const url = URL.parse(target.startsWith('/') ? 'http://localhost' + target : target)
      if (!url) return reject(400, 'INVALID_HOST')
      if (!validPath(url.pathname)) return reject(400, 'INVALID_PATH')
      const method = websocket ? 'GET' : request.method
      const owner = controller.owner(method, url.pathname)
      if (!owner) return reject(404, 'NOT_FOUND')
      context = owner
      if (websocket && (request.method !== 'GET' || request.headers.get('sec-websocket-version') !== '13' || !request.headers.get('sec-websocket-key'))) {
        return reject(400, 'INVALID_UPGRADE')
      }
      if (websocket && relays.size + handshakes >= limits.maxConnections) return reject(503, 'WEBSOCKET_LIMIT')
      const worker = pool.pick(owner)
      if (!worker) return reject(503, 'CONTEXT_UNAVAILABLE')
      const { endpoint } = worker
      const headers = forwardingHeaders(request.headers, true)
      if (!isTrustedPeer(trusted, peer)) stripForwarding(headers)
      const address = envelope.client ?? clientAddress(trusted, peer, request.headers)
      if (address) headers.set('x-monoripper-client-ip', address)
      const limit = controller.requestTimeout(owner, method, url.pathname) ?? requestTimeout
      const budget = Math.max(1, Math.min(envelope.deadlineMs ?? limit, limit))
      headers.set('x-monoripper-trace-id', envelope.traceId)
      headers.set('x-monoripper-request-id', crypto.randomUUID())
      headers.set('x-monoripper-deadline-ms', String(budget))
      if (envelope.caller) headers.set('x-monoripper-caller', envelope.caller)
      if (envelope.claims && Object.keys(envelope.claims).length) headers.set('x-monoripper-claims', claimsHeader(envelope.claims))
      for (const [name, value] of Object.entries(endpoint.headers)) headers.set(name, value)
      if (websocket) {
        const deadline = AbortSignal.timeout(budget)
        client.timeout(0)
        handshakes++
        worker.inFlight++
        worker.waiting++
        let answer = 500
        try {
          const result = await connectWebSocket({ port: endpoint.port, hostname: endpoint.hostname, ...(endpoint.tls ? { tls: endpoint.tls } : {}),
            target: url.pathname + url.search, headers,
            signal: AbortSignal.any([request.signal, deadline]), maxMessageBytes: limits.maxMessageBytes, maxBufferedBytes: limits.maxBufferedBytes,
            closeTimeoutMs: closeTimeout, idleTimeoutMs: limits.idleTimeoutSeconds * 1000 })
          answer = 'relay' in result ? 101 : result.status
          if (!('relay' in result)) return result.status < 200 ? reject(502, 'UPSTREAM_ERROR') : new Response(result.body, { status: result.status, headers: result.headers })
          const { relay } = result
          if (stopping || worker.draining || worker.exited) { relay.abort(); return reject(503, stopping ? 'SHUTTING_DOWN' : 'CONTEXT_UNAVAILABLE') }
          // Bun runs open() inside upgrade(), and the relay can finish there; register first so onDone always unregisters.
          relays.add(relay); worker.sockets.add(relay)
          relay.onDone = reason => { relays.delete(relay); worker.sockets.delete(relay); metrics.websocketClosed(owner, reason) }
          let upgraded = false
          try { upgraded = gateway!.upgrade(request, { data: relay, headers: result.headers }) } catch { /* treated as not upgraded */ }
          if (!upgraded) { relays.delete(relay); worker.sockets.delete(relay); relay.abort(); return reject(400, 'INVALID_UPGRADE') }
          metrics.websocketOpened(owner)
          return undefined
        } catch {
          return reject(deadline.aborted ? 504 : 502, deadline.aborted ? 'DEADLINE_EXCEEDED' : 'UPSTREAM_ERROR')
        } finally { handshakes--; worker.inFlight--; pool.answered(worker, answer); client.timeout(clientIdleSeconds) }
      }
      worker.waiting++
      let answer = 500
      try {
        const result = await proxy({ worker, client, timeoutMs: budget, idleTimeoutMs: streamIdleTimeout, maxRequestBytes, onCut: reason => metrics.bodyCut(owner, reason),
          request: { method: request.method, target: url.pathname + url.search, headers, body: request.method === 'GET' || request.method === 'HEAD' ? null : request.body } })
        answer = result.status
        return result instanceof Response ? result : reject(result.status, result.code)
      } finally { pool.answered(worker, answer) }
    })()
    metrics.observe(context, request.method, response?.status ?? 101, (performance.now() - started) / 1000)
    return response
  }
  const connection = (server: { timeout(request: Request, seconds: number): void }, request: Request): ClientConnection =>
    ({ signal: request.signal, timeout: seconds => server.timeout(request, seconds) })
  /** Envelope of a services.fetch call, after the caller's credential was verified. */
  const servicesEnvelope = (request: Request, caller: { context: string }): Envelope => {
    const trace = request.headers.get('x-monoripper-trace-id') ?? ''
    const remaining = Number(request.headers.get('x-monoripper-deadline-ms'))
    return { traceId: traceRule.test(trace) ? trace : newTraceId(), ...(Number.isSafeInteger(remaining) && remaining > 0 ? { deadlineMs: remaining } : {}),
      caller: caller.context, claims: parseClaims(request.headers.get('x-monoripper-claims'), allowedClaims) }
  }
  // Loopback listener for services.fetch from this process's workers; each worker authenticates with its own credential.
  const services = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: clientIdleSeconds, development: false, maxRequestBodySize: maxRequestBytes,
    fetch(request, server) {
      const caller = pool.byServicesToken(request.headers.get('x-monoripper-services-token') ?? '')
      if (!caller) return publicError(401, 'UNAUTHENTICATED')
      return route(request, undefined, servicesEnvelope(request, caller), connection(server, request)).then(response => response ?? publicError(501, 'UPGRADE_NOT_SUPPORTED'))
    },
    error() { return publicError(500, 'INTERNAL_ERROR') } })
  controller.servicesUrl = services.url.href
  const cancelStartup = () => controller.beginClose()
  options.startupSignal?.addEventListener('abort', cancelStartup, { once: true })
  try {
    assertStarting()
    cluster?.start()
    await controller.initialize()
    controller.autoscaler.start()
    assertStarting()
    server = Bun.serve<WebSocketRelay>({
      hostname: options.http?.host ?? '127.0.0.1', port: options.http?.port ?? 3000,
      maxRequestBodySize: maxRequestBytes, idleTimeout: clientIdleSeconds, development: false,
      websocket: {
        // The relay enforces maxMessageBytes with a clean 1009; Bun's own ceiling (abrupt 1006) is a backstop.
        maxPayloadLength: Math.min(limits.maxMessageBytes * 2, 0x7fffffff), idleTimeout: limits.idleTimeoutSeconds, sendPings: true, perMessageDeflate: false,
        // The relay pauses the replica on the first backpressured send; this limit is only a backstop.
        backpressureLimit: limits.maxBufferedBytes, closeOnBackpressureLimit: true,
        open(ws) { ws.data.attach(ws) },
        message(ws, message) { ws.data.fromClient(message) },
        close(ws, code, reason) { ws.data.clientClosed(code, reason) },
        drain(ws) { ws.data.clientDrained() },
      },
      fetch: (request, gateway) => route(request, gateway.requestIP(request)?.address, { traceId: traceFrom(request.headers) }, connection(gateway, request), gateway),
      error() { return publicError(500, 'INTERNAL_ERROR') },
    })
    if (options.control) {
      const { startControlServer } = await import('./grpc-server')
      control = await startControlServer(controller, options.control, token!)
    }
    if (options.admin) {
      const readiness = () => {
        const state = controller.status()
        const waiting = state.contexts.filter(c => c.desiredReplicas > 0 && c.readyReplicas === 0).map(c => c.name)
        return { ready: !stopping && controller.store.healthy && !waiting.length, waiting, state }
      }
      admin = Bun.serve({
        hostname: options.admin.host ?? '127.0.0.1', port: options.admin.port ?? 0, idleTimeout: 30,
        async fetch(request) {
          if (request.method !== 'GET' && request.method !== 'HEAD') return publicError(405, 'METHOD_NOT_ALLOWED')
          const path = new URL(request.url).pathname
          if (path === '/-/healthz') return stopping ? publicError(503, 'SHUTTING_DOWN') : Response.json({ status: 'ok' })
          if (path === '/-/readyz') {
            const { ready, waiting } = readiness()
            return ready ? Response.json({ status: 'ready' }) : Response.json({ status: 'not_ready', contexts: waiting, ...(controller.store.healthy ? {} : { storage: 'unavailable' }) }, { status: 503 })
          }
          if (path === '/-/metrics') {
            const { ready, state } = readiness()
            const text = await metrics.render({ project: state.project, environment: state.environment, ready,
              contexts: state.contexts.map(c => ({ ...c, inFlight: pool.inFlight(c.name), websockets: pool.sockets(c.name) })) }, stopping ? [] : pool.targets())
            return new Response(text, { headers: { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' } })
          }
          return publicError(404, 'NOT_FOUND')
        },
        error() { return publicError(500, 'INTERNAL_ERROR') },
      })
    }
    assertStarting()
    const gateway = server
    const adminServer = admin
    return {
      url: new URL(gateway.url), ...(control ? { controlAddress: control.address } : {}), ...(adminServer ? { adminUrl: new URL(adminServer.url) } : {}),
      ...(cluster?.url ? { clusterUrl: cluster.url } : {}),
      status: () => pool.status(), getStatus: () => controller.status(), setContext: input => controller.set(input), setAutoscale: input => controller.setAutoscale(input), getOperation: id => controller.operation(id),
      async waitOperation(id, timeoutMs = 30_000) {
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 0x7fffffff) throw new MonoripperError('INVALID_ARGUMENT', 'Invalid operation wait timeout')
        const deadline = performance.now() + timeoutMs
        while (true) {
          const operation = controller.operation(id)
          if (operation.phase === 'succeeded' || operation.phase === 'failed') return operation
          if (performance.now() >= deadline) throw new MonoripperError('DEADLINE_EXCEEDED', `Operation ${id} is still running; query it again`)
          await Bun.sleep(10)
        }
      },
      stop() {
        if (stopPromise) return stopPromise
        stopping = true; control?.close(); controller.beginClose()
        for (const relay of relays) relay.goAway()
        stopPromise = (async () => {
          // New requests get 503 while replicas drain.
          try { await controller.close() } finally { await closeGateway(gateway); await adminServer?.stop(true); await services.stop(true); await cluster?.stop() }
        })()
        return stopPromise
      },
    }
  } catch (error) {
    control?.close()
    for (const relay of relays) relay.goAway()
    await admin?.stop(true)
    await services.stop(true)
    await cluster?.stop()
    if (server) await closeGateway(server)
    try { await controller.close() } catch (cleanupError) {
      if (error instanceof MonoripperError && error.code === 'SHUTTING_DOWN') throw cleanupError
      // Preserve startup failure; close always releases its writer lock.
    }
    throw error
  } finally { options.startupSignal?.removeEventListener('abort', cancelStartup) }
}
