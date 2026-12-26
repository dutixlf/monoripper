import { checkServerIdentity } from 'node:tls'
import type { Endpoint } from './process-worker'
import { headEnd, parseHead } from './http'

const maxHead = 256 * 1024
const maxLine = 8 * 1024
const maxQueued = 256 * 1024
const maxIdle = 64
/** Shorter than any peer's idle timeout, so a pooled connection is never used while the peer closes it. Workers never close one. */
const maxIdleMs = 15_000
const encoder = new TextEncoder()
const crlf = encoder.encode('\r\n')

export interface SocketEvents { data(chunk: Uint8Array): void; drain(): void; close(): void }

/**
 * Opens a TCP or TLS connection. A TLS peer is verified before the promise resolves: Bun 1.3.13 reports an untrusted
 * certificate only to `handshake` and keeps the connection open, and it does not compare the certificate's names.
 */
export function openSocket(endpoint: Pick<Endpoint, 'hostname' | 'port' | 'tls'>, events: SocketEvents, signal?: AbortSignal): Promise<Bun.Socket> {
  const { hostname, port, tls } = endpoint
  return new Promise((resolve, reject) => {
    let socket: Bun.Socket | undefined
    const fail = (message: string) => { signal?.removeEventListener('abort', aborted); reject(new Error(message)); socket?.terminate() }
    const aborted = () => fail('Upstream connection aborted')
    const ready = () => { signal?.removeEventListener('abort', aborted); resolve(socket!) }
    if (signal?.aborted) { aborted(); return }
    signal?.addEventListener('abort', aborted, { once: true })
    Bun.connect({ hostname, port, ...(tls ? { tls: { ...tls } } : {}), socket: {
      open(opened) { socket = opened; if (signal?.aborted) opened.terminate(); else if (!tls) ready() },
      handshake(opened, success, error) {
        if (!tls) return
        const mismatch = success && !error ? checkServerIdentity(tls.serverName ?? hostname, opened.getPeerCertificate() as never) : undefined
        if (!success || error || mismatch) fail('Upstream certificate rejected'); else ready()
      },
      data(_, chunk) { events.data(chunk) },
      drain() { events.drain() },
      end(ended) { ended.end() },
      close() { fail('Upstream connection closed'); events.close() },
      error() { fail('Upstream connection failed'); events.close() },
      connectError() { fail('Upstream connection failed') },
    } }).catch(() => fail('Upstream connection failed'))
  })
}

export interface UpstreamRequest { method: string; target: string; headers: Headers; body: ReadableStream<Uint8Array> | null }
export interface UpstreamHead { status: number; statusText: string; headers: Headers }
export type FailureCode = 'UPSTREAM_ERROR' | 'CLIENT_CLOSED_REQUEST' | 'REQUEST_TOO_LARGE' | 'INVALID_REQUEST_BODY'
export class UpstreamFailure extends Error { constructor(readonly code: FailureCode) { super(code) } }

/** Idle connections per replica. They leave the pool as soon as they close, and the pool goes away with its endpoint. */
const pools = new WeakMap<Endpoint, { connection: Connection; since: number }[]>()

/** One keep-alive connection; carries one exchange at a time. */
class Connection {
  exchange?: Exchange
  closed = false
  private socket!: Bun.Socket
  private unsent?: Uint8Array
  private drained?: () => void
  constructor(readonly endpoint: Endpoint) {}

  async open(signal: AbortSignal): Promise<this> {
    this.socket = await openSocket(this.endpoint, {
      data: chunk => { if (this.exchange) this.exchange.receive(chunk); else this.destroy() },
      drain: () => this.flush(),
      close: () => this.destroy(),
    }, signal)
    return this
  }
  /** Resolves once the kernel took all bytes, or the connection closed. */
  write(bytes: Uint8Array): Promise<void> | undefined {
    if (this.closed) return
    const written = Math.max(0, this.socket.write(bytes))
    if (written === bytes.length) return
    this.unsent = bytes.subarray(written)
    return new Promise(resolve => { this.drained = resolve })
  }
  private flush() {
    if (!this.unsent) return
    const written = Math.max(0, this.socket.write(this.unsent))
    if (written < this.unsent.length) { this.unsent = this.unsent.subarray(written); return }
    this.unsent = undefined
    this.drained?.()
  }
  pause() { if (!this.closed) this.socket.pause() }
  resume() { if (!this.closed) this.socket.resume() }
  recycle() {
    this.exchange = undefined
    if (this.closed) return
    const idle = pools.get(this.endpoint) ?? []
    if (idle.length >= maxIdle) { this.destroy(); return }
    idle.push({ connection: this, since: performance.now() })
    pools.set(this.endpoint, idle)
  }
  destroy() {
    if (this.closed) return
    this.closed = true
    this.socket?.terminate()
    const idle = pools.get(this.endpoint)
    const index = idle?.findIndex(item => item.connection === this) ?? -1
    if (index >= 0) idle!.splice(index, 1)
    this.drained?.()
    this.exchange?.fail('UPSTREAM_ERROR')
  }
  static closeIdle(endpoint: Endpoint) { for (const { connection } of [...pools.get(endpoint) ?? []]) connection.destroy() }
  static pooled(endpoint: Endpoint): Connection | undefined {
    const idle = pools.get(endpoint)
    for (let item = idle?.pop(); item; item = idle!.pop()) {
      if (performance.now() - item.since < maxIdleMs) return item.connection
      item.connection.destroy()
    }
    return undefined
  }
}

/** Closes pooled connections to a replica that is stopping. */
export const closeIdleConnections = (endpoint: Endpoint) => Connection.closeIdle(endpoint)

/**
 * One HTTP/1.1 request to a replica. Bun's fetch() is not used on the data path: it stops at 256 concurrent requests per
 * process, gives up after 300 s, and Bun 1.3.13 re-sends a POST whose pooled connection died and buffers unread bodies.
 * Nothing is ever sent twice here.
 */
export class Exchange {
  readonly head: Promise<UpstreamHead>
  /** `performance.now()` of the last response byte. */
  lastByte = 0
  /** The whole response arrived. */
  complete = false
  failure?: UpstreamFailure
  private resolveHead!: (head: UpstreamHead) => void
  private rejectHead!: (error: Error) => void
  private connection?: Connection
  private connecting = new AbortController()
  private uploading?: ReadableStreamDefaultReader<Uint8Array>
  private uploaded = false
  private started = false
  private reusable = true
  private input: Uint8Array | undefined
  private mode: 'length' | 'close' | 'size' | 'data' | 'crlf' | 'trailer' = 'length'
  private left = 0
  private line = ''
  private queue: Uint8Array[] = []
  private queued = 0
  private paused = false
  private wake?: () => void

  constructor(endpoint: Endpoint, private request: UpstreamRequest, private maxRequestBytes: number) {
    this.head = new Promise((resolve, reject) => { this.resolveHead = resolve; this.rejectHead = reject })
    this.head.catch(() => {}) // The failure is also kept in `failure`.
    void this.send(endpoint)
  }

  private async send(endpoint: Endpoint) {
    try {
      const connection = Connection.pooled(endpoint) ?? await new Connection(endpoint).open(this.connecting.signal)
      if (this.failure) { connection.destroy(); return }
      this.connection = connection
      connection.exchange = this
      const { method, target, headers, body } = this.request
      const host = endpoint.hostname.includes(':') ? `[${endpoint.hostname}]` : endpoint.hostname
      let head = `${method} ${target} HTTP/1.1\r\nHost: ${host}:${endpoint.port}\r\n`
      // The gateway owns framing: it forwards a declared length only together with the body it belongs to.
      const chunked = body !== null && !headers.has('content-length')
      for (const [name, value] of headers) {
        if (name !== 'host' && name !== 'expect' && name !== 'transfer-encoding' && (name !== 'content-length' || body)) head += `${name}: ${value}\r\n`
      }
      if (!body && method !== 'GET' && method !== 'HEAD') head += 'content-length: 0\r\n'
      const bytes = Buffer.from(head + (chunked ? 'transfer-encoding: chunked\r\n\r\n' : '\r\n'), 'latin1')
      if (body) { if (!await this.upload(connection, body, chunked, bytes)) this.reusable = false }
      else await connection.write(bytes)
      this.uploaded = true
      this.settle()
    } catch { this.fail('UPSTREAM_ERROR') }
  }

  /** Returns whether the replica received the whole body. */
  private async upload(connection: Connection, body: ReadableStream<Uint8Array>, chunked: boolean, head: Uint8Array): Promise<boolean> {
    const reader = this.uploading = body.getReader()
    const length = this.request.headers.get('content-length')
    const declared = chunked ? -1 : Number(length)
    if (length !== null && (!/^\d+$/.test(length) || !Number.isSafeInteger(declared))) { this.fail('INVALID_REQUEST_BODY'); return false }
    let total = 0
    // A small body has usually arrived with its head: one write then carries both. A slow one must not delay the head.
    let unsent: Uint8Array | undefined = head
    let headWrite: Promise<void> | undefined
    const sendHead = () => { if (unsent) { headWrite = connection.write(unsent); unsent = undefined } }
    const headTimer = setImmediate(sendHead)
    while (!this.failure && !this.complete) {
      let next: Awaited<ReturnType<typeof reader.read>>
      // Only the client side can fail here: it disconnected, or Bun refused a body above its limit.
      try { next = await reader.read() } catch (error) {
        this.fail((error as Error)?.name === 'AbortError' ? 'CLIENT_CLOSED_REQUEST' : 'REQUEST_TOO_LARGE'); return false
      }
      if (next.done) {
        if (!chunked && total !== declared) { this.fail('INVALID_REQUEST_BODY'); return false }
        sendHead(); await headWrite
        if (chunked) await connection.write(encoder.encode('0\r\n\r\n'))
        return true
      }
      if (!next.value.length) continue
      total += next.value.length
      if (!chunked && total > declared) { this.fail('INVALID_REQUEST_BODY'); return false }
      // Bun 1.3.13 does not apply maxRequestBodySize to a chunked body that is read as a stream.
      if (total > this.maxRequestBytes) { this.fail('REQUEST_TOO_LARGE'); return false }
      const parts: Uint8Array[] = chunked ? [encoder.encode(next.value.length.toString(16) + '\r\n'), next.value, crlf] : [next.value]
      if (unsent) { parts.unshift(unsent); unsent = undefined; clearImmediate(headTimer) }
      await headWrite
      await connection.write(parts.length > 1 ? Buffer.concat(parts) : next.value)
      if (total === declared) return true
    }
    return false
  }

  receive(chunk: Uint8Array) {
    this.lastByte = performance.now()
    try {
      if (this.started) this.parse(chunk)
      else this.parseHeads(this.input ? Buffer.concat([this.input, chunk]) : chunk)
    } catch { this.fail('UPSTREAM_ERROR') }
  }

  private parseHeads(bytes: Uint8Array) {
    const end = headEnd(bytes)
    if (end < 0 ? bytes.length > maxHead : end > maxHead) throw new Error('Upstream head too large')
    if (end < 0) { this.input = bytes; return }
    this.input = undefined
    const head = parseHead(bytes.subarray(0, end))
    const rest = bytes.subarray(end + 4)
    if (head.status < 200) {
      // Interim responses (100, 103) precede the real one; the client's own were answered by the gateway.
      if (head.status === 101) throw new Error('Unexpected upgrade')
      if (rest.length) this.parseHeads(rest)
      return
    }
    this.started = true
    const { headers } = head
    if (/(?:^|,)\s*close\s*(?:,|$)/i.test(headers.get('connection') ?? '')) this.reusable = false
    const encoding = headers.get('transfer-encoding'), length = headers.get('content-length')
    if (encoding !== null && length !== null) throw new Error('Ambiguous response framing')
    if (encoding !== null && encoding.trim().toLowerCase() !== 'chunked') throw new Error('Unsupported transfer encoding')
    if (length !== null && !/^\d{1,15}$/.test(length)) throw new Error('Malformed content length')
    if (this.request.method === 'HEAD' || head.status === 204 || head.status === 304) this.finish()
    else if (encoding !== null) this.mode = 'size'
    else if (length !== null) { this.left = Number(length); if (!this.left) this.finish() }
    else { this.mode = 'close'; this.reusable = false }
    if (rest.length) this.parse(rest); else if (this.complete) this.settle()
    if (!this.failure) this.resolveHead(head)
  }

  private parse(chunk: Uint8Array) {
    let at = 0
    while (at < chunk.length && !this.complete) {
      if (this.mode === 'length' || this.mode === 'data' || this.mode === 'close') {
        const part = this.mode === 'close' ? chunk.subarray(at) : chunk.subarray(at, at + this.left)
        at += part.length
        this.queue.push(part)
        this.queued += part.length
        if (this.mode !== 'close' && !(this.left -= part.length)) { if (this.mode === 'length') this.finish(); else this.mode = 'crlf' }
        continue
      }
      const newline = chunk.indexOf(10, at)
      this.line += Buffer.from(chunk.subarray(at, newline < 0 ? undefined : newline)).toString('latin1')
      if (this.line.length > maxLine) throw new Error('Chunk line too long')
      if (newline < 0) { at = chunk.length; break }
      at = newline + 1
      if (!this.line.endsWith('\r')) throw new Error('Malformed chunk delimiter')
      const line = this.line.slice(0, -1)
      this.line = ''
      if (this.mode === 'size') {
        const size = /^([0-9a-f]{1,12})\s*(?:;.*)?$/i.exec(line)
        if (!size) throw new Error('Malformed chunk size')
        this.left = parseInt(size[1]!, 16)
        this.mode = this.left ? 'data' : 'trailer'
      } else if (this.mode === 'crlf') {
        if (line) throw new Error('Malformed chunk')
        this.mode = 'size'
      } else if (!line) this.finish() // Trailers are dropped.
      else if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+:[^\r\n]*$/.test(line)) throw new Error('Malformed trailer')
    }
    // Bytes after the message belong to nobody.
    if (at < chunk.length) this.reusable = false
    if (this.complete) this.settle()
    if (this.queued > maxQueued && !this.paused && !this.complete) { this.paused = true; this.connection!.pause() }
    this.wake?.()
  }

  private finish() { this.complete = true }
  /** Returns the connection to the pool once both directions are finished. */
  private settle() {
    const { connection } = this
    if (!connection || connection.exchange !== this || !this.complete) return
    if (this.paused) { this.paused = false; connection.resume() }
    if (this.uploaded && this.reusable) { this.connection = undefined; connection.recycle(); return }
    if (this.uploaded || this.uploading) {
      // The replica answered without reading the whole body, or refuses reuse.
      connection.exchange = undefined
      this.connection = undefined
      connection.destroy()
      if (!this.uploaded) this.uploading?.cancel().catch(() => {})
    }
  }

  /** Ends the exchange and drops the connection; the replica sees the request aborted. */
  fail(code: FailureCode) {
    if (this.failure || this.complete) return
    if (code === 'UPSTREAM_ERROR' && this.started && this.mode === 'close' && this.connection?.closed) { this.finish(); this.settle(); this.wake?.(); return }
    this.failure = new UpstreamFailure(code)
    this.connecting.abort()
    this.connection?.destroy()
    this.uploading?.cancel().catch(() => {})
    this.rejectHead(this.failure)
    this.wake?.()
  }

  /** The body if all of it has arrived already, so that it can be sent with its length. */
  takeAll(): Uint8Array<ArrayBuffer> | undefined {
    if (!this.complete) return undefined
    const all = this.queue.length === 1 ? this.queue[0]! : Buffer.concat(this.queue)
    this.queue = []
    return all as Uint8Array<ArrayBuffer>
  }
  /** Next body bytes, undefined at the end. Throws the failure after the bytes that preceded it were read. */
  async read(): Promise<Uint8Array | undefined> {
    while (!this.queue.length) {
      if (this.failure) throw this.failure
      if (this.complete) return undefined
      await new Promise<void>(resolve => { this.wake = resolve })
      this.wake = undefined
    }
    const chunk = this.queue.shift()!
    this.queued -= chunk.length
    if (this.paused && this.queued < maxQueued / 2) { this.paused = false; this.connection?.resume() }
    return chunk
  }
}
