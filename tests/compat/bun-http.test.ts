// Canaries for Bun HTTP behaviour; see bun-websocket.test.ts for how to read them.
import { expect, test } from 'bun:test'
import http2 from 'node:http2'
import net, { type AddressInfo } from 'node:net'
import { frameType, h2Frame, rawPeer, requestHeaders } from '../helpers/http2-raw'

const since = (version: string) => Bun.semver.satisfies(Bun.version, `>=${version}`)

// Before 1.4.0 a response whose stream fails ends with a valid last chunk, so no client can tell that it is truncated.
// From 1.4.0 Bun resets the connection.
test('canary: before 1.4.0 controller.error() ends a chunked response as if it were complete', async () => {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, development: false, fetch: () => new Response(new ReadableStream({
    async start(controller) { controller.enqueue(new TextEncoder().encode('part')); await Bun.sleep(30); controller.error(new Error('intentional')) },
  })) })
  try {
    const raw = await new Promise<string>(resolve => {
      let text = ''
      const socket = net.connect(server.port!, '127.0.0.1', () => socket.write('GET / HTTP/1.1\r\nHost: canary\r\n\r\n'))
      socket.on('data', chunk => { text += chunk.toString('latin1'); if (text.endsWith('0\r\n\r\n')) socket.destroy() })
      socket.on('error', () => {})
      socket.on('close', () => resolve(text.slice(text.indexOf('\r\n\r\n') + 4)))
    })
    expect(raw).toBe(since('1.4.0') ? '4\r\npart\r\n' : '4\r\npart\r\n0\r\n\r\n')
    const read = await fetch(server.url).then(response => response.text()).then(text => `complete: ${text}`, () => 'failed')
    expect(read).toBe(since('1.4.0') ? 'failed' : 'complete: part')
  } finally { await server.stop(true) }
})

// grpc.ts counts streams itself; from 1.4.0 that count is a second line of defence.
test('canary: before 1.4.0 node:http2 servers ignore maxConcurrentStreams', async () => {
  const server = http2.createServer({ settings: { maxConcurrentStreams: 2 } })
  let opened = 0
  server.on('stream', stream => { stream.on('error', () => {}); opened++ })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const peer = await rawPeer((server.address() as AddressInfo).port)
  try {
    for (const stream of [1, 3, 5, 7, 9]) peer.send(h2Frame(frameType.HEADERS, 4, stream, requestHeaders('/')))
    await Bun.sleep(150)
    expect(opened).toBe(since('1.4.0') ? 2 : 5)
  } finally { peer.end(); server.close() }
})
