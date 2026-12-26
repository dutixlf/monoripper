// Canaries for Bun behaviour that Monoripper works around, with the release that changed it (measured on 1.3.13, 1.3.14,
// 1.4.0–1.4.5 and 1.5.0). A failing canary after a Bun upgrade means the behaviour changed again: revisit the workaround it names.
// Every workaround also runs on fixed versions, where it is redundant but harmless; the old branch and the workaround can go
// together once the oldest supported Bun has the fix.
import { expect, test } from 'bun:test'

const since = (version: string) => Bun.semver.satisfies(Bun.version, `>=${version}`)

type Server = ReturnType<typeof Bun.serve<object>>
function upgrading(websocket: Bun.WebSocketHandler<object>, headers?: Record<string, string>): Server {
  return Bun.serve<object>({ port: 0, fetch(request, server) { return server.upgrade(request, { data: {}, headers }) ? undefined : new Response('no', { status: 400 }) }, websocket })
}
/** Graceful stop first: see the forced-stop canary below. */
const shutdown = async (server: Server) => { server.stop(false).catch(() => {}); await server.stop(true) }
const open = (server: Server, protocols?: string[]) => new Promise<WebSocket>((resolve, reject) => {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/`, protocols)
  ws.onopen = () => resolve(ws)
  ws.onerror = () => reject(new Error('handshake failed'))
})

// Fixed in 1.4.0. Removable then: ignoring the graceful stop() promise in runtime.ts, node-agent.ts and worker.ts.
test('canary: before 1.4.0 graceful server.stop() never settles once a WebSocket was upgraded', async () => {
  const server = upgrading({ message() {} })
  const ws = await open(server)
  const closed = new Promise(resolve => { ws.onclose = resolve })
  ws.close()
  await closed
  const graceful = server.stop(false)
  expect(await Promise.race([graceful.then(() => 'settled'), Bun.sleep(300).then(() => 'pending')])).toBe(since('1.4.0') ? 'settled' : 'pending')
  await server.stop(true)
})

// Fixed in 1.4.0. Removable then: the graceful stop() before the forced one, and the 100 ms race in worker.ts closeListener.
test('canary: before 1.4.0 forced stop() hangs after a server-initiated close unless a graceful stop() ran first', async () => {
  const stopAfterClose = async (gracefulFirst: boolean) => {
    const server = upgrading({ open(ws) { ws.close(1001, 'away') }, message() {} })
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/`)
    await new Promise(resolve => { ws.onclose = resolve })
    if (gracefulFirst) server.stop(false).catch(() => {})
    return Promise.race([server.stop(true).then(() => 'stopped'), Bun.sleep(300).then(() => 'hung')])
  }
  expect(await stopAfterClose(true)).toBe('stopped')
  expect(await stopAfterClose(false)).toBe(since('1.4.0') ? 'stopped' : 'hung')
})

// Fixed in 1.4.1. Removable then: the setImmediate in WebSocketRelay.clientDrained. Deferring works on every version.
test('canary: before 1.4.1 sending again inside the drain callback misses the next drain', async () => {
  const chunk = new Uint8Array(256 * 1024)
  const run = async (defer: boolean) => {
    let sent = 0
    const fill = (ws: Bun.ServerWebSocket<object>) => { while (sent < 100) { sent++; if (ws.sendBinary(chunk) === -1) return } }
    const server = upgrading({ open: fill, drain(ws) { if (defer) setImmediate(() => fill(ws)); else fill(ws) }, message() {} })
    let received = 0
    const ws = await open(server)
    ws.onmessage = () => { received++ }
    for (let attempt = 0; attempt < 100 && received < 100; attempt++) await Bun.sleep(10)
    ws.close()
    await shutdown(server)
    return received
  }
  expect(await run(true)).toBe(100)
  if (since('1.4.1')) expect(await run(false)).toBe(100)
  else expect(await run(false)).toBeLessThan(100)
})

// The client sees 1009 since 1.4.4, but the server's close callback still gets 1006 and this reason, so clientClosed() must keep
// matching the reason. The relay's own maxMessageBytes check stays useful: it adds a close reason and tells the replica.
test('canary: before 1.4.4 oversized client messages drop the connection with 1006, not 1009', async () => {
  let observed: [number, string] | undefined
  const server = upgrading({ maxPayloadLength: 16, message() {}, close(_, code, reason) { observed = [code, reason] } })
  const client = await open(server)
  const closed = new Promise<CloseEvent>(resolve => { client.onclose = resolve })
  client.send('x'.repeat(64))
  expect((await closed).code).toBe(since('1.4.4') ? 1009 : 1006)
  expect(observed).toEqual([1006, 'Received too big message'])
  await shutdown(server)
})

// Fixed in 1.4.0. Only tests are affected: they read raw close frames.
test('canary: before 1.4.0 Bun clients report a received 1001 as 1000', async () => {
  const server = upgrading({ open(ws) { ws.close(1001, 'away') }, message() {} })
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/`)
  const event = await new Promise<CloseEvent>(resolve => { ws.onclose = resolve })
  expect([event.code, event.reason]).toEqual([since('1.4.0') ? 1001 : 1000, 'away'])
  await shutdown(server)
})

test('canary: without a chosen subprotocol Bun selects the first offered one (documented gateway behaviour)', async () => {
  const server = upgrading({ message() {} })
  const ws = await open(server, ['first', 'second'])
  expect(ws.protocol).toBe('first')
  ws.close()
  await shutdown(server)
})

// Fixed in 1.4.0. worker.ts closeListener waits on pendingRequests, which is right on every version.
test('canary: before 1.4.0 a server-initiated close leaves the socket in pendingWebSockets', async () => {
  const server = upgrading({ open(ws) { ws.close(4401, 'x') }, message() {} })
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/`)
  await new Promise(resolve => { ws.onclose = resolve })
  await Bun.sleep(20)
  expect(server.pendingWebSockets).toBe(since('1.4.0') ? 0 : 1)
  await shutdown(server)
})

test('canary: graceful then forced stop() lets an in-flight HTTP response finish (worker.ts closeListener)', async () => {
  const server = Bun.serve({ port: 0, async fetch() { await Bun.sleep(200); return new Response('done') } })
  const response = fetch(`http://127.0.0.1:${server.port}/`).then(r => r.text())
  await Bun.sleep(30)
  server.stop(false).catch(() => {})
  while (server.pendingRequests > 0) await Bun.sleep(10)
  await server.stop(true)
  expect(await response).toBe('done')
})

// Before 1.4.0 the relay cannot slow a replica down: it buffers what arrives after pause() up to maxBufferedBytes and closes with 1013.
// From 1.4.0 the replica really waits, so that overflow is rare. The cap in WebSocketRelay.receive stays as the bound on every version.
test('canary: before 1.4.0 socket.pause() does not stop data the peer keeps sending', async () => {
  const total = 32 * 1024 * 1024
  const script = `
    const chunk = Buffer.alloc(1 << 20)
    const fill = socket => { while (socket.data.sent < ${total}) { const written = socket.write(chunk); if (written <= 0) return; socket.data.sent += written } }
    console.log(Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open(socket) { socket.data = { sent: 0 }; fill(socket) }, drain: fill, data() {} } }).port)`
  const child = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'inherit' })
  try {
    const port = Number(new TextDecoder().decode((await child.stdout.getReader().read()).value))
    let received = 0, late = 0, paused = false
    const socket = await Bun.connect({ hostname: '127.0.0.1', port, socket: { data(socket, chunk) {
      if (paused) { late += chunk.length; return }
      received += chunk.length
      if (received > 4 * 1024 * 1024) { Bun.sleepSync(50); paused = true; socket.pause() } // Let the kernel buffers fill up first.
    } } })
    const deadline = performance.now() + 3000
    while (!paused && performance.now() < deadline) await Bun.sleep(10)
    await Bun.sleep(300)
    expect(paused).toBe(true)
    if (since('1.4.0')) expect(late).toBe(0)
    else expect(late).toBeGreaterThan(1024 * 1024)
    socket.terminate()
  } finally { child.kill() }
})
