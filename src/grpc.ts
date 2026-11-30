import http2 from 'node:http2'
import type { AddressInfo } from 'node:net'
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
    if (size > maxMessageBytes + 5) overflow(); else chunks.push(chunk)
  })
  return () => Buffer.concat(chunks)
}

export type GrpcHandler = (request: Record<string, unknown>, headers: http2.IncomingHttpHeaders) => unknown
export interface GrpcServer { port: number; close(): void }

export async function listenGrpc(options: {
  host: string; port: number; tls?: { cert: Buffer; key: Buffer }; methods: [ControlMethod, GrpcHandler][]
}): Promise<GrpcServer> {
  const routes = new Map(options.methods.map(([method, handle]) => [method.path, { method, handle }]))
  const sessions = new Set<http2.ServerHttp2Session>()
  const server = options.tls ? http2.createSecureServer({ cert: options.tls.cert, key: options.tls.key }) : http2.createServer()
  server.on('session', session => {
    sessions.add(session)
    session.on('close', () => sessions.delete(session))
    session.on('error', () => {})
  })
  server.on('stream', (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
    stream.on('error', () => {})
    let finished = false
    const finish = (code: number, details: string, payload?: Uint8Array) => {
      if (finished || stream.destroyed) return
      finished = true
      clearTimeout(timer)
      stream.respond({ ':status': 200, 'content-type': 'application/grpc+proto' }, { waitForTrailers: true })
      stream.once('wantTrailers', () => stream.sendTrailers(code === status.OK ? { 'grpc-status': '0' } : { 'grpc-status': String(code), 'grpc-message': encodeText(details) }))
      stream.end(payload && frame(payload))
    }
    stream.on('close', () => { finished = true; clearTimeout(timer) })
    const timeout = String(headers['grpc-timeout'] ?? '').match(/^([0-9]{1,8})([HMSmun])$/)
    const timer = timeout ? setTimeout(() => finish(status.DEADLINE_EXCEEDED, 'Deadline exceeded'), Math.min(Number(timeout[1]) * units[timeout[2]!]!, 0x7fffffff)) : undefined
    if (!String(headers['content-type'] ?? '').startsWith('application/grpc')) {
      finished = true; clearTimeout(timer)
      stream.respond({ ':status': 415 }, { endStream: true })
      return
    }
    const route = headers[':method'] === 'POST' ? routes.get(String(headers[':path'])) : undefined
    if (!route) { finish(status.UNIMPLEMENTED, `Method not found: ${headers[':path']}`); return }
    const body = collect(stream, () => finish(status.RESOURCE_EXHAUSTED, 'Request message is larger than 1 MiB'))
    stream.on('end', () => {
      if (finished) return
      Promise.resolve().then(() => {
        let request: Record<string, unknown>
        try { request = decode(route.method.request, unframe(body())) } catch (error) {
          throw error instanceof GrpcError ? error : new GrpcError(status.INTERNAL, 'Error deserializing request')
        }
        return route.handle(request, headers)
      }).then(value => finish(status.OK, '', encode(route.method.response, value as Record<string, unknown>)),
        error => finish(error instanceof GrpcError ? error.code : status.INTERNAL, error instanceof GrpcError ? error.details : 'Internal error'))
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
    close() { for (const session of sessions) session.destroy(); server.close() },
  }
}

const httpStatusCode = (code: number) => code === 400 ? status.INTERNAL : code === 401 ? status.UNAUTHENTICATED
  : code === 403 ? status.PERMISSION_DENIED : code === 404 ? status.UNIMPLEMENTED
  : [429, 502, 503, 504].includes(code) ? status.UNAVAILABLE : status.UNKNOWN

export interface GrpcClient {
  call(method: ControlMethod, request: object, headers: Record<string, string>, timeoutMs: number): Promise<Record<string, unknown>>
  close(): void
}

/** `host` is a hostname, an IPv4 address or a bracketed IPv6 address. Without `tls` the connection is plaintext HTTP/2. */
export function connectGrpc(options: { host: string; port: number; tls?: { ca?: string; serverName?: string } }): GrpcClient {
  const url = `${options.tls ? 'https' : 'http'}://${options.host}:${options.port}`
  const authority = options.tls?.serverName ?? `${options.host}:${options.port}`
  let session: http2.ClientHttp2Session | undefined
  let closed = false
  function connect() {
    if (session && !session.closed && !session.destroyed) return session
    const created = http2.connect(url, options.tls
      ? { ...(options.tls.ca ? { ca: options.tls.ca } : {}), ...(options.tls.serverName ? { servername: options.tls.serverName } : {}) } : {})
    created.on('error', () => {})
    created.on('close', () => { if (session === created) session = undefined })
    return session = created
  }
  return {
    call(method, request, headers, timeoutMs) {
      if (closed) return Promise.reject(new GrpcError(status.UNAVAILABLE, 'Control client is closed'))
      return new Promise((resolve, reject) => {
        let stream: http2.ClientHttp2Stream
        try {
          stream = connect().request({
            ':method': 'POST', ':path': method.path, ':authority': authority, 'content-type': 'application/grpc+proto', te: 'trailers',
            'grpc-timeout': timeoutMs <= 99_999_999 ? `${timeoutMs}m` : `${Math.ceil(timeoutMs / 1000)}S`, ...headers,
          })
        } catch (error) {
          reject(new GrpcError(status.UNAVAILABLE, error instanceof Error ? error.message : 'Cannot start the call'))
          return
        }
        let settled = false
        const fail = (code: number, details: string) => {
          if (settled) return
          settled = true; clearTimeout(timer)
          stream.close(http2.constants.NGHTTP2_CANCEL)
          reject(new GrpcError(code, details))
        }
        const timer = setTimeout(() => fail(status.DEADLINE_EXCEEDED, 'Deadline exceeded'), timeoutMs)
        let httpStatus: number | undefined, grpcStatus: number | undefined, grpcMessage = ''
        const take = (received: http2.IncomingHttpHeaders) => {
          if (received['grpc-status'] === undefined) return
          const code = Number(received['grpc-status'])
          grpcStatus = Number.isInteger(code) && code >= 0 && code <= 16 ? code : status.UNKNOWN
          grpcMessage = decodeText(String(received['grpc-message'] ?? ''))
        }
        stream.on('response', received => { httpStatus = Number(received[':status']); take(received) })
        stream.on('trailers', take)
        const body = collect(stream, () => fail(status.RESOURCE_EXHAUSTED, 'Response message is larger than 1 MiB'))
        stream.on('error', error => fail(status.UNAVAILABLE, error.message))
        stream.on('close', () => {
          if (settled) return
          if (httpStatus === undefined) return fail(status.UNAVAILABLE, 'Connection to the control server failed')
          if (httpStatus !== 200) return fail(httpStatusCode(httpStatus), `Received HTTP status code ${httpStatus}`)
          if (grpcStatus === undefined) return fail(status.INTERNAL, 'Server ended the call without a status')
          if (grpcStatus !== status.OK) return fail(grpcStatus, grpcMessage)
          let value: Record<string, unknown>
          try { value = decode(method.response, unframe(body())) } catch { return fail(status.INTERNAL, 'Failed to parse server response') }
          settled = true; clearTimeout(timer)
          resolve(value)
        })
        stream.end(frame(encode(method.request, request as Record<string, unknown>)))
      })
    },
    close() { closed = true; session?.close() },
  }
}
