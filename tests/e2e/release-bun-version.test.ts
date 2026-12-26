import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Cluster } from '../../src/cluster'
import { incompatibility } from '../../src/release'
import { ca, heartbeat } from '../helpers/cluster'
import { caFile, sdk, tls, token } from '../helpers/releases'

const built = { bun: '1.3.13', monoripper: 1, elysia: '1.4.30', platform: 'linux', arch: 'x64' }

test('a newer Bun of the same major runs a release; older ones, other majors and other mismatches are refused', () => {
  for (const bun of ['1.3.13', '1.3.14', '1.4.5', '1.10.0', '1.4.6-canary.1+abc']) expect(incompatibility(built, { ...built, bun }), bun).toBeUndefined()
  for (const bun of ['1.3.12', '1.2.99', '2.0.0', '0.9.0', '1.3.13-canary.1', 'x', '']) {
    expect(incompatibility(built, { ...built, bun }), bun).toBe(`Release was built for bun 1.3.13 and runs on that or a newer version of the same major; this runtime has ${bun}`)
  }
  for (const change of [{ monoripper: 2 }, { elysia: '1.4.31' }, { platform: 'darwin' }, { arch: 'arm64' }]) {
    expect(incompatibility(built, { ...built, ...change })).toContain(`Release was built for ${Object.keys(change)[0]} `)
  }
  const { elysia: _elysia, ...without } = built
  expect(incompatibility(built, without)).toBe('Release was built for elysia 1.4.30; this runtime has none')
  expect(incompatibility(without, built)).toBeUndefined()
  expect(incompatibility(built, undefined)).toBeDefined()
})

test('placement uses the same rule for node agents', async () => {
  const secret = token()
  const cluster = new Cluster({ tls: tls('server'), caFile, tokenEnv: 'UNUSED' }, secret, { project: 'shop', environment: 'development' }, async () => new Response())
  cluster.start()
  try {
    for (const [id, bun] of [['older', '1.3.12'], ['same', '1.3.13'], ['newer', '1.4.5'], ['major', '2.0.0']] as const) {
      const response = await fetch(new URL('/v1/nodes/heartbeat', cluster.url!), { method: 'POST', headers: { 'x-monoripper-cluster-token': secret }, tls: { ca },
        body: JSON.stringify(heartbeat(id, 'https://127.0.0.1:1/', { compatibility: { ...built, bun } })) })
      expect(response.status).toBe(200)
    }
    expect(cluster.placeable(built).map(node => node.id).sort()).toEqual(['newer', 'same'])
  } finally { await cluster.stop() }
})

const other = process.env.MONORIPPER_TEST_OTHER_BUN
test.skipIf(!other)(`a deployed release survives a Bun upgrade${other ? '' : ' (skipped: set MONORIPPER_TEST_OTHER_BUN to a second Bun binary of the same major)'}`, async () => {
  const versionOf = async (bun: string) => (await new Response(Bun.spawn([bun, '--version'], { stdout: 'pipe' }).stdout).text()).trim()
  const versions: Record<string, string> = { [process.execPath]: await versionOf(process.execPath), [other!]: await versionOf(other!) }
  const [from, to] = [process.execPath, other!].sort((a, b) => Bun.semver.order(versions[a]!, versions[b]!)) as [string, string]
  expect(Bun.semver.order(versions[from]!, versions[to]!)).toBe(-1)
  const work = await mkdtemp(join(tmpdir(), 'monoripper-upgrade-'))
  const cli = join(import.meta.dir, '../../src/cli.ts')
  const serve = async (bun: string, config: string) => {
    const child = Bun.spawn([bun, cli, 'serve', '--config', config], { cwd: work, stdout: 'pipe', stderr: 'pipe' })
    const { value } = await child.stdout.getReader().read()
    return { child, url: value && JSON.parse(new TextDecoder().decode(value).split('\n')[0]!).url as string | undefined }
  }
  const pack = async (bun: string, out: string) => expect(await Bun.spawn([bun, cli, 'pack', '--app', 'app.ts', '--out', out], { cwd: work, stdout: 'ignore', stderr: 'inherit' }).exited).toBe(0)
  try {
    await writeFile(join(work, 'app.ts'), `export default { project: 'upgrade', contexts: { a: { entry: './a.ts', owns: [{ method: '*', path: '/a/*' }] } } }\n`)
    await writeFile(join(work, 'a.ts'), `import { defineContext } from '${sdk}'\nexport default defineContext({ create: ({ serve }) => serve({ routes: { '/a/bun': () => new Response(Bun.version) } }) })\n`)
    for (const [bun, name] of [[from, 'old'], [to, 'new']] as const) {
      await pack(bun, `${name}.tar.gz`)
      await writeFile(join(work, `${name}.config.ts`), `export default { release: './${name}.tar.gz', dataDir: './${name}-state', initial: { a: { replicas: 1 } }, http: { port: 0 } }\n`)
    }
    // The same state directory, first under the version that built the release, then under the newer one.
    for (const bun of [from, to]) {
      const { child, url } = await serve(bun, 'old.config.ts')
      try {
        expect(url).toBeDefined()
        expect(await fetch(new URL('/a/bun', url)).then(response => response.text())).toBe(versions[bun]!)
      } finally { child.kill('SIGTERM'); await child.exited }
    }
    const refused = await serve(from, 'new.config.ts')
    expect(await refused.child.exited).toBe(1)
    expect(await new Response(refused.child.stderr).text()).toContain(`RELEASE_INCOMPATIBLE: Release was built for bun ${versions[to]}`)
  } finally { await rm(work, { recursive: true, force: true }) }
}, 60_000)
