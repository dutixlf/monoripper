import { afterEach, expect, test } from 'bun:test'
import { createServer, type Server, type Socket } from 'node:net'
import { createServer as createTlsServer } from 'node:tls'
import { getEventListeners } from 'node:events'
import { proxy, type OpenStream } from '../../src/proxy'
import { readFileSync } from 'node:fs'
import { Exchange, openSocket } from '../../src/upstream'
import { caFile, tls } from '../helpers/releases'

const servers: Server[] = []
afterEach(() => { for (const server of servers.splice(0)) server.close() })
/** A replica that answers each request head with `respond`, and records what it received per connection. */
async function replica(respond: (socket: Socket, head: string, connection: number) => void) {
  const log: string[] = []
  let connections = 0
  const server = createServer(socket => {
    const id = ++connections
    socket.on('error', () => {})
    socket.on('data', chunk => {
      const line = chunk.toString().split('\r\n')[0]!
      if (!line.endsWith('HTTP/1.1')) return
      log.push(`${id} ${line.split(' ').slice(0, 2).join(' ')}`)
      respond(socket, chunk.toString(), id)
    })
  }).listen(0, '127.0.0.1')
  servers.push(server)
  await new Promise(resolve => server.once('listening', resolve))
  const endpoint = { hostname: '127.0.0.1', port: (server.address() as { port: number }).port, headers: {} }
  const send = (method = 'GET', target = '/') => new Exchange(endpoint, { method, target, headers: new Headers(), body: null }, 1000)
  return { log, send, endpoint }
}
async function text(exchange: Exchange) {
  let out = ''
  for (let chunk = await exchange.read(); chunk; chunk = await exchange.read()) out += new TextDecoder().decode(chunk)
  return out
}
const ok = 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'

test('the proxy releases client abort listeners after headers, failures and streams', async () => {
  const { endpoint } = await replica((socket, head) => {
    if (head.includes('/error')) socket.destroy()
    else if (head.includes('/stream')) socket.end('HTTP/1.1 200 OK\r\n\r\nbody')
    else socket.end('HTTP/1.1 204 No Content\r\n\r\n')
  })
  const worker = { endpoint, inFlight: 0, streams: new Set<OpenStream>() }
  const client = { signal: new AbortController().signal, timeout() {} }
  for (const target of ['/empty', '/error', '/stream']) {
    const request = { method: 'GET', target, headers: new Headers(), body: null }
    const result = await proxy({ worker, client, request, timeoutMs: 1000, idleTimeoutMs: 1000, maxRequestBytes: 1000 })
    if (result instanceof Response) await result.text()
    expect(result.status).toBe(target === '/empty' ? 204 : target === '/error' ? 502 : 200)
    expect(getEventListeners(client.signal, 'abort')).toHaveLength(0)
    expect(worker.inFlight).toBe(0)
    expect(worker.streams.size).toBe(0)
  }
})

test('connections are reused, and a request that may have been processed is never sent twice', async () => {
  const { log, send } = await replica((socket, head) => { if (head.includes('/kill')) socket.destroy(); else socket.write(ok) })
  for (const method of ['POST', 'GET', 'DELETE']) {
    const warm = send()
    await warm.head
    expect(await text(warm)).toBe('ok')
    await expect(send(method, '/kill').head).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' })
  }
  expect(log).toEqual(['1 GET /', '1 POST /kill', '2 GET /', '2 GET /kill', '3 GET /', '3 DELETE /kill'])
})

test('a pooled connection the replica closed is not used again', async () => {
  const { log, send } = await replica(socket => { socket.write(ok); setTimeout(() => socket.end(), 5) })
  await send().head
  await Bun.sleep(50)
  expect(await text(send('POST'))).toBe('ok')
  expect(log).toEqual(['1 GET /', '2 POST /'])
})

test('bytes after a response poison only their own connection', async () => {
  const { log, send } = await replica((socket, head) => { socket.write(head.includes('/extra') ? ok + ok : ok) })
  expect(await text(send('GET', '/extra'))).toBe('ok')
  expect(await text(send('GET', '/next'))).toBe('ok')
  expect(log).toEqual(['1 GET /extra', '2 GET /next'])
})

test('chunked bodies split at any byte, interim responses and close-delimited bodies parse', async () => {
  const message = 'HTTP/1.1 103 Early Hints\r\nLink: x\r\n\r\nHTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5;x=y\r\nhello\r\n1\r\n!\r\n0\r\nT: 1\r\n\r\n'
  const { send, log } = await replica(async (socket, head) => {
    if (head.includes('/close')) { socket.end('HTTP/1.1 200 OK\r\n\r\nrest'); return }
    for (const char of message) { socket.write(char); await new Promise(resolve => setImmediate(resolve)) }
  })
  expect(await text(send())).toBe('hello!')
  expect(await text(send('GET', '/close'))).toBe('rest')
  expect(log).toEqual(['1 GET /', '1 GET /close'])
})

test('an upload cannot send more bytes than declared or finish short', async () => {
  const { endpoint } = await replica(socket => { socket.end(ok) })
  for (const length of ['2', '5', '2, 4']) {
    const headers = new Headers({ 'content-length': length })
    const exchange = new Exchange(endpoint, { method: 'POST', target: '/', headers, body: new Blob(['abcd']).stream() }, 1000)
    await expect(exchange.head, length).rejects.toMatchObject({ code: 'INVALID_REQUEST_BODY' })
  }
})

test('conflicting response lengths and malformed chunk delimiters or trailers are not complete responses', async () => {
  const chunked = 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n'
  for (const suffix of ['Content-Length: 9\r\n\r\n2\r\nok\r\n0\r\n\r\n', '\r\n2\nok\n0\n\n', '\r\n2\r\nok\r\n0\r\nno colon\r\n\r\n']) {
    const { send } = await replica(socket => { socket.end(chunked + suffix) })
    await expect(text(send()), suffix).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' })
  }
})

test('short bodies and malformed framing are failures, never a normal end', async () => {
  const cases = ['HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nok', 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n',
    'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n', 'HTTP/1.1 200 OK\r\nContent-Length: 2, 3\r\n\r\nok', 'HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip, chunked\r\n\r\n']
  for (const reply of cases) {
    const { send } = await replica(socket => { socket.end(reply) })
    await expect(text(send()), reply).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' })
  }
})

test('nothing is written to a TLS peer whose certificate or name does not verify', async () => {
  const run = async (name: 'server' | 'other', serverName?: string) => {
    const files = tls(name)
    let received = 0
    const server = createTlsServer({ cert: readFileSync(files.certFile), key: readFileSync(files.keyFile) }, socket => { socket.on('error', () => {}); socket.on('data', () => { received++ }) }).listen(0, '127.0.0.1')
    servers.push(server)
    await new Promise(resolve => server.once('listening', resolve))
    const events = { data() {}, drain() {}, close() {} }
    const endpoint = { hostname: '127.0.0.1', port: (server.address() as { port: number }).port, tls: { ca: readFileSync(caFile, 'utf8'), ...(serverName ? { serverName } : {}) } }
    const outcome = await openSocket(endpoint, events).then(socket => { socket.write('secret'); return 'open' }, (error: Error) => error.message)
    await Bun.sleep(50)
    return [outcome, received]
  }
  expect(await run('server')).toEqual(['open', 1])
  expect((await run('other'))[1]).toBe(0)
  expect((await run('server', 'evil.example'))[1]).toBe(0)
})
