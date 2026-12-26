import { constants } from 'node:fs'
import { mkdir, open, readdir, rename, rm, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { MonoripperError } from './definitions'
import { assertKeys } from './config'
import type { AutoscalePolicy, StoredOperation } from './control-types'

export interface Snapshot {
  schemaVersion: 2
  project: string
  environment: string
  revision: number
  desired: Record<string, number>
  /** Release mode: desired release digest per context. Empty in source mode. */
  releases: Record<string, string>
  /** Release each context last switched its traffic to. */
  serving: Record<string, string>
  /** Release of each context's last successful deployment. */
  lastGood: Record<string, string>
  autoscale: Record<string, AutoscalePolicy>
  operations: StoredOperation[]
}
interface Scope {
  project: string; environment: string
  /** Fixed context set of a source-mode app. Release mode leaves it open: deployments can add contexts. */
  contexts?: string[]
  initial: Record<string, number>
  /** Release mode: bootstrap release per context, applied to new state only. */
  initialReleases?: Record<string, string>
  directory?: string
  /** Pause between attempts to rewrite the snapshot after a storage failure. Default 5 s. */
  retryMs?: number
}
/** A shared snapshot: frozen at runtime, so readers need no copy. */
export type ReadonlySnapshot = DeepReadonly<Snapshot>
type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T
export type StoredOperationView = DeepReadonly<StoredOperation>

/** How many finished operations stay available to GetOperation and requestId replay. Active ones are never dropped. */
export const retainedOperations = { operator: 1000, autoscaler: 100 }
/** Files written before retention existed hold up to this many operations; they are trimmed when opened. */
const maxStoredOperations = 10_000
export const isActive = (operation: { readonly phase: StoredOperation['phase'] }) => operation.phase === 'accepted' || operation.phase === 'applying'
const digest = (value: unknown) => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)
const contextName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
export const totalReplicas = 64
const uint = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 0xffffffff
const invalid = (reason = 'its content fails validation'): never => {
  throw new MonoripperError('INVALID_STATE', `Invalid or incompatible state snapshot: ${reason}. Nothing was changed; stop the runtime before repairing it`)
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.freeze(value); for (const item of Object.values(value)) freeze(item) }
  return value
}

/** Names such as constructor and toString are valid. JSON.parse and structuredClone restore Object.prototype. */
function contextMaps(snapshot: Snapshot) {
  for (const map of [snapshot.desired, snapshot.releases, snapshot.serving, snapshot.lastGood, snapshot.autoscale]) Object.setPrototypeOf(map, null)
  return snapshot
}

/** Drops the oldest surplus. The controller moves an operation to the end of the list when it finishes. */
function trim(snapshot: Snapshot) {
  const surplus = { operator: -retainedOperations.operator, autoscaler: -retainedOperations.autoscaler }
  for (const operation of snapshot.operations) if (!isActive(operation)) surplus[operation.origin ?? 'operator']++
  if (surplus.operator <= 0 && surplus.autoscaler <= 0) return
  snapshot.operations = snapshot.operations.filter(operation => isActive(operation) || surplus[operation.origin ?? 'operator']-- <= 0)
}

/** Version 1 predates releases; its fields carry over unchanged. */
function migrate(snapshot: unknown): unknown {
  if (snapshot && typeof snapshot === 'object' && (snapshot as { schemaVersion?: unknown }).schemaVersion === 1) {
    return { ...snapshot, schemaVersion: 2, releases: {}, serving: {}, lastGood: {}, autoscale: {} }
  }
  return snapshot
}

function validate(snapshot: Snapshot, scope: Scope) {
  try {
    assertKeys(snapshot, ['schemaVersion', 'project', 'environment', 'revision', 'desired', 'releases', 'serving', 'lastGood', 'autoscale', 'operations'], 'state')
    if (snapshot.schemaVersion !== 2 || !uint(snapshot.revision)) invalid()
    if (snapshot.project !== scope.project || snapshot.environment !== scope.environment) invalid('it belongs to another project or environment')
    const names = Object.keys(snapshot.desired ?? {})
    assertKeys(snapshot.desired, names, 'desired')
    if (scope.contexts) {
      const missing = scope.contexts.filter(name => !Object.hasOwn(snapshot.desired, name)), removed = names.filter(name => !scope.contexts!.includes(name))
      if (missing.length || removed.length) {
        invalid(`the app's contexts changed (${[...missing.map(name => `+${name}`), ...removed.map(name => `-${name}`)].join(', ')})`)
      }
      if (Object.keys(snapshot.releases).length || Object.keys(snapshot.serving).length || Object.keys(snapshot.lastGood).length) invalid()
    } else {
      if (names.some(name => !contextName.test(name) || !digest(snapshot.releases[name]))) invalid()
      assertKeys(snapshot.releases, names, 'releases')
      if (Object.keys(snapshot.releases).length !== names.length) invalid()
    }
    for (const map of [snapshot.serving, snapshot.lastGood]) {
      assertKeys(map, names, 'releases')
      if (Object.values(map).some(value => !digest(value))) invalid()
    }
    assertKeys(snapshot.autoscale, names, 'autoscale')
    for (const policy of Object.values(snapshot.autoscale)) {
      assertKeys(policy, ['min', 'max', 'targetInFlight'], 'autoscale')
      if (!uint(policy.min) || policy.min < 1 || !uint(policy.max) || policy.min > policy.max || policy.max > totalReplicas || !uint(policy.targetInFlight) || policy.targetInFlight < 1 || policy.targetInFlight > 1_000_000) invalid()
    }
    if (Object.values(snapshot.desired).some(n => !uint(n) || n > totalReplicas) || Object.values(snapshot.desired).reduce((a, b) => a + b, 0) > totalReplicas) invalid()
    if (!Array.isArray(snapshot.operations) || snapshot.operations.length > maxStoredOperations) invalid()
    const ids = new Set<string>(), requests = new Set<string>(), active = new Set<string>()
    for (const operation of snapshot.operations) {
      assertKeys(operation, ['id', 'requestId', 'context', 'replicas', 'release', 'revision', 'phase', 'step', 'createdAt', 'updatedAt', 'error', 'warning', 'origin', 'payloadHash', 'previousReplicas', 'previousRelease', 'replays'], 'operation')
      if (typeof operation.id !== 'string' || !/^[a-f0-9-]{36}$/.test(operation.id) || ids.has(operation.id)) invalid()
      if (typeof operation.requestId !== 'string' || !/^[\w.:-]{1,128}$/.test(operation.requestId) || requests.has(operation.requestId)) invalid()
      if (typeof operation.context !== 'string' || !contextName.test(operation.context) || (scope.contexts && !scope.contexts.includes(operation.context)) || !uint(operation.replicas) || operation.replicas > 64 || !uint(operation.previousReplicas) || operation.previousReplicas > 64) invalid()
      if (!uint(operation.revision) || operation.revision > snapshot.revision || !['accepted', 'applying', 'succeeded', 'failed'].includes(operation.phase)) invalid()
      if (!Number.isSafeInteger(operation.createdAt) || operation.createdAt < 0 || !Number.isSafeInteger(operation.updatedAt) || operation.updatedAt < operation.createdAt) invalid()
      if (typeof operation.payloadHash !== 'string' || !/^[a-f0-9]{64}$/.test(operation.payloadHash)) invalid()
      if ((operation.release !== undefined && !digest(operation.release)) || (operation.previousRelease !== undefined && !digest(operation.previousRelease))) invalid()
      if (operation.replays !== undefined && !uint(operation.replays)) invalid()
      if (operation.step !== undefined && !['preparing', 'starting', 'switching', 'draining'].includes(operation.step)) invalid()
      if (operation.origin !== undefined && !['operator', 'autoscaler'].includes(operation.origin)) invalid()
      if (isActive(operation)) {
        if (active.has(operation.context) || snapshot.desired[operation.context] !== operation.replicas) invalid()
        if (operation.release !== undefined && snapshot.releases[operation.context] !== operation.release) invalid()
        active.add(operation.context)
      }
      for (const failure of [operation.error, operation.warning]) {
        if (!failure) continue
        assertKeys(failure, ['code', 'message'], 'error')
        if (typeof failure.code !== 'string' || failure.code.length > 80 || typeof failure.message !== 'string' || failure.message.length > 512) invalid()
      }
      ids.add(operation.id); requests.add(operation.requestId)
    }
    if (!scope.contexts) for (const name of names) {
      if (!Object.hasOwn(snapshot.serving, name) && !snapshot.operations.some(op => op.context === name && isActive(op) && op.release && !op.previousRelease)) {
        invalid(`missing serving release for ${name}`)
      }
    }
    if (snapshot.revision + active.size > 0xffffffff) invalid() // Reserve revisions for failed-operation rollback.
  } catch (error) { if (error instanceof MonoripperError && error.code === 'INVALID_STATE') throw error; invalid() }
}

export class StateStore {
  private queue: Promise<unknown> = Promise.resolve()
  private closed = false
  private retryTimer?: ReturnType<typeof setTimeout>
  healthy = true
  /** Called after storage recovered from a failed write. */
  onRecovered?: () => void
  private constructor(private scope: Scope, private snapshot: ReadonlySnapshot, private release?: () => Promise<void>) {}

  static async open(scope: Scope): Promise<StateStore> {
    let release: (() => Promise<void>) | undefined
    try {
      if (scope.directory) {
        if (process.platform !== 'linux') throw new MonoripperError('PERSISTENCE_UNSUPPORTED', 'Persistent state currently requires Linux native flock')
        await mkdir(scope.directory, { recursive: true, mode: 0o700 })
        const fd = await open(join(scope.directory, 'state.lock'), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
        let library: ReturnType<(typeof import('bun:ffi'))['dlopen']> | undefined
        try {
          const { dlopen } = await import('bun:ffi')
          const native = dlopen('libc.so.6', { flock: { args: ['i32', 'i32'], returns: 'i32' } })
          library = native
          // Linux LOCK_EX | LOCK_NB; retain this inode instead of reaping PID lockfiles.
          if (native.symbols.flock(fd.fd, 2 | 4) !== 0) throw new MonoripperError('STATE_LOCKED', `Another controller owns the state directory ${scope.directory}`)
          release = async () => { await fd.close(); native.close() }
        } catch (error) { await fd.close(); library?.close(); throw error }
      }
      const contexts = scope.contexts ?? Object.keys(scope.initialReleases ?? {})
      const initial: Snapshot = { schemaVersion: 2, project: scope.project, environment: scope.environment, revision: 0,
        desired: Object.fromEntries(contexts.map(name => [name, Object.hasOwn(scope.initial, name) ? scope.initial[name]! : 0])),
        // The bootstrap release is what new state serves, so it is also its first last-good release.
        releases: scope.contexts ? {} : { ...scope.initialReleases }, serving: scope.contexts ? {} : { ...scope.initialReleases }, lastGood: scope.contexts ? {} : { ...scope.initialReleases }, autoscale: {}, operations: [] }
      let loaded = initial
      if (scope.directory) {
        let file: FileHandle | undefined
        try {
          file = await open(join(scope.directory, 'state.json'), constants.O_RDONLY | constants.O_NOFOLLOW)
          if (!(await file.stat()).isFile() || (await file.stat()).size > 16 * 1024 * 1024) invalid()
          loaded = migrate(JSON.parse(await file.readFile('utf8'))) as Snapshot
        } catch (error) {
          const code = (error as { code?: unknown } | undefined)?.code
          if (code !== 'ENOENT') invalid(error instanceof SyntaxError ? 'state.json is not valid JSON (truncated or corrupted)'
            : `state.json is not a readable regular file of at most 16 MiB${typeof code === 'string' && code !== 'INVALID_STATE' ? ` (${code})` : ''}`)
        } finally { await file?.close() }
      }
      validate(loaded, scope)
      trim(loaded)
      if (scope.directory) {
        // A controller killed in the middle of a write leaves its temporary file behind. The lock makes this process the only writer.
        for (const name of await readdir(scope.directory)) if (/^\.state-[a-f0-9-]{36}\.tmp$/.test(name)) await rm(join(scope.directory, name), { force: true })
      }
      const store = new StateStore(scope, freeze(contextMaps(loaded)), release)
      await store.persist(loaded)
      return store
    } catch (error) { await release?.(); throw error }
  }

  /** The current snapshot without a copy. It is frozen; every update replaces it. */
  get current(): ReadonlySnapshot { return this.snapshot }
  /** A mutable deep copy. Its cost grows with the operation history; use `current` for frequent reads. */
  read(): Snapshot { return contextMaps(structuredClone(this.snapshot) as Snapshot) }
  get persistent(): boolean { return !!this.scope.directory }

  update<T>(change: (next: Snapshot) => T): Promise<T> {
    if (this.closed || !this.healthy) return Promise.reject(new MonoripperError('STATE_UNAVAILABLE', 'Controller state is not writable'))
    const work = this.queue.then(async () => {
      if (!this.healthy) throw new MonoripperError('STATE_UNAVAILABLE', 'Controller state is not writable')
      const next = this.read()
      const result = change(next)
      trim(next)
      validate(next, this.scope)
      const copy = structuredClone(result)
      try { await this.persist(next) } catch (error) {
        // A failed directory fsync after rename leaves durability uncertain: refuse mutations until the last accepted snapshot is durable again.
        this.healthy = false
        this.scheduleRetry()
        throw error
      }
      this.snapshot = freeze(next)
      return copy
    })
    this.queue = work.catch(() => {})
    return work
  }

  private scheduleRetry() {
    if (this.closed) return
    this.retryTimer = setTimeout(() => {
      this.queue = this.queue.then(async () => {
        if (this.closed) return
        try { await this.persist(this.snapshot) } catch { this.scheduleRetry(); return } // Still failing; `healthy` keeps reporting it.
        this.healthy = true
        queueMicrotask(() => this.onRecovered?.())
      })
    }, this.scope.retryMs ?? 5000)
    this.retryTimer.unref()
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.retryTimer)
    await this.queue
    await this.release?.()
  }

  private async persist(snapshot: ReadonlySnapshot) {
    if (!this.scope.directory) return
    const temporary = join(this.scope.directory, `.state-${randomUUID()}.tmp`)
    try {
      const file = await open(temporary, 'wx', 0o600)
      try { await file.writeFile(JSON.stringify(snapshot)); await file.sync() } finally { await file.close() }
      await rename(temporary, join(this.scope.directory, 'state.json'))
      const directory = await open(this.scope.directory, 'r')
      try { await directory.sync() } finally { await directory.close() }
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {}) // The write error matters more; the next start removes leftovers.
      const code = (error as { code?: unknown } | undefined)?.code
      throw new MonoripperError('STATE_WRITE_FAILED', `State could not be written${typeof code === 'string' ? ` (${code})` : ''}; changes are refused until storage works again`, { cause: error })
    }
  }
}
