import { expect, test } from 'bun:test'
import { connect } from 'node:net'
import type { Runtime } from '../../src/index'
import { clientFrame } from '../../src/websocket'
import { until } from '../helpers/control'
import { nodeCluster, ready } from '../helpers/nodes'

const { gateway, agent, cleanup } = nodeCluster('node-websocket')

const upgrade = (runtime: Runtime) => `GET /api/live HTTP/1.1\r\nHost: ${runtime.url.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`
/** Sends one handshake and resolves with the first bytes of the answer; the socket is paused then. */
async function handshake(runtime: Runtime) {
  const socket = connect(Number(runtime.url.port), '127.0.0.1')
  cleanup.push(() => socket.destroy())
  socket.on('error', () => {})
  const answer = await new Promise<string>(resolve => {
    socket.once('data', data => { socket.pause(); resolve(data.toString('latin1')) })
    socket.write(upgrade(runtime))
  })
  return { socket, answer }
}
/** A client that asks for more than the kernel buffers hold and never reads, so both relays pause their upstream. */
async function stalledClient(runtime: Runtime) {
  const { socket, answer } = await handshake(runtime)
  expect(answer).toStartWith('HTTP/1.1 101')
  socket.write(clientFrame(1, new TextEncoder().encode('flood')))
  await Bun.sleep(500) // Let the flood fill the buffers.
}
/** The gateway of these tests has two slots. It checks them before it looks for a replica. */
const full = async (runtime: Runtime) => {
  const { socket, answer } = await handshake(runtime)
  socket.destroy()
  return answer.includes('WEBSOCKET_LIMIT')
}
const closed = async (runtime: Runtime, reason: string) =>
  Number(new RegExp(`monoripper_websocket_closed_total\\{context="api",reason="${reason}"\\} (\\d+)`).exec(await (await fetch(new URL('/-/metrics', runtime.adminUrl!))).text())?.[1] ?? 0)

test('a worker that dies on a node frees the slots of stalled clients', async () => {
  const runtime = await gateway(1)
  await agent('crash', runtime)
  await until(() => ready(runtime).length === 1, 10_000)
  await stalledClient(runtime)
  await stalledClient(runtime)
  expect(await full(runtime)).toBe(true)
  process.kill(ready(runtime)[0]!.pid, 'SIGKILL')
  await until(async () => await closed(runtime, 'upstream_lost') === 2, 6000)
  expect(await full(runtime)).toBe(false)
}, 40_000)

test('a node that goes silent frees the slots of its clients, stalled or not', async () => {
  const runtime = await gateway(1)
  const node = await agent('silent', runtime)
  await until(() => ready(runtime).length === 1, 10_000)
  await stalledClient(runtime)
  const client = new WebSocket(new URL('/api/live', runtime.url.href.replace('http', 'ws')))
  const code = new Promise<number>(resolve => { client.onclose = event => resolve(event.code) })
  await new Promise(resolve => { client.onopen = resolve })
  expect(await full(runtime)).toBe(true)
  // Frozen, not killed: its sockets stay open, as after a power loss or a cut cable.
  cleanup.push(() => node.child.kill('SIGCONT'))
  node.child.kill('SIGSTOP')
  await until(async () => await closed(runtime, 'upstream_lost') === 2, 6000)
  expect(await full(runtime)).toBe(false)
  expect(await code).toBe(1012)
}, 40_000)

test('a node that leaves closes its WebSockets with 1001', async () => {
  const runtime = await gateway(1)
  const node = await agent('leaving', runtime)
  await until(() => ready(runtime).length === 1, 10_000)
  const client = await handshake(runtime)
  let bytes = Buffer.alloc(0)
  client.socket.on('data', (data: Buffer) => { bytes = Buffer.concat([bytes, data]) })
  client.socket.resume()
  await node.stop()
  await until(() => bytes.length >= 4)
  expect([bytes[0]! & 0x0f, bytes.readUInt16BE(2)]).toEqual([8, 1001]) // The close frame itself: Bun 1.3 clients report 1001 as 1000.
}, 40_000)
