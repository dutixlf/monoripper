import { expect, test } from 'bun:test'
import { connect } from 'node:net'
import { join } from 'node:path'
import { defineApp, monoripper, type Runtime, type ServeOptions } from '../../src/index'
import { until } from '../helpers/control'

const app = defineApp({ project: 'streams', contexts: { s: { entry: './streams.ts', owns: [{ method: '*', path: '/s/*' }] } } })
async function withRuntime(options: Partial<ServeOptions>, run: (runtime: Runtime) => Promise<void>) {
  const runtime = await monoripper.serve({ app, root: join(import.meta.dir, '../fixtures/local'), initial: { s: { replicas: 1 } }, http: { port: 0 }, admin: { port: 0 }, ...options })
  try { await run(runtime) } finally { await runtime.stop() }
}
const get = (runtime: Runtime, path: string, init?: RequestInit) => fetch(new URL(path, runtime.url), init)
const metric = async (runtime: Runtime, line: string) => (await fetch(new URL('/-/metrics', runtime.adminUrl!)).then(r => r.text())).split('\n').includes(line)
const idle = (runtime: Runtime) => until(() => metric(runtime, 'monoripper_http_in_flight{context="s"} 0'))
const cut = (runtime: Runtime, reason: string) => until(() => metric(runtime, `monoripper_http_bodies_cut_total{context="s",reason="${reason}"} 1`))
const scale = async (runtime: Runtime, replicas: number) => {
  const { project, environment, revision } = runtime.getStatus()
  return runtime.waitOperation((await runtime.setContext({ project, environment, context: 's', replicas, requestId: crypto.randomUUID(), expectedRevision: revision })).id)
}
/** Raw client, because an HTTP client would hide how the response ended. */
function raw(runtime: Runtime, request: string) {
  const state = { text: '', closed: false, socket: connect(Number(runtime.url.port), '127.0.0.1') }
  state.socket.on('data', chunk => { state.text += chunk.toString('latin1') })
  state.socket.on('error', () => {})
  state.socket.on('close', () => { state.closed = true })
  state.socket.write(request)
  return state
}
const request = (path: string, method = 'GET', headers = '') => `${method} ${path} HTTP/1.1\r\nHost: test\r\n${headers}\r\n`

test('a handler slower than Bun\'s 10 s default idle timeout is bounded by requestTimeoutMs only', async () => {
  await withRuntime({}, async runtime => {
    const response = await get(runtime, '/s/sleep?ms=12500')
    expect([response.status, await response.text()]).toEqual([200, 'awake'])
  })
}, 20_000)

test('requestTimeoutMs bounds response headers, not the body, also through services.fetch', async () => {
  await withRuntime({ lifecycle: { requestTimeoutMs: 300 } }, async runtime => {
    expect(await get(runtime, '/s/ticks?count=4&ms=150').then(r => r.text())).toBe('a\n0\n1\n2\n3\n')
    expect((await get(runtime, '/s/never')).status).toBe(504)
    await idle(runtime)
  })
  await withRuntime({ lifecycle: { requestTimeoutMs: 900 } }, async runtime => {
    expect(await get(runtime, '/s/call').then(r => r.text())).toBe('a\n0\n1\n2\n3\n')
  })
})

for (const path of ['/s/silent', '/s/sized']) {
  test(`a replica killed mid-body never looks like a complete response (${path})`, async () => {
    await withRuntime({}, async runtime => {
      const client = raw(runtime, request(path))
      await until(() => client.text.includes('a\n'))
      process.kill(runtime.status()[0]!.pid, 'SIGKILL')
      await until(() => client.closed, 8000)
      expect(client.text).not.toContain('0\r\n\r\n')
      await cut(runtime, 'upstream_lost')
      await idle(runtime)
    })
  }, 15_000)
}

test('a silent body is cut after streamIdleTimeoutMs without a terminating chunk; an active one is not', async () => {
  await withRuntime({ lifecycle: { streamIdleTimeoutMs: 400 } }, async runtime => {
    const client = raw(runtime, request('/s/silent'))
    expect(await get(runtime, '/s/ticks?count=6&ms=150').then(r => r.text())).toEndWith('5\n')
    await until(() => client.closed, 8000)
    expect(client.text).toContain('a\n')
    expect(client.text).not.toContain('0\r\n\r\n')
    await cut(runtime, 'idle')
    await until(async () => (await get(runtime, '/s/pid').then(r => r.json())).cancelled === 1) // The replica learns about it.
  })
}, 15_000)

test('scale-down ends an endless stream after the grace period, lets finite ones finish and stops the worker cleanly', async () => {
  await withRuntime({ lifecycle: { shutdownTimeoutMs: 3000 } }, async runtime => {
    const endless = raw(runtime, request('/s/silent'))
    const short = get(runtime, '/s/sleep?ms=500').then(r => r.text())
    const finite = get(runtime, '/s/ticks?count=4&ms=150').then(r => r.text())
    await until(() => metric(runtime, 'monoripper_http_in_flight{context="s"} 3'))
    expect(await scale(runtime, 0)).toMatchObject({ phase: 'succeeded' })
    expect([await short, await finite]).toEqual(['awake', 'a\n0\n1\n2\n3\n'])
    await until(() => endless.closed, 8000)
    expect(endless.text).not.toContain('0\r\n\r\n')
    await cut(runtime, 'going_away')
  })
}, 20_000)

test('runtime.stop() with an open stream resolves inside shutdownTimeoutMs', async () => {
  let started = 0
  await withRuntime({ lifecycle: { shutdownTimeoutMs: 3000 } }, async runtime => {
    const client = raw(runtime, request('/s/silent'))
    await until(() => client.text.includes('a\n'))
    started = performance.now()
  })
  expect(performance.now() - started).toBeLessThan(3000)
})

test('every exit path returns its lease', async () => {
  await withRuntime({}, async runtime => {
    for (const path of ['/s/never', '/s/silent']) { // Client gone before headers, then during the body.
      const client = raw(runtime, request(path))
      await until(() => metric(runtime, 'monoripper_http_in_flight{context="s"} 1'))
      client.socket.destroy()
      await idle(runtime)
    }
    expect((await get(runtime, '/s/silent', { method: 'HEAD' })).status).toBe(200)
    expect((await get(runtime, '/s/empty')).status).toBe(204)
    expect((await get(runtime, '/s/unchanged')).status).toBe(304)
    const unread = await get(runtime, '/s/ticks')
    await unread.body!.cancel()
    await idle(runtime)
  })
})

test('an upload that trickles is bounded by requestTimeoutMs and frees the replica', async () => {
  await withRuntime({ lifecycle: { requestTimeoutMs: 500 } }, async runtime => {
    const client = raw(runtime, request('/s/upload', 'POST', 'Content-Length: 1000\r\n'))
    const timer = setInterval(() => client.socket.write('x'), 50)
    try { await until(() => client.text.startsWith('HTTP/1.1 504'), 3000) } finally { clearInterval(timer); client.socket.destroy() }
    await idle(runtime)
  })
})

test('a chunked upload above maxRequestBodyBytes gets 413', async () => {
  await withRuntime({ http: { port: 0, maxRequestBodyBytes: 1000 } }, async runtime => {
    const chunk = `190\r\n${'x'.repeat(400)}\r\n`
    const client = raw(runtime, request('/s/upload', 'POST', 'Transfer-Encoding: chunked\r\n') + chunk.repeat(4) + '0\r\n\r\n')
    await until(() => client.text.startsWith('HTTP/1.1 413'))
    client.socket.destroy()
    await idle(runtime)
  })
})

test('more than 256 responses can be open at once', async () => {
  await withRuntime({}, async runtime => {
    const clients = Array.from({ length: 300 }, () => raw(runtime, request('/s/silent')))
    await until(() => clients.every(client => client.text.includes('a\n')), 8000)
    expect((await get(runtime, '/s/pid')).status).toBe(200)
    for (const client of clients) client.socket.destroy()
    await idle(runtime)
  })
}, 20_000)

test('lengths, ranges, header bytes and early answers survive the relay', async () => {
  await withRuntime({}, async runtime => {
    const plain = await get(runtime, '/s/plain')
    expect([plain.headers.get('content-length'), await plain.text()]).toEqual(['12', 'GET /s/plain'])
    const head = await get(runtime, '/s/sized', { method: 'HEAD' })
    expect([null, '1000']).toContain(head.headers.get('content-length')) // Bun 1.4.5 drops a streamed response's length for HEAD; never claim 0.
    const range = await get(runtime, '/s/range')
    expect([range.status, range.headers.get('content-range'), range.headers.get('content-length'), await range.text()]).toEqual([206, 'bytes 0-1/10', '2', 'ab'])
    const client = raw(runtime, '')
    client.socket.write(Buffer.from(request('/s/headers?ms=60000', 'GET', 'X-Utf8: \xc3\xa9\r\n'), 'latin1'))
    // Headers this long can arrive before the body. Bun 1.5 then sends its own headers at once, and the body in chunks.
    await until(() => /\r\n\r\n(x|1\r\nx\r\n0\r\n\r\n)$/.test(client.text))
    expect(client.text).toMatch(/\r\nx-utf8: \xc3\xa9\r\n/i)
    expect(client.text).toContain('y'.repeat(60000))
    client.socket.destroy()
    expect((await get(runtime, '/s/early', { method: 'POST', body: 'x'.repeat(100_000) })).status).toBe(401)
    expect(await get(runtime, '/s/upload', { method: 'POST', body: 'x'.repeat(100_000) }).then(r => r.text())).toBe('100000')
  })
})

test('response headers preserve bytes in the C1 range and trailing non-ASCII whitespace', async () => {
  await withRuntime({}, async runtime => {
    const client = raw(runtime, '')
    const value = '\xe2\x82\xac\xc2\xa0'
    client.socket.write(Buffer.from(request('/s/headers', 'GET', 'X-Utf8: ' + value + '\r\n'), 'latin1'))
    await until(() => client.text.includes('\r\n\r\n'))
    client.socket.destroy()
    expect(client.text).toStartWith('HTTP/1.1 200')
    expect(client.text.match(/\r\nx-utf8: (.*)\r\n/i)?.[1]).toBe(value)
  })
})

test('HTTP/1.0 without Host, IPv6, punycode and zero-padded ports reach the handler', async () => {
  await withRuntime({}, async runtime => {
    for (const host of ['', '[::1]:8080', 'xn--e1afmkfd.xn--p1ai', 'localhost:000080']) {
      const client = raw(runtime, host ? `GET /s/plain HTTP/1.1\r\nHost: ${host}\r\n\r\n` : 'GET /s/plain HTTP/1.0\r\n\r\n')
      await until(() => client.text.includes('\r\n\r\n'))
      client.socket.destroy()
      expect(client.text).toStartWith('HTTP/1.1 200')
    }
  })
})

test('a Host header cannot change the routed path', async () => {
  await withRuntime({}, async runtime => {
    for (const host of ['x/s/pid?', 'x/s/pid#', 'a@b', 'x\\s', '[::::]', 'localhost:65536']) {
      const client = raw(runtime, `GET /elsewhere HTTP/1.1\r\nHost: ${host}\r\n\r\n`)
      await until(() => client.text.includes('\r\n\r\n'))
      expect(client.text).toStartWith('HTTP/1.1 400')
      client.socket.destroy()
    }
  })
})

test('a slow client that keeps reading is not cut and gets every byte', async () => {
  await withRuntime({ lifecycle: { streamIdleTimeoutMs: 1000 } }, async runtime => {
    const client = connect(Number(runtime.url.port), '127.0.0.1')
    let bytes = 0
    client.on('error', () => {})
    client.on('data', chunk => { bytes += chunk.length; client.pause(); setTimeout(() => client.resume(), 5) })
    client.write(request('/s/big'))
    await until(() => bytes > 16 * 1024 * 1024, 15_000) // 16 MiB plus the head and chunk framing.
    client.destroy()
    expect(await metric(runtime, 'monoripper_http_bodies_cut_total{context="s",reason="idle"} 1')).toBe(false)
    await idle(runtime)
  })
}, 25_000)

// Bun 1.3.13 takes a whole body into memory whatever the client reads, so the gateway cannot see the stall there.
test.if(Bun.semver.satisfies(Bun.version, '>=1.4.0'))('a client that stops reading is cut after streamIdleTimeoutMs', async () => {
  await withRuntime({ lifecycle: { streamIdleTimeoutMs: 500 } }, async runtime => {
    const client = connect(Number(runtime.url.port), '127.0.0.1')
    client.on('error', () => {})
    client.pause()
    client.write(request('/s/big'))
    await cut(runtime, 'idle')
    await idle(runtime)
    client.destroy()
  })
})

test('a handler that never returns does not cost the replica a clean stop', async () => {
  await withRuntime({ lifecycle: { requestTimeoutMs: 200, shutdownTimeoutMs: 2000 } }, async runtime => {
    expect((await get(runtime, '/s/never')).status).toBe(504)
    expect(await scale(runtime, 0)).toMatchObject({ phase: 'succeeded' })
  })
})

test('a rejecting async onDiagnostic does not end the gateway', async () => {
  let calls = 0
  await withRuntime({ onDiagnostic: async () => { calls++; throw new Error('sink failed') } }, async runtime => {
    expect((await get(runtime, '/s/throw')).status).toBe(500)
    await until(() => calls === 1)
    expect((await get(runtime, '/s/pid')).status).toBe(200)
  })
})
