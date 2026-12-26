import { beforeAll, expect, test } from 'bun:test'
import { createServer, type TLSSocket } from 'node:tls'
import type { AddressInfo } from 'node:net'
import { connectWebSocket } from '../../src/websocket'
import { postJson } from '../../src/cluster-request'
import { ca as otherCa, certificates, type TestCertificate } from '../helpers/cluster'

let made: { ca: string } & Record<'good' | 'wrongName' | 'expired', TestCertificate>
beforeAll(async () => {
  made = await certificates({ good: { san: 'IP:127.0.0.1' }, wrongName: { san: 'DNS:other.example,IP:192.0.2.1' }, expired: { san: 'IP:127.0.0.1', expired: true } })
})

const credential = 'cluster-credential-that-must-not-leak'
/** Records every byte a client is willing to send to this certificate, and answers with `reply`. */
async function impostor(certificate: TestCertificate, reply: string) {
  let received = ''
  const sockets = new Set<TLSSocket>()
  const server = createServer({ cert: certificate.cert, key: certificate.key }, socket => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('data', data => { received += data.toString('latin1'); if (received.includes('\r\n\r\n')) socket.write(reply) })
  })
  server.on('tlsClientError', () => {})
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return { port: (server.address() as AddressInfo).port, received: () => received, stop() { for (const socket of sockets) socket.destroy(); server.close() } }
}
const relay = (port: number, ca: string) => connectWebSocket({ port, hostname: '127.0.0.1', tls: { ca }, target: '/live', headers: new Headers({ 'x-monoripper-cluster-token': credential }),
  signal: AbortSignal.timeout(3000), maxMessageBytes: 1024, maxBufferedBytes: 4096, closeTimeoutMs: 100, idleTimeoutMs: 1000 })
const call = (port: number, ca: string) => postJson(new URL(`https://127.0.0.1:${port}/v1/workers`), {}, { ca, token: credential, timeoutMs: 3000 })

test('the credential reaches only servers whose certificate verifies: CA, name and validity', async () => {
  const cases: [string, TestCertificate, string, boolean][] = [
    ['trusted', made.good, made.ca, true],
    ['bundle with the old and the new CA', made.good, `${otherCa}\n${made.ca}`, true],
    ['wrong CA', made.good, otherCa, false],
    ['wrong name', made.wrongName, made.ca, false],
    ['expired', made.expired, made.ca, false],
  ]
  for (const [name, certificate, ca, trusted] of cases) {
    for (const [kind, connect, reply] of [
      ['websocket', relay, 'HTTP/1.1 418 No\r\nContent-Length: 0\r\n\r\n'],
      ['control', call, 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}'],
    ] as const) {
      const server = await impostor(certificate, reply)
      try {
        const outcome = await connect(server.port, ca).then(() => 'answered', () => 'refused')
        expect([name, kind, outcome, server.received().includes(credential)]).toEqual([name, kind, trusted ? 'answered' : 'refused', trusted])
      } finally { server.stop() }
    }
  }
}, 30_000)

test('control calls bound time and response size and read chunked responses', async () => {
  const respond = async (reply: string, timeoutMs = 2000) => {
    const server = await impostor(made.good, reply)
    try { return await postJson(new URL(`https://127.0.0.1:${server.port}/`), {}, { ca: made.ca, token: credential, timeoutMs }) } finally { server.stop() }
  }
  expect(await respond('HTTP/1.1 201 Created\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{"a"\r\n3\r\n:1}\r\n0\r\n\r\n')).toEqual({ status: 201, body: { a: 1 } })
  expect(await respond('HTTP/1.1 500 No\r\nContent-Length: 4\r\n\r\nnope')).toEqual({ status: 500, body: undefined })
  const started = performance.now()
  await expect(respond('HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n{', 200)).rejects.toThrow('timed out')
  expect(performance.now() - started).toBeLessThan(1500)
  await expect(respond(`HTTP/1.1 200 OK\r\nContent-Length: 9000000\r\n\r\n${'x'.repeat(2 * 1024 * 1024)}`)).rejects.toThrow('too large')
})
