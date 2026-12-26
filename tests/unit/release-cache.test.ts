import { afterAll, beforeAll, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReleaseCache, keepReleases } from '../../src/release-cache'
import { sha256Digest } from '../../src/archive'
import { buildRelease, relabel, token, versionedApp } from '../helpers/releases'

let work: string, base: Uint8Array<ArrayBuffer>
beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), 'monoripper-cache-'))
  base = new Uint8Array(await readFile((await buildRelease(versionedApp('v1'))).file))
})
afterAll(() => rm(work, { recursive: true, force: true }))

const variants = (count: number) => Array.from({ length: count }, (_, index) => relabel(base, `r${index}`))
const cached = async (directory: string) => (await readdir(join(directory, 'shop'))).map(name => `sha256:${name}`).sort()
/** Imports archives with increasing last-use times, oldest first. */
async function filled(name: string, archives: Uint8Array[]) {
  const directory = join(work, name)
  const cache = await ReleaseCache.open(directory)
  const digests: string[] = []
  for (const [index, archive] of archives.entries()) {
    const release = await cache.importArchive(archive)
    await utimes(release.directory, new Date(1000 * (index + 1)), new Date(1000 * (index + 1)))
    digests.push(release.digest)
  }
  return { directory, cache, digests }
}

test('collect keeps releases in use and the most recently used others, and removes interrupted work', async () => {
  const { directory, cache, digests } = await filled('retention', variants(keepReleases + 4))
  await mkdir(join(directory, '.extract-crashed/entries'), { recursive: true })
  await mkdir(join(directory, '.delete-crashed/entries'), { recursive: true })
  await symlink('/nowhere', join(directory, `node_modules/elysia.${crypto.randomUUID()}`))
  const removed = await cache.collect('shop', () => [digests[0]!, digests[2]!])
  expect(removed.sort()).toEqual([digests[1]!, digests[3]!].sort())
  expect(await cached(directory)).toEqual([digests[0]!, digests[2]!, ...digests.slice(4)].sort())
  expect((await readdir(directory)).sort()).toEqual(['node_modules', 'shop'])
  expect((await readdir(join(directory, 'node_modules'))).sort()).toEqual(['elysia', 'monoripper'])
  // A release that stops being used becomes the newest rollback candidate, not the next one to go.
  expect((await cache.collect('shop', () => [])).sort()).toEqual([digests[4]!, digests[5]!].sort())
  expect(await cached(directory)).toContain(digests[0]!)
})

test('collect rechecks use before each removal and tolerates concurrent imports', async () => {
  const archives = variants(keepReleases + 3)
  const { directory, cache, digests } = await filled('race', archives)
  let reads = 0
  // The oldest digest becomes used after the scan, as when an assignment arrives during a collection.
  await cache.collect('shop', () => reads++ === 0 ? [] : [digests[0]!])
  expect(await cached(directory)).toContain(digests[0]!)
  await Promise.all(Array.from({ length: 4 }, async (_, round) => {
    const using = archives[round]!, digest = sha256Digest(using)
    const collecting = cache.collect('shop', () => [digest])
    const release = await cache.importArchive(using)
    await collecting
    expect(release.digest).toBe(digest)
  }))
  for (const archive of archives) {
    const release = await cache.importArchive(archive)
    expect((await stat(join(release.directory, 'manifest.json'))).size).toBeGreaterThan(0)
  }
  expect((await readdir(directory)).filter(name => name.startsWith('.'))).toEqual([])
})

test('a damaged release is downloaded again, or reported clearly without a registry', async () => {
  const digest = sha256Digest(base), directory = join(work, 'damaged')
  let downloads = 0
  const origin = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => { downloads++; return new Response(base) } })
  const open = () => ReleaseCache.open(directory, { url: origin.url.href, token: token() })
  try {
    const { directory: release, manifest } = await (await open()).ensure('shop', digest)
    const entry = join(release, manifest.contexts.api!.entry), manifestFile = join(release, 'manifest.json')
    const original = await readFile(entry, 'utf8')
    const damage: Record<string, () => Promise<unknown>> = {
      'empty entry': () => truncate(entry, 0),
      'missing entry': () => rm(entry),
      'entry changed without changing its size': () => writeFile(entry, original.replace('// @bun', '// @bum')),
      'truncated manifest': () => truncate(manifestFile, 10),
      'missing manifest': () => rm(manifestFile),
      'missing integrity record': () => rm(join(release, 'integrity.json')),
      'incomplete integrity record': async () => {
        const path = join(release, 'integrity.json')
        const integrity = JSON.parse(await readFile(path, 'utf8'))
        delete integrity[manifest.contexts.api!.entry]
        await chmod(path, 0o644)
        await writeFile(path, JSON.stringify(integrity))
        await rm(entry)
      },
      'empty directory': async () => { await rm(release, { recursive: true, force: true }); await mkdir(release) },
    }
    for (const [name, apply] of Object.entries(damage)) {
      for (const file of [entry, manifestFile]) await chmod(file, 0o644)
      await apply()
      await expect((await ReleaseCache.open(directory)).ensure('shop', digest), name).rejects.toMatchObject({ code: 'RELEASE_NOT_FOUND', message: expect.stringContaining('damaged') })
      const before = downloads
      await (await open()).ensure('shop', digest)
      expect(downloads, name).toBe(before + 1)
      expect(await readFile(entry, 'utf8'), name).toBe(original)
      await (await open()).ensure('shop', digest)
      expect(downloads, name).toBe(before + 1)
    }
    // A supplied archive repairs the cache as well, without a registry.
    await chmod(entry, 0o644)
    await truncate(entry, 0)
    await (await ReleaseCache.open(directory)).importArchive(base)
    expect(await readFile(entry, 'utf8')).toBe(original)
  } finally { await origin.stop(true) }
})

test('cancel ends a download from a hung registry', async () => {
  const hung = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: 0, fetch: () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(10)) } })) })
  try {
    const cache = await ReleaseCache.open(join(work, 'cancelled'), { url: hung.url.href, token: token() })
    const pending = cache.ensure('shop', sha256Digest(base))
    setTimeout(() => cache.cancel(), 100)
    await expect(pending).rejects.toMatchObject({ code: 'SHUTTING_DOWN' })
  } finally { await hung.stop(true) }
})
