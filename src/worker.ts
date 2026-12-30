import type { AnyElysia } from 'elysia'
import { pathToFileURL } from 'node:url'
import type { AppDefinition, BunServeHandlers, BunServed, ContextDefinition, ContextInput, Ownership, ResourceDefinition } from './definitions'
import { embeddedApp } from './embedded'
import { ownsRoute } from './ownership'

export interface WorkerSpec {
  context: string
  app: AppDefinition
  token: string
  maxRequestBodyBytes: number
  shutdownTimeoutMs?: number
  websocket: { maxMessageBytes: number; idleTimeoutSeconds: number; maxBufferedBytes: number }
}
interface Listener { server: Bun.Server<unknown>; close(): Promise<unknown> }

let listener: Listener | undefined
let context: ContextDefinition | undefined
const resources: { definition: ResourceDefinition<unknown>; value: unknown }[] = []
let stopHooks: (() => unknown)[] = []
let stopping = false
let started = false
let disconnectTimeoutMs = 10_000
/** Time the parent leaves for the whole stop. */
let stopTimeoutMs = 10_000
let stopPromise: Promise<void> | undefined
const lifetime = new AbortController()
const send = (message: object) => { if (process.connected) process.send?.(message) }
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error)

async function cleanup(): Promise<void> {
  if (stopPromise) return stopPromise
  stopping = true
  lifetime.abort()
  stopPromise = (async () => {
    const errors: unknown[] = []
    const attempt = async (action: () => unknown) => { try { await action() } catch (error) { errors.push(error) } }
    if (listener) await attempt(() => closeListener(listener!))
    for (const hook of stopHooks) await attempt(hook)
    if (context?.stop) await attempt(() => context!.stop!())
    for (const item of resources.toReversed()) if (item.definition.stop) await attempt(() => item.definition.stop!(item.value))
    if (errors.length) throw new AggregateError(errors, errors.map(messageOf).join('; '))
  })()
  return stopPromise
}

/**
 * Bun 1.3.13 never settles a graceful stop() after a WebSocket upgrade, and a server-initiated close leaves the
 * socket counted as pending so a forced stop can hang. Stop listening, let running handlers finish, then force.
 */
async function closeListener({ server, close }: Listener): Promise<void> {
  server.stop(false).catch(() => {})
  // A handler that never returns must leave time for stop hooks and resources.
  const deadline = performance.now() + stopTimeoutMs - Math.min(stopTimeoutMs / 2, 1000)
  while (server.pendingRequests > 0 && performance.now() < deadline) await Bun.sleep(10)
  await Promise.race([close(), Bun.sleep(100)]) // The listener is already closed if this stays pending.
}

/** Runtime requests answered before application code; anything without the internal credential is refused. */
function guard(request: Request, token: string): Response | Promise<Response> | undefined {
  if (request.headers.get('x-monoripper-token') !== token) return new Response('Forbidden', { status: 403 })
  if (request.headers.get('x-monoripper-metrics') === '1') return metricsResponse()
  if (stopping) return new Response('Draining', { status: 503 })
  if (request.headers.get('x-monoripper-probe') === '1') return new Response(null, { status: 204 })
  // Anchor the hop's time budget before application code runs, even if it reads the envelope much later.
  // An upgraded socket outlives its handshake, so each call from it gets a full budget.
  if (!request.headers.has('upgrade')) request.headers.set('x-monoripper-received-ms', String(Date.now()))
}

function unhandled(error: unknown): Response {
  send({ type: 'diagnostic', code: 'UNHANDLED_APPLICATION_ERROR', message: messageOf(error) })
  return Response.json({ error: 'INTERNAL_ERROR' }, { status: 500 })
}

// A socket whose sends outrun the gateway beyond maxBufferedBytes closes instead of growing without bound or dropping messages.
const socketLimits = (spec: WorkerSpec) => ({ maxPayloadLength: spec.websocket.maxMessageBytes, idleTimeout: spec.websocket.idleTimeoutSeconds,
  perMessageDeflate: false, backpressureLimit: spec.websocket.maxBufferedBytes, closeOnBackpressureLimit: true })

async function start(spec: WorkerSpec): Promise<void> {
  disconnectTimeoutMs = stopTimeoutMs = spec.shutdownTimeoutMs ?? 10_000
  const declaration = spec.app.contexts[spec.context]!
  const values = new Map<string, unknown>()
  for (const name of declaration.resources ?? []) {
    const descriptor = spec.app.resources![name]!
    if (!descriptor.contexts.includes(spec.context)) throw new Error(`Resource not allowed: ${name}`)
    const definition = (await (embeddedApp()?.resources[name] ?? (() => import(pathToFileURL(descriptor.entry).href)))()).default as ResourceDefinition<unknown>
    if (typeof definition?.start !== 'function' || (definition.stop !== undefined && typeof definition.stop !== 'function')) {
      throw new Error(`Resource ${name} must export valid start/stop functions as default`)
    }
    const value = await definition.start({ env: process.env, context: spec.context })
    resources.push({ definition, value })
    values.set(name, value)
  }
  context = (await (embeddedApp()?.contexts[spec.context] ?? (() => import(pathToFileURL(declaration.entry).href)))()).default as ContextDefinition
  if (typeof context?.create !== 'function' || (context.stop !== undefined && typeof context.stop !== 'function')
    || (context.metrics !== undefined && typeof context.metrics !== 'function')) {
    throw new Error('Context must export valid create/stop/metrics functions as default')
  }
  const elysia = await loadElysia()
  const base: AnyElysia | undefined = elysia && new elysia.Elysia().onRequest(({ request }) => guard(request, spec.token))
  const marker = Object.freeze({}) as BunServed
  let handlers: BunServeHandlers<unknown, string> | undefined
  const input: ContextInput = {
    get app(): AnyElysia {
      if (!base) throw new Error('create({ app }) needs the elysia package; install it or return serve({ ... })')
      return base
    },
    serve(options) {
      if (handlers) throw new Error('serve() may be called once per context')
      handlers = options as BunServeHandlers<unknown, string>
      return marker
    },
    signal: lifetime.signal,
    resources: { get<T>(name: string): T {
      if (!values.has(name)) throw new Error(`Resource not initialized: ${name}`)
      return values.get(name) as T
    } },
  }
  const created = await context.create(input)
  let port: number
  if (created === marker) port = startServe(spec, declaration.owns, handlers!)
  else if (base && created === base && !handlers) port = await startElysia(spec, declaration.owns, base)
  else throw new Error('Context must return the provided app or the result of serve(); compose Elysia plugins with app.use()')
  if (stopping) throw new Error('Stopped during startup')
  send({ type: 'ready', token: spec.token, port, pid: process.pid })
}

/** Elysia is an optional peer; contexts that only call serve() run without it. */
async function loadElysia(): Promise<typeof import('elysia') | undefined> {
  const embedded = embeddedApp()
  if (embedded) { if (!embedded.elysia) return undefined }
  else try { Bun.resolveSync('elysia', import.meta.dir) } catch { return undefined }
  return import('elysia')
}

async function startElysia(spec: WorkerSpec, owns: Ownership[], app: AnyElysia): Promise<number> {
  if (app.server) throw new Error('Context must not call listen(); Monoripper owns the server')
  await app.modules
  const fallback: NonNullable<AnyElysia['event']['error']>[number] = { fn: ({ code, error }) => {
    if (code === 'NOT_FOUND' || code === 'VALIDATION' || code === 'PARSE' || code === 'INVALID_COOKIE_SIGNATURE') return
    return unhandled(error)
  } }
  for (const route of app.routes) {
    // Elysia registers .ws() routes as WS; the gateway matches their upgrade requests as GET.
    if (route.method === '$INTERNALWS' || !ownsRoute(owns, route.method === 'WS' ? 'GET' : route.method, route.path)) {
      throw new Error(`Route outside ownership or unsupported: ${route.method} ${route.path}`)
    }
    route.hooks.error ??= []
    if (!route.hooks.error.includes(fallback)) route.hooks.error.push(fallback)
  }
  app.event.error ??= []
  if (!app.event.error.includes(fallback)) app.event.error.push(fallback)
  // Elysia 1.4 invokes these hooks without awaiting them. The pinned adapter takes
  // ownership so async startup failures and cleanup finish before ready/exit.
  const startHooks = [...(app.event.start ?? [])]
  stopHooks = (app.event.stop ?? []).map(hook => () => hook.fn(app))
  app.event.start = []
  app.event.stop = []
  // Limits only: Elysia merges its own .ws() dispatch handlers into this object.
  app.listen({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, maxRequestBodySize: spec.maxRequestBodyBytes, websocket: socketLimits(spec) as Bun.WebSocketHandler<unknown> })
  listener = { server: app.server!, close: () => app.stop(true) }
  for (const hook of startHooks) await hook.fn(app)
  return app.server!.port!
}

type Respond = (this: Bun.Server<unknown>, request: Request, server: Bun.Server<unknown>) => unknown
const methods = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'])
const listenerKeys = new Set(['routes', 'fetch', 'websocket', 'error'])

function startServe(spec: WorkerSpec, owns: Ownership[], handlers: BunServeHandlers<unknown, string>): number {
  if (!handlers || typeof handlers !== 'object') throw new Error('serve() takes Bun.serve options')
  for (const key of Object.keys(handlers)) if (!listenerKeys.has(key)) throw new Error(`serve() must not set ${key}; Monoripper owns the listener`)
  const { routes, fetch, websocket, error } = handlers
  if ((routes !== undefined && (!routes || typeof routes !== 'object')) || (fetch !== undefined && typeof fetch !== 'function')
    || (error !== undefined && typeof error !== 'function') || (websocket !== undefined && (!websocket || typeof websocket !== 'object'))) {
    throw new Error('serve() got invalid routes, fetch, websocket or error')
  }
  if (!routes && !fetch) throw new Error('serve() needs routes or fetch')
  const guarded = (respond: Respond) => function (this: Bun.Server<unknown>, request: Request, server: Bun.Server<unknown>) {
    return guard(request, spec.token) ?? respond.call(server, request, server)
  }
  const handler = (path: string, method: string, value: unknown): Respond => {
    if (!ownsRoute(owns, method, path)) throw new Error(`Route outside ownership or unsupported: ${method} ${path}`)
    if (typeof value === 'function') return guarded(value as Respond)
    // Static routes still pass the guard, so they become handlers instead of Bun's cached responses.
    if (value instanceof Response) return guarded(() => value.clone())
    if (value instanceof Blob) return guarded(() => new Response(value))
    throw new Error(`Route outside ownership or unsupported: ${method} ${path}`)
  }
  const table: Record<string, unknown> = {}
  for (const [path, value] of Object.entries(routes ?? {})) {
    if (value === false) table[path] = false
    else if (typeof value === 'function' || value instanceof Response || value instanceof Blob) table[path] = handler(path, 'ALL', value)
    else if (value && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length && Object.keys(value).every(method => methods.has(method))) {
      table[path] = Object.fromEntries(Object.entries(value).map(([method, item]) => [method, handler(path, method, item)]))
    } else throw new Error(`Route outside ownership or unsupported: ALL ${path}`)
  }
  const server = Bun.serve({
    // The gateway owns every timeout; Bun's 10 s default would cut slow handlers and close pooled connections.
    hostname: '127.0.0.1', port: 0, idleTimeout: 0, development: false, maxRequestBodySize: spec.maxRequestBodyBytes,
    routes: table, fetch: guarded(fetch ?? (() => new Response('Not Found', { status: 404 }))),
    async error(this: Bun.Server<unknown>, failure: Bun.ErrorLike) {
      if (error) {
        try {
          const response = await error.call(this, failure)
          if (response instanceof Response) return response
        } catch (handlerError) { return unhandled(handlerError) }
      }
      return unhandled(failure)
    },
    ...(websocket ? { websocket: { ...websocket, ...socketLimits(spec) } } : {}),
  } as Bun.Serve.Options<unknown>)
  listener = { server, close: () => server.stop(true) }
  return server.port!
}

async function metricsResponse(): Promise<Response> {
  if (!context?.metrics) return new Response(null, { status: 204 })
  try {
    return new Response(await context.metrics(), { headers: { 'content-type': 'text/plain; version=0.0.4' } })
  } catch (error) {
    send({ type: 'diagnostic', code: 'METRICS_FAILED', message: messageOf(error) })
    return new Response(null, { status: 500 })
  }
}

async function stopAndExit(): Promise<void> {
  try {
    await cleanup()
    process.exit(0)
  } catch (error) {
    send({ type: 'failed', message: messageOf(error) })
    process.exit(1)
  }
}

process.on('message', async (message: unknown) => {
  if (!message || typeof message !== 'object' || !('type' in message)) return
  if (message.type === 'ping') { send({ type: 'pong' }); return }
  if (message.type === 'stop') {
    if ('timeoutMs' in message && typeof message.timeoutMs === 'number') stopTimeoutMs = message.timeoutMs
    await stopAndExit()
    return
  }
  if (message.type !== 'start' || started || stopping || !('spec' in message)) return
  started = true
  try {
    await start(message.spec as WorkerSpec)
  } catch (error) {
    const errors = [messageOf(error)]
    try { await cleanup() } catch (cleanupError) { errors.push(messageOf(cleanupError)) }
    send({ type: 'failed', message: errors.join('; ') })
    process.exit(1)
  }
})
process.on('disconnect', () => {
  // A dead parent cannot enforce its deadline; do not leave orphan workers stuck in cleanup.
  setTimeout(() => process.kill(process.pid, 'SIGKILL'), disconnectTimeoutMs).unref()
  void stopAndExit()
})
process.on('SIGTERM', () => { void stopAndExit() })
process.on('SIGINT', () => { void stopAndExit() })
