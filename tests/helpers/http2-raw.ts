import net from 'node:net'
import tls from 'node:tls'

/** A hand-written HTTP/2 peer: tests send frames (and omissions) that node:http2 would refuse to produce. */
export const frameType = { DATA: 0, HEADERS: 1, RST_STREAM: 3, SETTINGS: 4, PING: 6, GOAWAY: 7, WINDOW_UPDATE: 8, CONTINUATION: 9 } as const
export const preface = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n')

export function h2Frame(type: number, flags: number, stream: number, payload: Uint8Array = Buffer.alloc(0)) {
  const head = Buffer.alloc(9)
  head.writeUIntBE(payload.length, 0, 3)
  head[3] = type; head[4] = flags
  head.writeUInt32BE(stream, 5)
  return Buffer.concat([head, payload])
}
function hpackString(text: string) {
  const bytes = Buffer.from(text)
  if (bytes.length < 127) return Buffer.concat([Buffer.from([bytes.length]), bytes])
  const length = [127]
  let rest = bytes.length - 127
  while (rest > 127) { length.push(rest & 127 | 128); rest >>= 7 }
  return Buffer.concat([Buffer.from([...length, rest]), bytes])
}
/** HPACK literals without indexing or Huffman coding. */
export const hpack = (headers: Record<string, string>) => Buffer.concat(Object.entries(headers).flatMap(([name, value]) => [Buffer.from([0]), hpackString(name), hpackString(value)]))
export const requestHeaders = (path: string, extra: Record<string, string> = {}) => hpack({ ':method': 'POST', ':scheme': 'http', ':path': path, ':authority': 'raw', 'content-type': 'application/grpc', te: 'trailers', ...extra })

export interface RawPeer { frames: { type: number; flags: number; stream: number; payload: Buffer }[]; closed: boolean; send(...data: Uint8Array[]): void; end(): void }
/** Connects without waiting for anything from the server; `silent` skips the HTTP/2 preface, `tls` completes a handshake with ALPN h2. */
export async function rawPeer(port: number, options: { tls?: boolean; silent?: boolean } = {}): Promise<RawPeer> {
  const socket = options.tls ? tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ALPNProtocols: ['h2'] }) : net.connect(port, '127.0.0.1')
  const peer: RawPeer = { frames: [], closed: false, send(...data) { if (!peer.closed) socket.write(Buffer.concat(data)) }, end() { socket.destroy() } }
  let buffer = Buffer.alloc(0)
  socket.on('error', () => {})
  socket.on('close', () => { peer.closed = true })
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    while (buffer.length >= 9 && buffer.length >= 9 + buffer.readUIntBE(0, 3)) {
      const end = 9 + buffer.readUIntBE(0, 3)
      peer.frames.push({ type: buffer[3]!, flags: buffer[4]!, stream: buffer.readUInt32BE(5), payload: Buffer.from(buffer.subarray(9, end)) })
      buffer = buffer.subarray(end)
    }
  })
  await new Promise<void>((resolve, reject) => { socket.once(options.tls ? 'secureConnect' : 'connect', resolve); socket.once('error', reject) })
  if (!options.silent) peer.send(preface, h2Frame(frameType.SETTINGS, 0, 0))
  return peer
}
