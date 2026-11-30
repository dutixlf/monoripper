import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineApp, monoripper } from '../../src/index'

const root = join(import.meta.dir, '../fixtures/local')

test('a Bun.serve context serves routes, fetch fallback and WebSockets behind the gateway', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'monoripper-serve-'))
  const lifecycle = join(directory, 'lifecycle')
  const diagnostics: { code: string; message: string }[] = []
  const runtime = await monoripper.serve({
    root,
    app: defineApp({ project: 'served', contexts: {
      served: { entry: './served.ts', owns: [{ method: '*', path: '/served/*' }], resources: ['db'] },
    }, resources: { db: { entry: './resource.ts', contexts: ['served'] } } }),
    initial: { served: { replicas: 1 } }, http: { port: 0 }, admin: { port: 0 },
    env: { LIFECYCLE_FILE: lifecycle }, onDiagnostic: event => diagnostics.push(event),
  })
  try {
    const user = await fetch(new URL('/served/users/42', runtime.url)).then(r => r.json())
    expect(user).toMatchObject({ id: '42', value: 'resource ready' })
    expect(user.pid).not.toBe(process.pid)
    expect(await fetch(new URL('/served/static', runtime.url), { method: 'PUT' }).then(r => r.text())).toBe('static')
    expect(await fetch(new URL('/served/static', runtime.url)).then(r => r.text())).toBe('static')
    expect(await fetch(new URL('/served/other', runtime.url), { method: 'DELETE' }).then(r => r.text())).toBe('fallback DELETE /served/other')
    const traceId = 'a'.repeat(32)
    const trace = await fetch(new URL('/served/trace', runtime.url), { headers: { traceparent: `00-${traceId}-${'b'.repeat(16)}-01` } }).then(r => r.json())
    expect(trace).toEqual({ traceId })

    const boom = await fetch(new URL('/served/boom', runtime.url))
    expect(boom.status).toBe(500)
    expect(await boom.json()).toEqual({ error: 'INTERNAL_ERROR' })
    expect(diagnostics).toContainEqual(expect.objectContaining({ code: 'UNHANDLED_APPLICATION_ERROR', message: 'served boom' }))
    const handled = await fetch(new URL('/served/handled', runtime.url), { method: 'POST' })
    expect([handled.status, await handled.text()]).toEqual([418, 'handled'])
    expect(diagnostics.filter(item => item.message === 'handled')).toEqual([])
    expect((await fetch(new URL('/unknown', runtime.url))).status).toBe(404)

    const metrics = await fetch(new URL('/-/metrics', runtime.adminUrl!)).then(r => r.text())
    expect(metrics).toMatch(/^served_requests_total\{context="served",worker="[^"]+"\} 7$/m)

    const url = new URL('/served/socket', runtime.url)
    url.protocol = 'ws:'
    const ws = new WebSocket(url)
    const messages: string[] = []
    const received = (count: number) => new Promise<void>(resolve => {
      const check = () => { if (messages.length >= count) resolve(); else setTimeout(check, 5) }
      check()
    })
    ws.addEventListener('message', event => messages.push(String(event.data)))
    await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject) })
    ws.send('echo me')
    await received(2)
    expect(messages).toEqual(['ready /served/socket', 'echo me'])
    ws.close()
  } finally {
    await runtime.stop()
  }
  try {
    expect(await readFile(lifecycle, 'utf8')).toBe('db:start\ncontext:stop\ndb:stop\n')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

const invalid = [
  ['outside', 'Route outside ownership or unsupported: GET /elsewhere'],
  ['method', 'Route outside ownership or unsupported: ALL /served/any'],
  ['listener', 'must not set port; Monoripper owns the listener'],
  ['empty', 'needs routes or fetch'],
  ['both', 'Context must return the provided app or the result of serve()'],
  ['html', 'Route outside ownership or unsupported: ALL /served/page'],
] as const
for (const [mode, message] of invalid) {
  test(`a Bun.serve context with ${mode} options fails to start`, async () => {
    const starting = monoripper.serve({
      root,
      app: defineApp({ project: 'served-invalid', contexts: { invalid: { entry: './served-invalid.ts', owns: [{ method: 'GET', path: '/served/*' }] } } }),
      initial: { invalid: { replicas: 1 } }, http: { port: 0 }, env: { SERVED_MODE: mode },
    })
    await expect(starting).rejects.toMatchObject({ code: 'CONTEXT_START_FAILED' })
    await expect(starting).rejects.toThrow(message)
  })
}
