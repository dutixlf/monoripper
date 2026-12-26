import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startRegistry } from '../../src/index'
import { listenGrpc } from '../../src/grpc'
import { controlService } from '../../src/control-protocol'
import { app, root, until } from '../helpers/control'
import { buildRelease, freePort, token, versionedApp } from '../helpers/releases'

const project = join(import.meta.dir, '../..')
const env: Record<string, string> = { USAGE_CONTROL: token(), USAGE_READ: token(), USAGE_WRITE: token() }
let work: string, trap: Server, connections = 0, trapAddress: string
beforeAll(async () => {
  Object.assign(process.env, env)
  work = await mkdtemp(join(tmpdir(), 'monoripper-usage-'))
  trap = createServer(socket => { connections++; socket.destroy() })
  await new Promise<void>(resolve => trap.listen(0, '127.0.0.1', resolve))
  trapAddress = `127.0.0.1:${(trap.address() as { port: number }).port}`
})
afterAll(async () => {
  for (const name of Object.keys(env)) delete process.env[name]
  trap.close()
  await rm(work, { recursive: true, force: true })
})
async function cli(args: string[], extra: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, 'src/cli.ts', ...args], { cwd: project, env: { ...process.env, ...extra }, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { stdout, stderr, code }
}
const target = (address = trapAddress) => ['--controller', address, '--project', 'control-test', '--token-env', 'USAGE_CONTROL']

test('version and help go to stdout and exit with 0', async () => {
  const version = JSON.parse(await readFile(join(project, 'package.json'), 'utf8')).version
  expect(await cli(['--version'])).toEqual({ stdout: `${version}\n`, stderr: '', code: 0 })
  for (const args of [['--help'], ['scale', '--help'], ['deploy', '--release', 'x', '--help']]) {
    const result = await cli(args)
    expect(result).toMatchObject({ stderr: '', code: 0 })
    expect(result.stdout).toStartWith(`monoripper ${args.length > 1 ? args[0] : 'serve'}`)
  }
})

test('invalid commands and options exit with 2 before any connection, without a stack trace', async () => {
  const digest = 'sha256:' + 'a'.repeat(64)
  const cases: [string[], RegExp][] = [
    [['bogus'], /Unknown command: bogus/],
    [['constructor'], /Unknown command/],
    [['status', '--bogus', ...target()], /--bogus/],
    [['status', '--project', 'x'], /--controller is required/],
    [['scale', ...target(), '--context', 'invalid.name', '--replicas', '1'], /--context/],
    [['autoscale', ...target(), '--context', '../api', '--disable'], /--context/],
    [['status', ...target(), '--environment', ''], /--environment/],
    [['scale', ...target(), '--context', 'api', '--replicas', 'abc'], /--replicas must be an integer from 0 to 64, got "abc"/],
    [['scale', ...target(), '--context', 'api', '--replicas', ''], /--replicas must be an integer/], // Number('') is 0.
    [['scale', ...target(), '--context', 'api', '--replicas', '65'], /--replicas/],
    [['scale', ...target(), '--context', 'api', '--replicas', '1', '--expected-revision', 'x'], /--expected-revision/],
    [['scale', ...target(), '--context', 'api', '--replicas', '1', '--timeout-ms', '0'], /--timeout-ms/],
    [['autoscale', ...target(), '--context', 'api'], /--min is required/],
    [['autoscale', ...target(), '--context', 'api', '--min', '3', '--max', '2', '--target-in-flight', '1'], /--min must not exceed --max/],
    [['autoscale', ...target(), '--context', 'api', '--disable', '--min', '3'], /either --disable/],
    [['deploy', ...target(), '--release', digest, '--contexts', 'api,api'], /--contexts/],
    [['deploy', ...target(), '--release', digest, '--contexts', 'api', '--replicas', '1.5'], /--replicas/],
    [['deploy', ...target(), '--release', digest, '--contexts', 'api', '--request-id', 'has space'], /--request-id/],
    [['deploy', ...target(), '--release', join(project, 'package.json'), '--contexts', 'api'], /--release needs a digest/],
    [['deploy', ...target(), '--release', join(work, 'absent.json'), '--contexts', 'api'], /Cannot read --release.*absent\.json/],
    [['operation', ...target()], /--id is required/],
    [['status', ...target('controller.example:50051')], /loopback/],
    [['serve', '--config', 'examples/local/monoripper.config.ts', '--port', 'abc'], /--port must be an integer from 0 to 65535/],
    [['publish', '--registry', `http://${trapAddress}/`], /publish takes 1 file/],
  ]
  const results = await Promise.all(cases.map(([args]) => cli(args)))
  for (const [index, [args, message]] of cases.entries()) {
    const label = args.join(' ')
    expect(results[index]!.stderr, label).toMatch(message)
    expect(results[index]!.stderr, label).not.toMatch(/\n\s+at /)
    expect(results[index], label).toMatchObject({ stdout: '', code: 2 })
  }
  expect(connections).toBe(0)
}, 30_000)

test('runtime failures exit with 1 and name the problem', async () => {
  const absent = await cli(['serve', '--config', join(work, 'absent.config.ts')])
  expect(absent).toMatchObject({ stdout: '', code: 1 })
  expect(absent.stderr).toContain('absent.config.ts')
  await writeFile(join(work, 'broken.config.ts'), 'export default {\n')
  const broken = await cli(['serve', '--config', join(work, 'broken.config.ts')])
  expect(broken.code).toBe(1)
  expect(broken.stderr).toMatch(/Expected|Unexpected/)
  for (const args of [['status'], ['scale', '--context', 'api', '--replicas', '1', '--wait']]) {
    const down = await cli([...args, ...target(`127.0.0.1:${freePort()}`)])
    expect(down).toMatchObject({ stdout: '', code: 1 })
    expect(down.stderr).toContain('UNAVAILABLE')
    expect(down.stderr).not.toMatch(/\n\s+at /)
  }
})

test('check reports JSON on stdout and diagnostics on stderr', async () => {
  const ok = await cli(['check', '--app', 'examples/local/app.ts'])
  expect(ok.code).toBe(0)
  expect(JSON.parse(ok.stdout)).toEqual({ status: 'PASS', diagnostics: [] })
  await writeFile(join(work, 'app.ts'), `export default { project: 'x', contexts: { a: { entry: './a.ts', owns: [] } } }\n`)
  await writeFile(join(work, 'a.ts'), `import './absent'\n`)
  const failed = await cli(['check', '--app', join(work, 'app.ts')])
  expect(failed.code).toBe(1)
  expect(JSON.parse(failed.stdout)).toMatchObject({ status: 'FAIL', diagnostics: [{ code: 'UNRESOLVED_IMPORT', line: 1 }] })
  expect(failed.stderr).toContain('UNRESOLVED_IMPORT')
})

test('a --wait that times out prints the operation and a resume command that works', async () => {
  // A control server whose operation finishes only when the test says so.
  let phase = 'applying'
  const operation = () => ({ id: '00000000-0000-4000-8000-000000000001', requestId: 'r', context: 'api', replicas: 1, revision: 1, phase, createdAt: 1, updatedAt: 1 })
  const server = await listenGrpc({ host: '127.0.0.1', port: 0, methods: [
    [controlService.GetStatus, () => ({ project: 'control-test', environment: 'development', revision: 0, persistent: true, healthy: true, contexts: [], workers: [] })],
    [controlService.SetContext, operation], [controlService.GetOperation, operation],
  ] })
  const address = target(`127.0.0.1:${server.port}`)
  try {
    for (const args of [['deploy', '--release', 'sha256:' + 'a'.repeat(64), '--contexts', 'api'], ['scale', '--context', 'api', '--replicas', '1'], ['operation', '--id', operation().id]]) {
      phase = 'applying'
      const waited = await cli([...args, ...address, '--wait', '--timeout-ms', '100'])
      expect(waited.code, args[0]).toBe(3)
      const result = JSON.parse(waited.stdout)
      expect(args[0] === 'deploy' ? result.operations[0] : result).toMatchObject({ id: operation().id, phase: 'applying' })
      const resume = waited.stderr.split('\n').map(line => line.trim()).find(line => line.startsWith('monoripper operation '))!
      phase = 'succeeded'
      const resumed = await cli(resume.split(' ').slice(1))
      expect(resumed.code).toBe(0)
      expect(JSON.parse(resumed.stdout).phase).toBe('succeeded')
    }
    phase = 'failed'
    expect((await cli(['operation', '--id', operation().id, ...address, '--wait'])).code).toBe(1)
  } finally { server.close() }
}, 20_000)

test('a silent GetOperation cannot outlast --timeout-ms by a full RPC deadline or trigger another poll', async () => {
  const operation = { id: crypto.randomUUID(), requestId: 'r', context: 'api', replicas: 1, revision: 1, phase: 'accepted', createdAt: 1, updatedAt: 1 }
  let calls = 0
  const server = await listenGrpc({ host: '127.0.0.1', port: 0, methods: [
    [controlService.SetContext, () => operation], [controlService.GetOperation, () => { calls++; return new Promise(() => {}) }],
  ] })
  try {
    const start = performance.now()
    const result = await cli(['scale', ...target('127.0.0.1:' + server.port), '--context', 'api', '--replicas', '1', '--expected-revision', '0', '--wait', '--timeout-ms', '100'])
    expect(result.code).toBe(3)
    expect(JSON.parse(result.stdout)).toMatchObject(operation)
    expect(result.stderr).toContain('monoripper operation')
    expect(performance.now() - start).toBeLessThan(3000)
    expect(calls).toBe(1)
  } finally { server.close() }
}, 15_000)

test('releases and unpublish manage a registry from the command line', async () => {
  const registry = await startRegistry({ dataDir: join(work, 'registry'), projects: { shop: { readTokenEnv: 'USAGE_READ', writeTokenEnv: 'USAGE_WRITE' } } })
  try {
    const built = await buildRelease(versionedApp('v1'), '1.0.0')
    const at = ['--registry', registry.url.href]
    const record = join(work, 'release.json')
    expect((await cli(['publish', built.file, ...at, '--token-env', 'USAGE_WRITE', '--output', record])).code).toBe(0)
    const listed = await cli(['releases', ...at, '--project', 'shop', '--token-env', 'USAGE_READ'])
    expect(JSON.parse(listed.stdout)).toMatchObject({ project: 'shop', releases: [{ digest: built.digest, label: '1.0.0' }] })
    const refused = await cli(['unpublish', ...at, '--project', 'shop', '--release', record, '--token-env', 'USAGE_READ'])
    expect(refused).toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('UNAUTHENTICATED') })
    const removed = await cli(['unpublish', ...at, '--project', 'shop', '--release', record, '--token-env', 'USAGE_WRITE'])
    expect(JSON.parse(removed.stdout)).toEqual({ project: 'shop', digest: built.digest, deleted: true })
  } finally { await registry.stop() }
}, 20_000)

test('an HTTP proxy in the environment receives no loopback traffic', async () => {
  let proxied = 0
  const proxy = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => { proxied++; return new Response('proxy', { status: 502 }) } })
  const config = join(work, 'proxied.config.ts')
  await writeFile(join(work, 'proxied.app.ts'), `export default ${JSON.stringify({ ...app, contexts: { api: { ...app.contexts.api!, entry: join(root, 'api.ts') } } })}`)
  await writeFile(config, `export default ${JSON.stringify({ app: './proxied.app.ts', initial: { api: { replicas: 1 } }, http: { port: 0 } })}`)
  const child = Bun.spawn([process.execPath, 'src/cli.ts', 'serve', '--config', config], { cwd: project, env: { ...process.env, HTTP_PROXY: proxy.url.href, http_proxy: proxy.url.href, NO_PROXY: 'example.com' }, stdout: 'pipe', stderr: 'inherit' })
  try {
    const { value } = await child.stdout.getReader().read()
    expect(value).toBeDefined()
    const { url } = JSON.parse(new TextDecoder().decode(value).split('\n')[0]!)
    // This process has no proxy configured, so the request goes straight to the gateway, and the gateway to its worker.
    expect((await fetch(url)).status).toBe(404)
    expect((await fetch(new URL('/api/anything', url))).status).not.toBe(502)
    expect(proxied).toBe(0)
  } finally { child.kill('SIGTERM'); await child.exited; await proxy.stop(true) }
}, 20_000)

test('SIGTERM during a bootstrap download from a hung registry stops the runtime promptly', async () => {
  let requested!: () => void
  const started = new Promise<void>(resolve => { requested = resolve })
  const hung = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: 0, fetch: () => { requested(); return new Promise<Response>(() => {}) } })
  const config = join(work, 'hung.config.ts')
  await writeFile(config, `export default ${JSON.stringify({ release: 'shop@sha256:' + 'a'.repeat(64), registry: { url: hung.url.href, tokenEnv: 'USAGE_READ' }, dataDir: join(work, 'hung'), initial: {}, http: { port: 0 } })}`)
  const child = Bun.spawn([process.execPath, 'src/cli.ts', 'serve', '--config', config], { cwd: project, env: { ...process.env }, stdout: 'ignore', stderr: 'pipe' })
  try {
    await started
    const before = performance.now()
    child.kill('SIGTERM')
    expect(await child.exited).toBe(0)
    expect(performance.now() - before).toBeLessThan(5000)
  } finally { if (child.exitCode === null) child.kill('SIGKILL'); await hung.stop(true) }
}, 20_000)

test('an interrupted pack leaves no temporary files and no archive', async () => {
  const source = join(work, 'interrupted'), temporary = join(work, 'temporary')
  await mkdir(source)
  await mkdir(temporary)
  await writeFile(join(source, 'app.ts'), `export default { project: 'x', contexts: { a: { entry: './a.ts', owns: [] } } }\n`)
  await writeFile(join(source, 'a.ts'), `export default { create: ({ serve }) => serve({ fetch: () => new Response() }) }\n`)
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    const child = Bun.spawn([process.execPath, 'src/cli.ts', 'pack', '--app', join(source, 'app.ts'), '--out', join(source, 'x.tar.gz')],
      { cwd: project, env: { ...process.env, TMPDIR: temporary }, stdout: 'ignore', stderr: 'ignore' })
    await until(async () => (await readdir(temporary)).length > 0)
    child.kill(signal)
    expect(await child.exited).toBe(code)
    expect(await readdir(temporary)).toEqual([])
    expect((await readdir(source)).sort()).toEqual(['a.ts', 'app.ts'])
  }
})
