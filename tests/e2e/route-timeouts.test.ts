import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monoripper, type Ownership, type Runtime } from '../../src/index'
import { closestRule, validateApp } from '../../src/ownership'
import { buildRelease, sdk } from '../helpers/releases'

const owns: Record<'api' | 'reports', Ownership[]> = {
  api: [{ method: '*', path: '/api/*' }, { method: 'GET', path: '/api/quick/*', requestTimeoutMs: 150 }, { method: 'GET', path: '/api/call', requestTimeoutMs: 3000 }],
  reports: [{ method: '*', path: '/reports/*', requestTimeoutMs: 3000 }],
}
const files = {
  'app.ts': `export default { project: 'limits', contexts: {
  api: { entry: './api.ts', owns: ${JSON.stringify(owns.api)} }, reports: { entry: './reports.ts', owns: ${JSON.stringify(owns.reports)} },
} }`,
  'api.ts': `import { defineContext, requestContext, services } from '{{sdk}}'
export default defineContext({ create: ({ serve }) => serve({ async fetch(request) {
  const { pathname } = new URL(request.url)
  if (pathname === '/api/call') return services.fetch('/reports/slow')
  if (pathname === '/api/call-bound') return services.fetch('/reports/slow', { request })
  if (pathname.endsWith('/budget')) return Response.json(requestContext(request).deadline - Date.now())
  await Bun.sleep(900)
  return new Response('done')
} }) })`,
  'reports.ts': `import { defineContext } from '{{sdk}}'
export default defineContext({ create: ({ serve }) => serve({ async fetch() { await Bun.sleep(900); return new Response('report') } }) })`,
}
const get = async (runtime: Runtime, path: string, init?: RequestInit) => { const response = await fetch(new URL(path, runtime.url), init); return [response.status, await response.text()] }
let root: string
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'monoripper-limits-'))
  for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content.replaceAll('{{sdk}}', sdk))
})
afterAll(() => rm(root, { recursive: true, force: true }))

test('a rule can raise or lower the time until response headers, also for services.fetch', async () => {
  const runtime = await monoripper.serve({ app: (await import(join(root, 'app.ts'))).default, root, initial: { api: { replicas: 1 }, reports: { replicas: 1 } }, http: { port: 0 }, lifecycle: { requestTimeoutMs: 600 } })
  try {
    const [report, api, quick, post, call, bound, budget, quickBudget] = await Promise.all([
      get(runtime, '/reports/slow'), get(runtime, '/api/slow'), get(runtime, '/api/quick/slow'), get(runtime, '/api/quick/x', { method: 'POST' }),
      get(runtime, '/api/call'), get(runtime, '/api/call-bound'), get(runtime, '/api/budget'), get(runtime, '/api/quick/budget'),
    ])
    expect(report).toEqual([200, 'report'])
    expect(api[0]).toBe(504)
    expect(quick[0]).toBe(504)
    expect(post[0]).toBe(504)
    expect(call).toEqual([200, 'report'])
    expect(bound[0]).toBe(504) // The caller's own route still has to answer in 600 ms.
    expect(Number(budget[1])).toBeGreaterThan(300)
    expect(Number(quickBudget[1])).toBeLessThanOrEqual(150)
  } finally { await runtime.stop() }
})

test('a release carries the limits of its rules', async () => {
  const built = await buildRelease(files)
  const runtime = await monoripper.serve({ release: built.file, root, initial: { api: { replicas: 1 }, reports: { replicas: 1 } }, http: { port: 0 }, lifecycle: { requestTimeoutMs: 600 }, dataDir: join(root, 'state') })
  try {
    expect(await Promise.all([get(runtime, '/reports/slow'), get(runtime, '/api/slow').then(([status]) => status)])).toEqual([[200, 'report'], 504])
  } finally { await runtime.stop() }
})

test('the closest rule decides: exact path, then longest prefix, then a named method', () => {
  const rules: Ownership[] = [{ method: '*', path: '/*' }, { method: '*', path: '/a/*' }, { method: 'POST', path: '/a/*' }, { method: '*', path: '/a/b' }, { method: 'GET', path: '/a/b/*' }]
  const index = (method: string, path: string) => rules.indexOf(closestRule(rules, method, path)!)
  expect([index('GET', '/x'), index('GET', '/a'), index('POST', '/a/x'), index('POST', '/a/b'), index('GET', '/a/b'), index('GET', '/a/b/c'), index('POST', '/a/b/c')]).toEqual([0, 1, 2, 3, 3, 4, 2])
  for (const requestTimeoutMs of [0, -1, 1.5, '100' as never, 2 ** 31]) {
    expect(() => validateApp({ project: 'p', contexts: { a: { entry: './a.ts', owns: [{ method: '*', path: '/a', requestTimeoutMs }] } } })).toThrow('Invalid requestTimeoutMs in a at /a')
  }
})
