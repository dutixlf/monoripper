import { forwardingHeaders } from './http'
import type { ManagedWorker } from './process-worker'
import { Exchange, UpstreamFailure, type FailureCode, type UpstreamRequest } from './upstream'

export const defaultStreamIdleTimeoutMs = 300_000
/** Bun's timeout for client connections between requests. During a request the lifecycle limits apply instead. */
export const clientIdleSeconds = 30

/** Why a response body ended early: the client left, the replica died, no byte moved in time, or the replica drains. */
export type CutReason = 'client' | 'upstream_lost' | 'idle' | 'going_away'
export interface OpenStream { readonly startedAt: number; end(): void }
export interface ClientConnection {
  signal: AbortSignal
  /** Bun's `server.timeout()` for this request's connection; 0 disables it. */
  timeout(seconds: number): void
}
export interface ProxyOptions {
  worker: Pick<ManagedWorker, 'endpoint' | 'inFlight' | 'streams'>
  request: UpstreamRequest
  client: ClientConnection
  /** Bounds the time until response headers, including the upload the handler waits for. */
  timeoutMs: number
  /** Bounds silence of the response body; 0 disables it. */
  idleTimeoutMs: number
  maxRequestBytes: number
  onCut?(reason: CutReason): void
}
export type ProxyResult = Response | { status: number; code: FailureCode | 'DEADLINE_EXCEEDED' }

/**
 * Before 1.4.0 Bun ends the chunked body normally when a response stream errors, so a cut body would look complete.
 * There the connection is left to `server.timeout(request, 1)`, which closes it within about 4 s.
 * tests/compat/bun-http.test.ts holds the canary.
 */
const streamErrorsReachClient = Bun.semver.satisfies(Bun.version, '>=1.4.0')
const failureStatus = { UPSTREAM_ERROR: 502, CLIENT_CLOSED_REQUEST: 499, REQUEST_TOO_LARGE: 413, INVALID_REQUEST_BODY: 400 } as const

/** How long a drain lets open bodies finish before it ends them; the rest is left for the replica's cleanup. */
export const drainGraceMs = (shutdownTimeoutMs: number) => shutdownTimeoutMs - Math.min(shutdownTimeoutMs / 2, 2000)

/** Relays one HTTP request to a replica and holds its lease until the response body was handed over. */
export async function proxy(options: ProxyOptions): Promise<ProxyResult> {
  const { worker, client, request } = options
  worker.inFlight++
  let leased = true
  const release = () => { if (leased) { leased = false; worker.inFlight-- } }
  client.timeout(0)
  const exchange = new Exchange(worker.endpoint, request, options.maxRequestBytes)
  const left = () => exchange.fail('CLIENT_CLOSED_REQUEST')
  if (client.signal.aborted) left(); else client.signal.addEventListener('abort', left, { once: true })
  let late = false
  const timer = setTimeout(() => { late = true; exchange.fail('UPSTREAM_ERROR') }, options.timeoutMs)
  let head: Awaited<Exchange['head']>
  try { head = await exchange.head } catch (error) {
    release()
    client.timeout(clientIdleSeconds)
    if (late) return { status: 504, code: 'DEADLINE_EXCEEDED' }
    const code = error instanceof UpstreamFailure ? error.code : 'UPSTREAM_ERROR'
    return { status: failureStatus[code], code }
  } finally { clearTimeout(timer); client.signal.removeEventListener('abort', left) }

  const headers = forwardingHeaders(head.headers)
  const init = { status: head.status, statusText: head.statusText, headers }
  const bodiless = request.method === 'HEAD' || head.status === 204 || head.status === 304
  // Bun sends a length only for bodies it has in full, so keep one that arrived with the head whole. It would also
  // invent a content type for bytes without one.
  if (exchange.complete && (bodiless || headers.has('content-type') || head.headers.get('content-length') === '0')) {
    release()
    client.timeout(clientIdleSeconds)
    // A HEAD response without a length must not claim a length of 0.
    if (request.method === 'HEAD' && !headers.has('content-length')) return new Response(new ReadableStream({ pull(controller) { controller.close() } }, { highWaterMark: 0 }), init)
    const body = bodiless ? undefined : exchange.takeAll()
    return new Response(body?.length ? body : null, init)
  }
  return new Response(relayBody(exchange, options, release), init)
}

function relayBody(exchange: Exchange, { worker, client, idleTimeoutMs, onCut }: ProxyOptions, release: () => void): ReadableStream<Uint8Array> {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let timer: ReturnType<typeof setTimeout> | undefined
  let open = true
  let lastPull = performance.now()
  const stream: OpenStream = { startedAt: lastPull, end: () => cut('going_away') }
  const left = () => cut('client')
  const close = () => {
    open = false
    client.signal.removeEventListener('abort', left)
    clearTimeout(timer)
    worker.streams.delete(stream)
    release()
  }
  const cut = (reason: CutReason) => {
    if (!open) return
    close()
    exchange.fail('UPSTREAM_ERROR')
    onCut?.(reason)
    if (reason === 'client') return
    client.timeout(1)
    if (streamErrorsReachClient) controller.error(new Error(`Response body cut: ${reason}`))
  }
  // Both directions count as progress: bytes from the replica, and a client that takes more. So a slow client is fine
  // as long as it keeps reading, and one that stops reading is cut like a silent replica.
  const watch = () => {
    const rest = idleTimeoutMs - (performance.now() - Math.max(lastPull, exchange.lastByte))
    if (rest <= 0) cut('idle'); else timer = setTimeout(watch, rest)
  }
  worker.streams.add(stream)
  if (client.signal.aborted) left(); else client.signal.addEventListener('abort', left, { once: true })
  if (open && idleTimeoutMs) watch()
  return new ReadableStream<Uint8Array>({
    start(own) { controller = own },
    async pull() {
      lastPull = performance.now()
      let chunk: Uint8Array | undefined
      try { chunk = await exchange.read() } catch (error) {
        cut(error instanceof UpstreamFailure && error.code === 'CLIENT_CLOSED_REQUEST' ? 'client' : 'upstream_lost')
      }
      if (!open) { if (!streamErrorsReachClient) await new Promise(() => {}); return } // Never settles the body, see above.
      if (chunk) { controller.enqueue(chunk); return }
      close()
      client.timeout(clientIdleSeconds)
      controller.close()
    },
    cancel() { cut('client') },
  }, { highWaterMark: 0 })
}
