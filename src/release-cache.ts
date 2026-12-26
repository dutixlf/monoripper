import { chmod, mkdir, open, readdir, readFile, readlink, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { existsSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MonoripperError, type AppDefinition } from './definitions'
import { defaultArchiveLimits, safeArchivePath, sha256Digest, validDigest } from './archive'
import { assertCompatible, elysiaDirectory, inspectRelease, releaseApp, validateReleaseManifest, type ReleaseManifest } from './release'
import { downloadRelease, type RegistryEndpoint } from './registry-client'
import { logEvent, type LogFormat } from './log'

export interface CachedRelease { digest: string; manifest: ReleaseManifest; directory: string; app: AppDefinition }
const fail = (code: string, message: string): never => { throw new MonoripperError(code, message) }
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code ?? ''

/** Unused releases kept for a fast rollback, on top of every release in use. Older ones are downloaded again on demand. */
export const keepReleases = 5
/** Size and hash of every extracted file. A release cannot contain this name: its files live under entries/, chunks/ and assets/. */
const integrityFile = 'integrity.json'
type Integrity = Record<string, { bytes: number; sha256: string }>

async function syncDirectory(path: string) {
  const handle = await open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}
/** Leaves an up-to-date file alone, so a restart with a full disk still works. */
async function writeIfChanged(path: string, content: string) {
  if (await readFile(path, 'utf8').catch(() => undefined) === content) return
  const temporary = `${path}.${crypto.randomUUID()}`
  try { await writeFile(temporary, content); await rename(temporary, path) } finally { await rm(temporary, { force: true }) }
}

/**
 * Read-only extracted releases at `<directory>/<project>/<hex>`. The cache root also links the runtime's Elysia, if any, and
 * Monoripper SDK, so release code resolves the same module instances as the worker without installing anything.
 * One controller or node agent owns the directory; `collect` would delete another process's unfinished work.
 */
export class ReleaseCache {
  private pending = new Map<string, Promise<CachedRelease>>()
  /** Releases whose content was hashed by this process; later loads compare sizes only. */
  private verified = new Set<string>()
  /** Names in the cache root this process is still writing or deleting. */
  private working = new Set<string>()
  private collecting: Promise<unknown> = Promise.resolve()
  private abort = new AbortController()
  private constructor(readonly directory: string, private registry?: RegistryEndpoint, private maxArchiveBytes = defaultArchiveLimits.maxArchiveBytes) {}

  static async open(directory: string, registry?: RegistryEndpoint, maxArchiveBytes?: number): Promise<ReleaseCache> {
    await mkdir(join(directory, 'node_modules'), { recursive: true, mode: 0o755 })
    const link = join(directory, 'node_modules/elysia'), elysia = elysiaDirectory()
    if (!elysia) await rm(link, { force: true })
    else if (await readlink(link).catch(() => undefined) !== elysia) {
      const temporary = `${link}.${crypto.randomUUID()}`
      try { await symlink(elysia, temporary, 'dir'); await rename(temporary, link) } finally { await rm(temporary, { force: true }) }
    }
    const sdk = join(directory, 'node_modules/monoripper')
    await mkdir(sdk, { recursive: true })
    const index = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './index.ts' : './index.js', import.meta.url))
    await writeIfChanged(join(sdk, 'package.json'), JSON.stringify({ name: 'monoripper', type: 'module', exports: { '.': './index.js' } }))
    await writeIfChanged(join(sdk, 'index.js'), `export * from ${JSON.stringify(index)}\n`)
    return new ReleaseCache(directory, registry, maxArchiveBytes)
  }

  path(project: string, digest: string) { return join(this.directory, project, digest.slice('sha256:'.length)) }

  /** Aborts downloads and ends a running collection: after a shutdown another process may own the directory. The cache stays readable. */
  cancel() { this.abort.abort() }

  /** A complete cached release starts without the registry; a missing or damaged one is downloaded from the configured origin only. */
  ensure(project: string, digest: string): Promise<CachedRelease> {
    if (!validDigest(digest)) return Promise.reject(new MonoripperError('INVALID_ARGUMENT', 'Invalid release digest'))
    return this.once(project, digest, async () => {
      const cached = await this.load(project, digest)
      if (cached) return cached
      if (!this.registry) {
        return fail('RELEASE_NOT_FOUND', existsSync(this.path(project, digest))
          ? `The cached copy of release ${digest} is damaged and no registry is configured to replace it`
          : `Release ${digest} is not cached and no registry is configured`)
      }
      return this.store(await downloadRelease(this.registry, project, digest, this.maxArchiveBytes, { signal: this.abort.signal }), project)
    })
  }

  /** Imports a local archive, for example a bootstrap release supplied with the container. Repairs a damaged cached copy. */
  async importArchive(archive: Uint8Array, project?: string): Promise<CachedRelease> {
    const { manifest, digest } = inspectRelease(archive)
    return this.once(manifest.project, digest, async () => await this.load(manifest.project, digest) ?? this.store(archive, project))
  }

  /**
   * Deletes releases that are neither in use nor among the `keepReleases` most recently used others, and leftovers of
   * interrupted extractions and deletions. `inUse` is read again in the same tick as each removal, so a digest that
   * becomes used while this runs stays. A removal starts with a rename: a crash leaves no half-deleted release.
   */
  collect(project: string, inUse: () => Iterable<string>): Promise<string[]> {
    const work = this.collecting.then(() => this.sweep(project, inUse))
    this.collecting = work.catch(() => {})
    return work
  }

  private async sweep(project: string, inUse: () => Iterable<string>): Promise<string[]> {
    for (const name of await readdir(this.directory)) {
      if (/^\.(extract|delete)-/.test(name) && !this.working.has(name)) await rm(join(this.directory, name), { recursive: true, force: true })
    }
    const links = join(this.directory, 'node_modules')
    for (const name of await readdir(links)) if (/^elysia\.[a-f0-9-]{36}$/.test(name)) await rm(join(links, name), { force: true })
    const used = new Set(inUse()), now = new Date()
    const others: { project: string; digest: string; usedAt: number }[] = []
    for (const owner of await readdir(this.directory, { withFileTypes: true })) {
      if (!owner.isDirectory() || owner.name.startsWith('.')) continue
      for (const hex of await readdir(join(this.directory, owner.name))) {
        const digest = `sha256:${hex}`
        if (!validDigest(digest)) continue
        // The directory mtime records the last use, so the release a deployment replaces is the first rollback candidate.
        try {
          if (owner.name === project && used.has(digest)) await utimes(this.path(project, digest), now, now)
          else others.push({ project: owner.name, digest, usedAt: (await stat(this.path(owner.name, digest))).mtimeMs })
        } catch (error) { if (errorCode(error) !== 'ENOENT') throw error } // A damaged copy is being replaced right now.
      }
    }
    const removed: string[] = []
    for (const item of others.sort((a, b) => b.usedAt - a.usedAt).slice(keepReleases)) {
      if (this.abort.signal.aborted) break
      if (this.pending.has(`${item.project}\0${item.digest}`) || (item.project === project && new Set(inUse()).has(item.digest))
        || !existsSync(this.path(item.project, item.digest))) continue
      await this.discard(this.path(item.project, item.digest))
      removed.push(item.digest)
    }
    return removed
  }

  /** Withdraws the path synchronously, then deletes the content. */
  private async discard(directory: string) {
    const name = `.delete-${crypto.randomUUID()}`
    this.working.add(name)
    try {
      renameSync(directory, join(this.directory, name))
      this.verified.delete(directory)
      await rm(join(this.directory, name), { recursive: true, force: true })
    } finally { this.working.delete(name) }
  }

  private once(project: string, digest: string, run: () => Promise<CachedRelease>): Promise<CachedRelease> {
    const key = `${project}\0${digest}`
    const running = this.pending.get(key)
    if (running) return running
    const work = run()
    this.pending.set(key, work)
    work.finally(() => this.pending.delete(key)).catch(() => {})
    return work
  }

  /** Undefined for an absent or damaged release. A crash or a full disk can lose content that a rename already published. */
  private async load(project: string, digest: string): Promise<CachedRelease | undefined> {
    const directory = this.path(project, digest)
    let manifest: unknown
    try {
      const integrity = JSON.parse(await readFile(join(directory, integrityFile), 'utf8')) as Integrity
      if (!Object.hasOwn(integrity, 'manifest.json')) return undefined
      for (const [path, expected] of Object.entries(integrity)) {
        if (!safeArchivePath(path) || !validDigest(expected.sha256)) return undefined
        const file = join(directory, path)
        if ((await stat(file)).size !== expected.bytes) return undefined
        if (!this.verified.has(directory) && sha256Digest(await readFile(file)) !== expected.sha256) return undefined
      }
      manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'))
      validateReleaseManifest(manifest, new Set(Object.keys(integrity)))
    } catch (error) {
      if (error instanceof MonoripperError && error.code === 'INVALID_RELEASE') return undefined
      if (error instanceof SyntaxError || error instanceof TypeError || ['ENOENT', 'ENOTDIR', 'EISDIR'].includes(errorCode(error))) return undefined
      throw error
    }
    if (manifest.project !== project) return undefined
    assertCompatible(manifest)
    this.verified.add(directory)
    const now = new Date()
    await utimes(directory, now, now).catch(() => {}) // Only orders rollback candidates; a complete release must still start.
    return { digest, manifest, directory, app: releaseApp(manifest, directory) }
  }

  private async store(archive: Uint8Array, project?: string): Promise<CachedRelease> {
    const { manifest, digest, files } = inspectRelease(archive)
    if (project !== undefined && manifest.project !== project) fail('INVALID_RELEASE', 'Release belongs to another project')
    assertCompatible(manifest)
    const final = this.path(manifest.project, digest)
    const name = `.extract-${crypto.randomUUID()}`
    const stage = join(this.directory, name)
    this.working.add(name)
    try {
      const integrity: Integrity = {}
      const directories = new Set([stage])
      const write = async (path: string, data: Uint8Array) => {
        const target = join(stage, path)
        await mkdir(dirname(target), { recursive: true, mode: 0o755 })
        directories.add(dirname(target))
        const handle = await open(target, 'wx', 0o644)
        try { await handle.writeFile(data); await handle.sync() } finally { await handle.close() }
        await chmod(target, 0o444)
      }
      for (const file of files.values()) {
        await write(file.path, file.data)
        integrity[file.path] = { bytes: file.data.length, sha256: sha256Digest(file.data) }
      }
      await write(integrityFile, new TextEncoder().encode(JSON.stringify(integrity)))
      for (const directory of directories) await syncDirectory(directory)
      await mkdir(dirname(final), { recursive: true, mode: 0o755 })
      if (existsSync(final)) await this.discard(final) // load() found it damaged; the replacement is complete.
      await rename(stage, final)
      await syncDirectory(dirname(final))
    } catch (error) {
      if (['ENOSPC', 'EDQUOT', 'EFBIG'].includes(errorCode(error))) fail('STORAGE_FULL', `Not enough disk space to extract release ${digest}`)
      throw error
    } finally { await rm(stage, { recursive: true, force: true }); this.working.delete(name) }
    return await this.load(manifest.project, digest) ?? fail('RELEASE_DAMAGED', `Release ${digest} changed on disk right after extraction; check the storage`)
  }
}

/** Runs `collect` and reports the outcome; a failed cleanup never fails the operation that triggered it. */
export async function collectReleases(cache: ReleaseCache, project: string, inUse: () => Iterable<string>, format: LogFormat = 'text'): Promise<void> {
  try {
    const removed = await cache.collect(project, inUse)
    if (removed.length) logEvent(format, 'info', { event: 'releases_removed', releases: removed })
  } catch (error) {
    const code = errorCode(error) || 'UNKNOWN'
    if (format === 'json') logEvent(format, 'error', { event: 'release_cleanup_failed', code })
    else console.error(`[monoripper] Release cache cleanup failed: ${code}`)
  }
}
