import { afterAll, beforeAll, expect, test } from 'bun:test'
import { copyFile, mkdir, mkdtemp, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectControl } from '../../src/index'
import { until } from '../helpers/control'

const cli = join(import.meta.dir, '../../src/cli.ts'), sdk = JSON.stringify(join(import.meta.dir, '../../src/index'))
const supported = Bun.semver.order(Bun.version, '1.5.0') >= 0
const token = crypto.randomUUID() + crypto.randomUUID()
let root: string, source: string
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'monoripper-compile-'))
  source = join(root, 'source')
  await mkdir(source)
  await symlink(join(import.meta.dir, '../../node_modules'), join(source, 'node_modules'))
  const files: Record<string, string> = {
    'tsconfig.json': '{ "compilerOptions": { "strict": true, "module": "ESNext", "moduleResolution": "Bundler", "skipLibCheck": true, "types": [] } }',
    'monoripper.config.ts': `import { defineConfig } from ${sdk}
export default defineConfig({ app: './app.ts', initial: { shop: { replicas: 2 }, live: { replicas: 1 }, jobs: { replicas: 1 } }, http: { port: 0 }, admin: { port: 0 },
  services: { claims: ['sub'] }, control: { port: 0, tokenEnv: 'COMPILE_CONTROL_TOKEN' }, dataDir: './state', env: { FROM_CONFIG: Bun.env.COMPILE_VALUE ?? 'unset' } })`,
    'app.ts': `import { defineApp } from ${sdk}
export default defineApp({ project: 'compiled', resources: { store: { entry: './store.ts', contexts: ['shop'] } }, contexts: {
  shop: { entry: './shop.ts', owns: [{ method: '*', path: '/shop/*' }], resources: ['store'] },
  live: { entry: './live.ts', owns: [{ method: 'GET', path: '/live/*' }] },
  jobs: { entry: './jobs.ts', owns: [] } } })`,
    'store.ts': `import { defineResource } from ${sdk}
export default defineResource({ start: ({ context }) => ({ owner: context }) })`,
    'shop.ts': `import { defineContext } from ${sdk}
import { Elysia, t } from 'elysia'
export default defineContext({ create: ({ app, resources }) => app
  .use(new Elysia().get('/shop/info', () => ({ pid: process.pid, owner: resources.get<{ owner: string }>('store').owner, value: Bun.env.FROM_CONFIG, control: Bun.env.COMPILE_CONTROL_TOKEN })))
  .get('/shop/page', () => Bun.file(new URL('./page.html', import.meta.url)).text())
  .post('/shop/order', ({ body }) => ({ total: body.price * 2 }), { body: t.Object({ price: t.Number() }) }) })`,
    'live.ts': `import { defineContext, requestContext, services } from ${sdk}
export default defineContext({ metrics: () => 'live_up 1\\n', create: ({ serve }) => serve({
  routes: { '/live/call': { GET: async request => { const response = await services.fetch('/shop/info', { request }); return Response.json({ caller: requestContext(request).traceId.length, info: await response.json() }) } } },
  fetch: (request, server) => server.upgrade(request) ? undefined : new Response('no', { status: 400 }),
  websocket: { message(ws, message) { ws.send('echo ' + message) } } }) })`,
    'jobs.ts': `import { defineContext } from ${sdk}
export default defineContext({ create: ({ serve }) => serve({ fetch: () => new Response() }) })`,
    'page.html': '<p>embedded</p>',
    'main.ts': `import { serve } from ${sdk}
import app from './app'
await serve({ app, initial: { jobs: { replicas: 1 } }, http: { port: 0 } })`,
  }
  for (const [name, text] of Object.entries(files)) await writeFile(join(source, name), text)
})
afterAll(() => rm(root, { recursive: true, force: true }))

async function run(cmd: string[], cwd: string) {
  const child = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { stdout, stderr, code }
}
const compile = (...args: string[]) => run([process.execPath, cli, 'compile', ...args], source)
/** Warnings about the app and the runtime itself; Bun also reports optional dependencies of installed packages. */
const warnings = (stderr: string) => stderr.split('\n').filter(line => line.startsWith('warning: ') && !line.includes('/node_modules/'))
async function launch(directory: string, ...args: string[]) {
  const child = Bun.spawn(['./app', ...args], { cwd: directory, env: { ...process.env, COMPILE_CONTROL_TOKEN: token, COMPILE_VALUE: 'at run time' }, stdout: 'pipe', stderr: 'inherit' })
  const { value } = await child.stdout.getReader().read()
  if (!value) throw new Error(`The executable exited with ${await child.exited}`)
  return { child, info: JSON.parse(new TextDecoder().decode(value).split('\n')[0]!) as { url: string; adminUrl: string; controlAddress: string; workers: { context: string; pid: number }[] } }
}

test.skipIf(supported)('compile names the Bun version it needs', async () => {
  const { code, stderr } = await compile('--config', 'monoripper.config.ts', '--out', join(root, 'old'))
  expect([code, stderr]).toEqual([1, `UNSUPPORTED_BUN: monoripper compile needs Bun 1.5.0 or newer; this is ${Bun.version}\n`])
})

test.if(supported)('an executable serves the whole app without its source, recovers and stops cleanly', async () => {
  const built = await compile('--config', 'monoripper.config.ts', '--out', join(root, 'app'), '--asset', 'page.html')
  expect(built.code).toBe(0)
  expect(warnings(built.stderr)).toEqual([])
  expect(JSON.parse(built.stdout)).toMatchObject({ project: 'compiled', bun: Bun.version, file: join(root, 'app') })
  expect(await Bun.file(join(root, 'app')).text().then(text => text.includes('typescriptServices'))).toBe(false)
  const work = join(root, 'work')
  await mkdir(work)
  await copyFile(join(root, 'app'), join(work, 'app'))
  const hidden = join(root, 'hidden')
  await run(['mv', source, hidden], root) // Whatever still reads the source tree fails from here on.
  try {
    const { child, info } = await launch(work)
    const get = async (path: string, init?: RequestInit) => { const response = await fetch(new URL(path, info.url), init); return { status: response.status, body: await response.text() } }
    try {
      expect(info.workers.map(worker => worker.context).sort()).toEqual(['jobs', 'live', 'shop', 'shop'])
      const shop = JSON.parse((await get('/shop/info')).body)
      expect(shop).toEqual({ pid: expect.any(Number), owner: 'shop', value: 'at run time', control: '' })
      expect(info.workers.some(worker => worker.pid === shop.pid)).toBe(true)
      expect(await get('/shop/page')).toEqual({ status: 200, body: '<p>embedded</p>' })
      const order = (price: unknown) => get('/shop/order', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ price }) })
      expect(await order(21)).toEqual({ status: 200, body: '{"total":42}' })
      expect((await order('x')).status).toBe(422)
      expect(JSON.parse((await get('/live/call')).body)).toMatchObject({ caller: 32, info: { owner: 'shop' } })
      const socket = new WebSocket(new URL('/live/socket', info.url.replace('http', 'ws')))
      const echoed = new Promise(resolve => { socket.onmessage = event => resolve(event.data) })
      socket.onopen = () => socket.send('hello')
      expect(await echoed).toBe('echo hello')
      socket.close()
      expect(await (await fetch(new URL('/-/metrics', info.adminUrl))).text()).toContain('live_up{')
      // A deploy that replaces the file must not mix versions: recovery and scaling go on with the running one.
      await unlink(join(work, 'app'))
      const client = await connectControl({ address: info.controlAddress, token, project: 'compiled' })
      try {
        const operation = await client.setContext({ context: 'jobs', replicas: 2, requestId: 'scale', expectedRevision: (await client.getStatus()).revision })
        expect((await client.waitOperation(operation.id)).phase).toBe('succeeded')
        const victim = info.workers.find(worker => worker.context === 'live')!.pid
        process.kill(victim, 'SIGKILL')
        await until(async () => (await client.getStatus()).workers.some(worker => worker.context === 'live' && worker.ready && worker.pid !== victim))
      } finally { client.close() }
    } finally { child.kill('SIGTERM') }
    expect(await child.exited).toBe(0)
    expect(await readdir(work)).toEqual(['state'])
    // The state file is the one a source-mode runtime writes, and the next start continues from it.
    await copyFile(join(root, 'app'), join(work, 'app'))
    const again = await launch(work)
    again.child.kill('SIGTERM')
    expect(again.info.workers.filter(worker => worker.context === 'jobs').length).toBe(2)
    expect(await again.child.exited).toBe(0)
    expect(await run(['./app', '--port', '70000'], work)).toMatchObject({ code: 2, stderr: expect.stringContaining('INVALID_COMMAND: --port') })
    expect(await run(['./app', '--monoripper-worker'], work)).toMatchObject({ code: 2, stdout: '' })
  } finally { await run(['mv', hidden, source], root) }
}, 120_000)

test.if(supported)('serve() in an executable built without monoripper compile fails instead of starting itself again and again', async () => {
  const out = join(root, 'plain')
  expect(await run([process.execPath, 'build', '--compile', join(source, 'main.ts'), '--external', 'typescript', '--outfile', out], source)).toMatchObject({ code: 0 })
  const { code, stderr } = await run([out], source)
  expect(code).toBe(1)
  expect(stderr).toContain('build it with `monoripper compile`')
}, 60_000)

test.if(supported)('compile warns about a file that the app reads and the executable does not contain', async () => {
  const { code, stderr } = await compile('--config', 'monoripper.config.ts', '--out', join(root, 'incomplete'))
  expect(code).toBe(0)
  expect(warnings(stderr)).toEqual([expect.stringMatching(/shop\.ts:\d+:\d+ .*page\.html/)])
}, 60_000)

test.if(supported)('compile reports type errors, import violations and release configs, and leaves no file behind', async () => {
  const attempt = async (files: Record<string, string>, config = 'bad.config.ts') => {
    for (const [name, text] of Object.entries(files)) await writeFile(join(source, name), text)
    const { code, stderr } = await compile('--config', config, '--out', join(root, 'bad'))
    expect((await readdir(root)).filter(name => name.startsWith('bad'))).toEqual([])
    return `${code} ${stderr}`
  }
  const config = `export default { app: './bad.ts', initial: {} }`
  const app = (entry: string) => `export default { project: 'bad', contexts: { shop: { entry: './shop.ts', owns: [] }, bad: { entry: '${entry}', owns: [] } } }`
  expect(await attempt({ 'bad.config.ts': config, 'bad.ts': app('./typed.ts'), 'typed.ts': 'const port: number = "3000"\nexport default { create() { return port } }' })).toMatch(/^1 COMPILE_FAILED: .*typed\.ts:1:7 .*TS2322/)
  expect(await attempt({ 'bad.ts': app('./crossing.ts'), 'crossing.ts': "import './shop'\nexport default { create() {} }" })).toMatch(/^1 COMPILE_CHECK_FAILED: crossing\.ts:1:1 IMPORT_BOUNDARY_VIOLATION/)
  expect(await attempt({ 'bad.config.ts': "export default { release: './x.tar.gz', initial: {} }" })).toMatch(/^2 INVALID_CONFIG: compile needs a source-mode config/)
}, 60_000)
