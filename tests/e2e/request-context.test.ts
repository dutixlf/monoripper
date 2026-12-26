import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { until } from '../helpers/control'
import { defineApp, monoripper } from '../../src/index'

const root = join(import.meta.dir, '../fixtures/services')
const app = defineApp({ project: 'services', contexts: {
  front: { entry: './front.ts', owns: [{ method: 'GET', path: '/front/*' }] },
  back: { entry: './back.ts', owns: [{ method: 'GET', path: '/back/*' }] },
} })

test('services.fetch carries trace, remaining deadline, caller and allowed claims; clients cannot forge the envelope', async () => {
  const runtime = await monoripper.serve({ app, root, initial: { front: { replicas: 1 }, back: { replicas: 1 } }, http: { port: 0 },
    lifecycle: { requestTimeoutMs: 5000 }, services: { claims: ['sub'] } })
  try {
    const trace = '4bf92f3577b34da6a3ce929d0e0e4736'
    const started = Date.now()
    const call = await fetch(new URL('/front/call', runtime.url), { headers: { traceparent: `00-${trace}-00f067aa0ba902b7-01` } }).then(r => r.json())
    expect(call.status).toBe(200)
    expect(call.front).toMatchObject({ traceId: trace, claims: {} })
    expect(call.front.caller).toBeUndefined()
    expect(call.front.deadline).toBeLessThanOrEqual(started + 5000 + 500) // The worker adds the hop's transit time; the gateway enforces its own deadline.
    expect(call.back).toMatchObject({ traceId: trace, caller: 'front', claims: { sub: 'user-1' }, query: '?from=front', leaked: [] })
    expect(call.back.requestId).not.toBe(call.front.requestId)
    expect(call.back.deadline).toBeLessThanOrEqual(call.front.deadline + 500)

    const budget = await fetch(new URL('/front/budget', runtime.url)).then(r => r.json())
    expect(budget.first).toBeLessThanOrEqual(budget.started + 5000)
    expect(budget.last).toBe(budget.first)
    expect(budget.budget).toBeLessThan(5000)

    const unicode = await fetch(new URL('/front/unicode', runtime.url)).then(r => r.json())
    expect(unicode.claims).toEqual({ sub: 'café 雪 🌱' })

    const forged = await fetch(new URL('/back/echo', runtime.url), { headers: {
      'x-monoripper-trace-id': 'f'.repeat(32), 'x-monoripper-caller': 'front', 'x-monoripper-claims': '{"sub":"admin"}',
      'x-monoripper-deadline-ms': '99999999', 'x-monoripper-token': 'x', traceparent: '00-' + '0'.repeat(32) + '-00f067aa0ba902b7-01' } }).then(r => r.json())
    expect(forged.traceId).not.toBe('f'.repeat(32))
    expect(forged.traceId).not.toBe('0'.repeat(32))
    expect(forged.caller).toBeUndefined()
    expect(forged.claims).toEqual({})
    expect(forged.deadline).toBeLessThanOrEqual(Date.now() + 5000)
    expect(await fetch(new URL('/front/missing', runtime.url)).then(r => r.json())).toBe(404)
    expect(await fetch(new URL('/front/forge', runtime.url)).then(r => r.json())).toBe(401)
  } finally { await runtime.stop() }
})

test('the deadline ends with the response headers: streams and WebSockets keep calling, an overrun handler does not', async () => {
  const runtime = await monoripper.serve({ app, root, initial: { front: { replicas: 1 }, back: { replicas: 1 } }, http: { port: 0 }, lifecycle: { requestTimeoutMs: 300 } })
  try {
    expect(await fetch(new URL('/front/stream', runtime.url)).then(r => r.text())).toBe('open 200')

    const socket = new WebSocket(new URL('/front/socket', runtime.url).href.replace('http', 'ws'))
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
    const ask = () => new Promise(resolve => { socket.onmessage = event => resolve(event.data); socket.send('call') })
    expect(await ask()).toBe('200')
    await Bun.sleep(400)
    expect(await ask()).toBe('200')
    socket.close()

    expect((await fetch(new URL('/front/overrun', runtime.url))).status).toBe(504)
    const result = () => fetch(new URL('/front/overrun-result', runtime.url)).then(r => r.text())
    await until(async () => await result() !== '')
    expect(await result()).toBe('TimeoutError') // The gateway has answered 504: nobody waits for this call.
  } finally { await runtime.stop() }
})

test('claims that do not fit the header are refused, not dropped', async () => {
  const runtime = await monoripper.serve({ app, root, initial: { front: { replicas: 1 }, back: { replicas: 1 } }, http: { port: 0 }, services: { claims: ['sub'] } })
  try {
    expect(await fetch(new URL('/front/large-claims', runtime.url)).then(r => r.json())).toEqual({ code: 'INVALID_ARGUMENT' })
  } finally { await runtime.stop() }
})
