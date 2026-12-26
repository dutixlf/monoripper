import http2 from 'node:http2'
import type { AddressInfo, Socket } from 'node:net'
import type { ControlMethod } from './control-protocol'
import { decode, encode } from './protobuf'

/** Unary gRPC over node:http2 (https://github.com/grpc/grpc/blob/master/doc/PROTOCOL-HTTP2.md). */
export const status = {
  OK: 0, CANCELLED: 1, UNKNOWN: 2, INVALID_ARGUMENT: 3, DEADLINE_EXCEEDED: 4, NOT_FOUND: 5, ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7, RESOURCE_EXHAUSTED: 8, FAILED_PRECONDITION: 9, ABORTED: 10, OUT_OF_RANGE: 11,
  UNIMPLEMENTED: 12, INTERNAL: 13, UNAVAILABLE: 14, DATA_LOSS: 15, UNAUTHENTICATED: 16,
} as const
const statusNames: Record<number, string> = Object.fromEntries(Object.entries(status).map(([name, code]) => [code, name]))
const maxMessageBytes = 1024 * 1024
/** Bounds for a listener that may face a network. Counted here because Bun 1.3 ignores maxConcurrentStreams, session and TLS handshake timeouts. */
const serverLimits = {
  connections: 128, streams: 100,
  /** From accept to the first authorized call, TLS handshake included. */
  authorizeMs: 10_000,
  /** To receive a whole request, and again to deliver its response. */
  transferMs: 10_000,
  /** An authorized connection without calls. */
  idleMs: 300_000,
}

/** Same shape as a grpc-js ServiceError: numeric `code`, `details`, and "<code> <NAME>: <details>" as the message. */
export class GrpcError extends Error {
  constructor(readonly code: number, readonly details: string) { super(`${code} ${statusNames[code] ?? 'UNKNOWN'}: ${details}`) }
}

function frame(payload: Uint8Array) {
  const out = Buffer.alloc(5 + payload.length)
  out.writeUInt32BE(payload.length, 1)
  out.set(payload, 5)
  return out
}
function unframe(body: Buffer) {
  if (body.length < 5) throw new GrpcError(status.INTERNAL, 'Missing gRPC message')
  if (body[0] !== 0) throw new GrpcError(status.UNIMPLEMENTED, 'Compressed gRPC messages are not supported')
  if (body.readUInt32BE(1) !== body.length - 5) throw new GrpcError(status.INTERNAL, 'Expected exactly one gRPC message')
  return body.subarray(5)
}
const encodeText = (text: string) => [...Buffer.from(text)].map(byte => byte >= 0x20 && byte <= 0x7e && byte !== 0x25
  ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`).join('')
const decodeText = (text: string) => { try { return decodeURIComponent(text) } catch { return text } }
const units: Record<string, number> = { H: 3_600_000, M: 60_000, S: 1000, m: 1, u: 0.001, n: 0.000001 }

/** Collects the request or response body, failing once it exceeds one maximum-size message. */
function collect(stream: http2.Http2Stream, overflow: () => void) {
  const chunks: Buffer[] = []
  let size = 0
  stream.on('data', (chunk: Buffer) => {
    size += chunk.length
    if (size > maxMessageBytes + 5) { chunks.length = 0; overflow() } else chunks.push(chunk)
  })
  return () => Buffer.concat(chunks)
}

export type GrpcHandler = (request: Record<string, unknown>, headers: http2.IncomingHttpHeaders) => unknown
export interface GrpcServer { port: number; close(): void }

interface Peer { socket: Socket; authorized: boolean; streams: number; timer?: ReturnType<typeof setTimeout> }
/** http2 sessions expose their socket only through a proxy, so the remote port links a session to its accepted connection. */
const peerKey = (socket: { remoteAddress?: string; remotePort?: number } | undefined) => `${socket?.remoteAddress}|${socket?.remotePort}`

export async function listenGrpc(options: {
  host: string; port: number; tls?: { cert: Buffer; key: Buffer }; methods: [ControlMethod, GrpcHandler][]
  /** Runs on the request headers, before any body is read; throws a GrpcError to refuse the call. */
  authorize?: (headers: http2.IncomingHttpHeaders) => void
  limits?: Partial<typeof serverLimits>
}): Promise<GrpcServer> {
  const limits = { ...serverLimits, ...options.limits }
  const routes = new Map(options.methods.map(([method, handle]) => [method.path, { method, handle }]))
  const sessions = new Set<http2.ServerHttp2Session>()
  const peers = new Map<string, Peer>()
  const settings = { maxConcurrentStreams: limits.streams }
  const server = options.tls ? http2.createSecureServer({ cert: options.tls.cert, key: options.tls.key, settings }) : http2.createServer({ settings })
  const drop = (key: string, peer: Peer) => { clearTimeout(peer.timer); if (peers.get(key) === peer) peers.delete(key); peer.socket.destroy() }
  const expire = (key: string, peer: Peer, ms: number) => { clearTimeout(peer.timer); peer.timer = setTimeout(() => drop(key, peer), ms) }
  server.on('connection', (socket: Socket) => {
    const key = peerKey(socket)
    if (peers.size >= limits.connections) {
      // Connections that never authorized give way, so they cannot lock operators out.
      const stranger = [...peers].find(([, peer]) => !peer.authorized)
      if (!stranger) { socket.destroy(); return }
      drop(...stranger)
    }
    const peer: Peer = { socket, authorized: false, streams: 0 }
    peers.set(key, peer)
    expire(key, peer, limits.authorizeMs)
    socket.on('close', () => drop(key, peer))
  })
  server.on('session', session => {
    sessions.add(session)
    session.on('close', () => sessions.delete(session))
    session.on('error', () => {})
  })
  server.on('stream', (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
    stream.on('error', () => {})
    const key = peerKey(stream.session?.socket)
    const peer = peers.get(key)
    if (!peer || peer.streams >= limits.streams) { stream.close(http2.constants.NGHTTP2_REFUSED_STREAM); return }
    peer.streams++
    if (peer.authorized) clearTimeout(peer.timer)
    let finished = false, received = false
    let transfer: ReturnType<typeof setTimeout> | undefined
    const respond = (status: number, body?: Uint8Array, trailers?: http2.OutgoingHttpHeaders) => {
      if (finished || stream.destroyed || stream.closed) return
      finished = true
      clearTimeout(timer); clearTimeout(transfer)
      transfer = setTimeout(() => stream.close(http2.constants.NGHTTP2_CANCEL), limits.transferMs)
      stream.once('wantTrailers', () => {
        stream.sendTrailers(trailers ?? {})
        if (!received) stream.close(http2.constants.NGHTTP2_NO_ERROR) // The rest of the request is not needed (RFC 9113 §8.1).
      })
      stream.respond({ ':status': status, ...(trailers ? { 'content-type': 'application/grpc+proto' } : {}) }, { waitForTrailers: true })
      stream.end(body)
    }
    const finish = (code: number, details: string, payload?: Uint8Array) => respond(200, payload && frame(payload),
      code === status.OK ? { 'grpc-status': '0' } : { 'grpc-status': String(code), 'grpc-message': encodeText(details) })
    const refuse = (error: unknown) => finish(error instanceof GrpcError ? error.code : status.INTERNAL, error instanceof GrpcError ? error.details : 'Internal error')
    const timeout = String(headers['grpc-timeout'] ?? '').match(/^([0-9]{1,8})([HMSmun])$/)
    const timer = timeout ? setTimeout(() => finish(status.DEADLINE_EXCEEDED, 'Deadline exceeded'), Math.min(Number(timeout[1]) * units[timeout[2]!]!, 0x7fffffff)) : undefined
    stream.on('close', () => {
      finished = true
      clearTimeout(timer); clearTimeout(transfer)
      peer.streams--
      if (peer.authorized && !peer.streams && peers.get(key) === peer) expire(key, peer, limits.idleMs)
    })
    if (!String(headers['content-type'] ?? '').startsWith('application/grpc')) { respond(415); return }
    const route = headers[':method'] === 'POST' ? routes.get(String(headers[':path'])) : undefined
    if (!route) { finish(status.UNIMPLEMENTED, `Method not found: ${headers[':path']}`); return }
    try { options.authorize?.(headers) } catch (error) { refuse(error); return }
    peer.authorized = true
    clearTimeout(peer.timer)
    transfer = setTimeout(() => finish(status.DEADLINE_EXCEEDED, 'The request was not received in time'), limits.transferMs)
    const body = collect(stream, () => finish(status.RESOURCE_EXHAUSTED, 'Request message is larger than 1 MiB'))
    stream.on('end', () => {
      received = true
      if (finished) return
      clearTimeout(transfer)
      Promise.resolve().then(() => {
        let request: Record<string, unknown>
        try { request = decode(route.method.request, unframe(body())) } catch (error) {
          throw error instanceof GrpcError ? error : new GrpcError(status.INTERNAL, 'Error deserializing request')
        }
        return route.handle(request, headers)
      }).then(value => encode(route.method.response, value as Record<string, unknown>)).then(payload => finish(status.OK, '', payload), refuse)
    })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(options.port, options.host, () => { server.off('error', reject); resolve() })
    })
  } catch (error) { server.close(); throw error }
  return {
    port: (server.address() as AddressInfo).port,
    close() {
      const connected = new Set([...sessions].map(session => peerKey(session.socket)))
      for (const session of sessions) session.destroy()
      // Peers still in the TLS handshake have no session.
      for (const [key, peer] of [...peers]) if (connected.has(key)) clearTimeout(peer.timer); else drop(key, peer)
      server.close()
    },
  }
}

const httpStatusCode = (code: number) => code === 400 ? status.INTERNAL : code === 401 ? status.UNAUTHENTICATED
  : code === 403 ? status.PERMISSION_DENIED : code === 404 ? status.UNIMPLEMENTED
  : [429, 502, 503, 504].includes(code) ? status.UNAVAILABLE : status.UNKNOWN

export interface GrpcClient {
  call(method: ControlMethod, request: object, headers: Record<string, string>, timeoutMs: number): Promise<Record<string, unknown>>
  close(): void
}

interface Link { session: http2.ClientHttp2Session; calls: number; retired: boolean }

/** `host` is a hostname, an IPv4 address or a bracketed IPv6 address. Without `tls` the connection is plaintext HTTP/2. */
export function connectGrpc(options: { host: string; port: number; tls?: { ca?: string; serverName?: string } }): GrpcClient {
  const url = `${options.tls ? 'https' : 'http'}://${options.host}:${options.port}`
  const authority = options.tls?.serverName ?? `${options.host}:${options.port}`
  let link: Link | undefined
  let closed = false
  /** Sends new calls to a fresh connection; the old one closes with its last call. */
  const retire = (old: Link) => {
    if (link === old) link = undefined
    if (old.retired) return
    old.retired = true
    if (!old.calls) old.session.destroy()
  }
  function connect(): Link {
    if (link && !link.session.closed && !link.session.destroyed) return link
    const session = http2.connect(url, options.tls
      ? { ...(options.tls.ca ? { ca: options.tls.ca } : {}), ...(options.tls.serverName ? { servername: options.tls.serverName } : {}) } : {})
    const created: Link = { session, calls: 0, retired: false }
    session.on('error', () => {})
    session.on('goaway', () => retire(created))
    session.on('close', () => retire(created))
    return link = created
  }
  return {
    call(method, request, headers, timeoutMs) {
      if (closed) return Promise.reject(new GrpcError(status.UNAVAILABLE, 'Control client is closed'))
      return new Promise((resolve, reject) => {
        const body = frame(encode(method.request, request as Record<string, unknown>))
        const deadline = performance.now() + timeoutMs
        let settled = false
        let cancel = () => {}
        const settle = (action: () => void) => { if (!settled) { settled = true; clearTimeout(timer); cancel(); action() } }
        const fail = (code: number, details: string) => settle(() => reject(new GrpcError(code, details)))
        const timer = setTimeout(() => fail(status.DEADLINE_EXCEEDED, 'Deadline exceeded'), timeoutMs)
        const attempt = (retry: boolean) => {
          let used: Link, stream: http2.ClientHttp2Stream
          const remaining = Math.max(1, Math.ceil(deadline - performance.now()))
          try {
            used = connect()
            stream = used.session.request({
              ':method': 'POST', ':path': method.path, ':authority': authority, 'content-type': 'application/grpc+proto', te: 'trailers',
              'grpc-timeout': remaining <= 99_999_999 ? `${remaining}m` : `${Math.ceil(remaining / 1000)}S`, ...headers,
            })
          } catch (error) {
            if (link) retire(link)
            if (retry) attempt(false)
            else fail(status.UNAVAILABLE, error instanceof Error ? error.message : 'Cannot start the call')
            return
          }
          used.calls++
          let released = false
          const release = () => {
            if (released) return
            released = true
            if (!--used.calls && (used.retired || closed)) used.session.destroy()
          }
          let httpStatus: number | undefined, grpcStatus: number | undefined, grpcMessage = ''
          cancel = () => {
            // Silence until the deadline can mean a dead connection, which TCP would report only minutes later.
            if (httpStatus === undefined) retire(used)
            stream.close(http2.constants.NGHTTP2_CANCEL)
            release()
          }
          const lost = (details: string) => {
            if (settled || released) return
            // A refused stream was never processed (RFC 9113 §8.7), so sending the call once more cannot run it twice. Bun 1.4 also
            // reports calls overtaken by a GOAWAY this way; Bun 1.3 does not say whether those were processed, so they fail.
            if (!retry || httpStatus !== undefined || stream.rstCode !== http2.constants.NGHTTP2_REFUSED_STREAM) { fail(status.UNAVAILABLE, details); return }
            retire(used)
            release()
            attempt(false)
          }
          const take = (received: http2.IncomingHttpHeaders) => {
            if (received['grpc-status'] === undefined) return
            const code = Number(received['grpc-status'])
            grpcStatus = Number.isInteger(code) && code >= 0 && code <= 16 ? code : status.UNKNOWN
            grpcMessage = decodeText(String(received['grpc-message'] ?? ''))
          }
          stream.on('response', received => { httpStatus = Number(received[':status']); take(received) })
          stream.on('trailers', take)
          const response = collect(stream, () => fail(status.RESOURCE_EXHAUSTED, 'Response message is larger than 1 MiB'))
          stream.on('error', error => lost(error.message))
          stream.on('close', () => {
            if (settled || released) return
            if (httpStatus === undefined) return lost('Connection to the control server failed')
            if (httpStatus !== 200) return fail(httpStatusCode(httpStatus), `Received HTTP status code ${httpStatus}`)
            if (grpcStatus === undefined) return fail(status.INTERNAL, 'Server ended the call without a status')
            if (grpcStatus !== status.OK) return fail(grpcStatus, grpcMessage)
            let value: Record<string, unknown>
            try { value = decode(method.response, unframe(response())) } catch { return fail(status.INTERNAL, 'Failed to parse server response') }
            settle(() => resolve(value))
          })
          stream.end(body)
        }
        attempt(true)
      })
    },
    close() { closed = true; if (link && !link.calls) link.session.destroy() },
  }
}
