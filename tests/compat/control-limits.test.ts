import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import { controlService } from '../../src/control-protocol'
import { connectGrpc, GrpcError, listenGrpc, status, type GrpcServer } from '../../src/grpc'
import { until } from '../helpers/control'
import { failure } from '../helpers/failure'
import { frameType, h2Frame, hpack, preface, rawPeer, requestHeaders, type RawPeer } from '../helpers/http2-raw'

const path = controlService.GetStatus.path
const auth = { authorization: 'Bearer good' }
const empty = Buffer.alloc(5) // One gRPC message of zero bytes.
const code = (value: number) => { const out = Buffer.alloc(4); out.writeUInt32BE(value); return out }
const tls = { cert: readFileSync(join(import.meta.dir, '../fixtures/tls/server.crt')), key: readFileSync(join(import.meta.dir, '../fixtures/tls/server.key')) }
type Limits = NonNullable<Parameters<typeof listenGrpc>[0]['limits']>

async function listen(limits: Limits = {}, extra: { tls?: typeof tls; port?: number } = {}) {
  const handled: string[] = []
  const server = await listenGrpc({ host: '127.0.0.1', port: extra.port ?? 0, limits, ...(extra.tls ? { tls: extra.tls } : {}),
    authorize(headers) { if (headers.authorization !== auth.authorization) throw new GrpcError(status.UNAUTHENTICATED, 'Denied') },
    methods: [[controlService.GetStatus, async request => {
      handled.push(String(request.project))
      if (request.project === 'slow') await Bun.sleep(300)
      return { project: request.project }
    }]] })
  return { ...server, handled }
}
const ask = async (server: GrpcServer, project = 'ok') => {
  const client = connectGrpc({ host: '127.0.0.1', port: server.port })
  try { return (await client.call(controlService.GetStatus, { project }, auth, 2000)).project } finally { client.close() }
}
const resets = (peer: RawPeer) => peer.frames.filter(frame => frame.type === frameType.RST_STREAM).map(frame => [frame.stream, frame.payload.readUInt32BE(0)])
const answered = (peer: RawPeer, stream: number) => peer.frames.some(frame => frame.type === frameType.HEADERS && frame.stream === stream)

test('a call without a valid credential is refused on its headers: no body is awaited and no handler runs', async () => {
  const server = await listen()
  const peer = await rawPeer(server.port)
  try {
    peer.send(h2Frame(frameType.HEADERS, 4, 1, requestHeaders(path)), h2Frame(frameType.DATA, 0, 1, Buffer.alloc(1000)))
    await until(() => resets(peer).length > 0)
    expect(answered(peer, 1)).toBe(true)
    expect(resets(peer)).toEqual([[1, 0]])
    expect(server.handled).toEqual([])
    const client = connectGrpc({ host: '127.0.0.1', port: server.port })
    try { expect(await failure(client.call(controlService.GetStatus, { project: 'x'.repeat(500_000) }, { authorization: 'Bearer bad' }, 2000))).toMatchObject({ code: status.UNAUTHENTICATED, details: 'Denied' }) } finally { client.close() }
    expect(server.handled).toEqual([])
  } finally { peer.end(); server.close() }
})

test('requests that never end and responses that are never read release their stream', async () => {
  const server = await listen({ transferMs: 150 })
  const unfinished = await rawPeer(server.port), unread = await rawPeer(server.port)
  try {
    unfinished.send(h2Frame(frameType.HEADERS, 4, 1, requestHeaders(path, auth)), h2Frame(frameType.DATA, 0, 1, Buffer.from([0, 0])))
    unread.send(h2Frame(frameType.SETTINGS, 0, 0, Buffer.from([0, 4, 0, 0, 0, 0])), // SETTINGS_INITIAL_WINDOW_SIZE = 0
      h2Frame(frameType.HEADERS, 4, 1, requestHeaders(path, auth)), h2Frame(frameType.DATA, 1, 1, Buffer.from([0, 0, 0, 0, 3, 0x0a, 1, 0x61])))
    await until(() => resets(unfinished).length > 0 && resets(unread).length > 0)
    expect(answered(unfinished, 1)).toBe(true)
    expect(server.handled).toEqual(['a'])
  } finally { unfinished.end(); unread.end(); server.close() }
})

for (const secure of [false, true]) {
  test(`connections that never authorize are closed, idle ones later (${secure ? 'TLS' : 'plaintext'})`, async () => {
    const server = await listen({ authorizeMs: 200, idleMs: 600 }, secure ? { tls } : {})
    const silent = await rawPeer(server.port, { silent: true })
    const refused = await rawPeer(server.port, { tls: secure })
    const authorized = await rawPeer(server.port, { tls: secure })
    try {
      refused.send(h2Frame(frameType.HEADERS, 5, 1, requestHeaders(path)))
      authorized.send(h2Frame(frameType.HEADERS, 4, 1, requestHeaders(path, auth)), h2Frame(frameType.DATA, 1, 1, empty))
      await until(() => silent.closed && refused.closed)
      expect(answered(authorized, 1)).toBe(true)
      expect(authorized.closed).toBe(false)
      await until(() => authorized.closed)
    } finally { silent.end(); refused.end(); authorized.end(); server.close() }
  })
}

test('closing the listener also closes peers that are still in the TLS handshake', async () => {
  const server = await listen({}, { tls })
  const silent = await rawPeer(server.port, { silent: true })
  await Bun.sleep(50)
  server.close()
  await until(() => silent.closed)
})

test('at the connection limit unauthorized peers give way and authorized ones stay', async () => {
  const server = await listen({ connections: 3 })
  const operator = await rawPeer(server.port)
  const strangers: RawPeer[] = []
  try {
    operator.send(h2Frame(frameType.HEADERS, 4, 1, requestHeaders(path, auth)), h2Frame(frameType.DATA, 1, 1, empty))
    await until(() => answered(operator, 1))
    for (let index = 0; index < 6; index++) strangers.push(await rawPeer(server.port, { silent: true }))
    await until(() => strangers.filter(peer => peer.closed).length === 4)
    expect(await ask(server)).toBe('ok')
    expect(operator.closed).toBe(false)
  } finally { operator.end(); for (const peer of strangers) peer.end(); server.close() }
})

test('streams above the limit are refused, and finished or cancelled calls give their place back', async () => {
  const server = await listen({ streams: 4 })
  const peer = await rawPeer(server.port)
  try {
    for (let index = 0; index < 10; index++) peer.send(h2Frame(frameType.HEADERS, 4, 1 + index * 2, requestHeaders(path, auth)))
    await until(() => resets(peer).length === 6)
    expect(resets(peer)).toEqual([9, 11, 13, 15, 17, 19].map(stream => [stream, 7])) // REFUSED_STREAM
    for (const stream of [1, 3, 5, 7]) peer.send(h2Frame(frameType.RST_STREAM, 0, stream, code(8)))
    for (let index = 10; index < 60; index++) {
      const stream = 1 + index * 2
      peer.send(h2Frame(frameType.HEADERS, 4, stream, requestHeaders(path, auth)), h2Frame(frameType.DATA, 1, stream, empty))
      await until(() => peer.frames.some(frame => frame.stream === stream && (frame.flags & 1) === 1))
    }
    expect(resets(peer).length).toBe(6)
  } finally { peer.end(); server.close() }
})

test('hostile frames close their own connection at most; the listener keeps serving', async () => {
  const server = await listen()
  const attacks: Record<string, Uint8Array[]> = {
    'HTTP/1.1': [Buffer.from('GET / HTTP/1.1\r\nHost: x\r\n\r\n')],
    'no preface': [h2Frame(frameType.SETTINGS, 0, 0)],
    'request on stream 0': [preface, h2Frame(frameType.SETTINGS, 0, 0), h2Frame(frameType.HEADERS, 5, 0, requestHeaders(path, auth))],
    'broken HPACK': [preface, h2Frame(frameType.SETTINGS, 0, 0), h2Frame(frameType.HEADERS, 5, 1, Buffer.alloc(6, 0xff))],
    'frame above the maximum size': [preface, h2Frame(frameType.SETTINGS, 0, 0), h2Frame(frameType.DATA, 0, 1, Buffer.alloc(100_000))],
    'data without a stream': [preface, h2Frame(frameType.SETTINGS, 0, 0), h2Frame(frameType.DATA, 1, 7, empty)],
    'no pseudo headers': [preface, h2Frame(frameType.SETTINGS, 0, 0), h2Frame(frameType.HEADERS, 5, 1, hpack({ 'content-type': 'application/grpc' }))],
    'message length above the body': [preface, h2Frame(frameType.SETTINGS, 0, 0), h2Frame(frameType.HEADERS, 4, 1, requestHeaders(path, auth)), h2Frame(frameType.DATA, 1, 1, Buffer.from([0, 0xff, 0xff, 0xff, 0xff]))],
    'reset during the handler': [preface, h2Frame(frameType.SETTINGS, 0, 0), h2Frame(frameType.HEADERS, 4, 1, requestHeaders(path, auth)),
      h2Frame(frameType.DATA, 1, 1, Buffer.from([0, 0, 0, 0, 6, 0x0a, 4, ...Buffer.from('slow')])), h2Frame(frameType.RST_STREAM, 0, 1, code(8))],
  }
  try {
    for (const [name, frames] of Object.entries(attacks)) {
      const peer = await rawPeer(server.port, { silent: true })
      peer.send(...frames)
      await Bun.sleep(20)
      expect(await ask(server), name).toBe('ok')
      peer.end()
    }
    await Bun.sleep(350) // The reset call's handler finishes with nobody to answer.
    expect(await ask(server)).toBe('ok')
  } finally { server.close() }
})

test('the client leaves a silent connection after a deadline instead of timing out on it forever', async () => {
  const server = await listen()
  let frozen = false
  const sockets: net.Socket[] = []
  const proxy = net.createServer(client => {
    const first = !sockets.length
    const upstream = net.connect(server.port, '127.0.0.1')
    sockets.push(client, upstream)
    for (const [from, to] of [[client, upstream], [upstream, client]] as const) {
      from.on('error', () => {})
      from.on('data', chunk => { if (!first || !frozen) to.write(chunk) })
    }
  })
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const client = connectGrpc({ host: '127.0.0.1', port: (proxy.address() as net.AddressInfo).port })
  const call = (timeoutMs: number) => client.call(controlService.GetStatus, { project: 'ok' }, auth, timeoutMs)
  try {
    expect((await call(2000)).project).toBe('ok')
    frozen = true
    expect(await failure(call(100))).toMatchObject({ code: status.DEADLINE_EXCEEDED })
    expect((await call(2000)).project).toBe('ok')
  } finally { client.close(); for (const socket of sockets) socket.destroy(); proxy.close(); server.close() }
})

/** A server whose first connection answers every call with `reply`; later connections answer with an empty message. */
function scripted(reply: (stream: number) => Uint8Array) {
  let connections = 0
  const calls: number[] = []
  const listener = Bun.listen<{ connection: number; buffer: Buffer }>({ hostname: '127.0.0.1', port: 0, socket: {
    open(socket) { socket.data = { connection: ++connections, buffer: Buffer.alloc(0) }; socket.write(h2Frame(frameType.SETTINGS, 0, 0)) },
    data(socket, chunk) {
      let buffer = Buffer.concat([socket.data.buffer, chunk])
      if (buffer.subarray(0, 3).toString() === 'PRI') { if (buffer.length < preface.length) { socket.data.buffer = buffer; return } buffer = buffer.subarray(preface.length) }
      while (buffer.length >= 9 && buffer.length >= 9 + buffer.readUIntBE(0, 3)) {
        const stream = buffer.readUInt32BE(5)
        if (buffer[3] === frameType.HEADERS) {
          calls.push(socket.data.connection)
          socket.write(socket.data.connection === 1 ? reply(stream) : Buffer.concat([h2Frame(frameType.HEADERS, 4, stream, hpack({ ':status': '200', 'content-type': 'application/grpc' })),
            h2Frame(frameType.DATA, 0, stream, empty), h2Frame(frameType.HEADERS, 5, stream, hpack({ 'grpc-status': '0' }))]))
        }
        buffer = buffer.subarray(9 + buffer.readUIntBE(0, 3))
      }
      socket.data.buffer = buffer
    },
  } })
  return { port: listener.port, calls, stop: () => listener.stop(true) }
}

test('the client repeats a refused call once on a new connection and moves on after GOAWAY', async () => {
  const refusing = scripted(stream => h2Frame(frameType.RST_STREAM, 0, stream, code(7)))
  const refused = connectGrpc({ host: '127.0.0.1', port: refusing.port })
  const leaving = scripted(() => h2Frame(frameType.GOAWAY, 0, 0, Buffer.alloc(8)))
  const left = connectGrpc({ host: '127.0.0.1', port: leaving.port })
  try {
    expect(await refused.call(controlService.GetStatus, {}, auth, 2000)).toMatchObject({ project: '' })
    expect(refusing.calls).toEqual([1, 2])
    // Bun 1.3 cannot tell that the overtaken call was never processed, so it may fail there; it must not hang, and the next call reconnects.
    await left.call(controlService.GetStatus, {}, auth, 2000).catch(error => expect(error).toMatchObject({ code: status.UNAVAILABLE }))
    expect(await left.call(controlService.GetStatus, {}, auth, 2000)).toMatchObject({ project: '' })
    expect(leaving.calls.filter(connection => connection === 1)).toEqual([1])
  } finally { refused.close(); left.close(); refusing.stop(); leaving.stop() }
})

test('the client reconnects after a server restart', async () => {
  let server = await listen()
  const client = connectGrpc({ host: '127.0.0.1', port: server.port })
  const call = () => client.call(controlService.GetStatus, { project: 'ok' }, auth, 2000)
  try {
    expect((await call()).project).toBe('ok')
    for (let restart = 0; restart < 3; restart++) {
      const { port } = server
      server.close()
      server = await listen({}, { port })
      expect((await call()).project).toBe('ok')
    }
  } finally { client.close(); server.close() }
})

test('a client process exits by itself after close(), also with a call in flight or a silent server', async () => {
  const server = await listen()
  const silent = net.createServer(socket => { socket.on('error', () => {}); socket.on('data', () => {}) })
  await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve))
  const script = `
    import { connectGrpc } from ${JSON.stringify(join(import.meta.dir, '../../src/grpc.ts'))}
    import { controlService } from ${JSON.stringify(join(import.meta.dir, '../../src/control-protocol.ts'))}
    const [port, project, timeoutMs, wait] = process.argv.slice(1)
    const client = connectGrpc({ host: '127.0.0.1', port: Number(port) })
    const call = client.call(controlService.GetStatus, { project }, ${JSON.stringify(auth)}, Number(timeoutMs)).then(value => 'ok ' + value.project, error => 'code ' + error.code)
    if (wait === 'yes') await call
    client.close()
    console.log(await call)
  `
  const run = async (port: number, project: string, timeoutMs: number, wait: string) => {
    const child = Bun.spawn([process.execPath, '-e', script, String(port), project, String(timeoutMs), wait], { stdout: 'pipe', stderr: 'inherit' })
    const timer = setTimeout(() => child.kill(), 4000)
    const output = (await new Response(child.stdout).text()).trim()
    await child.exited
    clearTimeout(timer)
    return [output, child.exitCode]
  }
  try {
    expect(await Promise.all([run(server.port, 'a', 3000, 'yes'), run(server.port, 'slow', 3000, 'no'), run((silent.address() as net.AddressInfo).port, 'a', 200, 'yes')]))
      .toEqual([['ok a', 0], ['ok slow', 0], [`code ${status.DEADLINE_EXCEEDED}`, 0]])
  } finally { server.close(); silent.close() }
}, 10_000)
