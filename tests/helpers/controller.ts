import { Controller, type ControllerSource } from '../../src/controller'
import { MonoripperError, type Ownership, type RuntimeSettings } from '../../src/definitions'
import type { ManagedWorker, WorkerSource } from '../../src/process-worker'
import { StateStore, type Snapshot } from '../../src/state-store'
import { WorkerPool } from '../../src/worker-pool'

export const digest = (char: string) => `sha256:${char.repeat(64)}`
export interface FakeWorker extends ManagedWorker { die(): void }
type Start = (context: string, source: WorkerSource) => void | Promise<void>

/**
 * A real controller, store and pool in release mode with fake processes, so tests can stop at exact points of an operation.
 * `releases` maps a digest to the routes of its contexts. `start` runs for every process start: it can wait or throw.
 */
export async function harness(options: {
  releases: Record<string, Record<string, Ownership[]>>
  initial: Record<string, number>
  settings?: Partial<RuntimeSettings>
  start?: Start
  cluster?: object
  state?: (next: Snapshot) => void
}) {
  const settings = { initial: {}, recovery: { backoffMs: 5 }, lifecycle: { shutdownTimeoutMs: 200 }, ...options.settings }
  const first = Object.keys(options.releases)[0]!
  const store = await StateStore.open({ project: 'unit', environment: 'development', initial: options.initial,
    initialReleases: Object.fromEntries(Object.keys(options.initial).map(name => [name, first])), retryMs: 20 })
  if (options.state) await store.update(options.state)
  const started: FakeWorker[] = []
  let pid = 0
  const pool = new WorkerPool(settings, context => controller.unexpectedExit(context), settings.capacity?.maxReplicas ?? 64)
  const hooks = { start: options.start ?? (() => {}) as Start }
  const internals = pool as unknown as { localStarting: number; register(worker: ManagedWorker): ManagedWorker; place: unknown }
  internals.place = async (context: string, source: WorkerSource, onExit: (worker: ManagedWorker) => void, signal: AbortSignal) => {
    internals.localStarting++
    try {
      await hooks.start(context, source)
      if (signal.aborted) throw new MonoripperError('SHUTTING_DOWN', 'Worker startup cancelled during shutdown')
      const die = () => { if (!worker.exited) { worker.exited = true; onExit(worker) } }
      const worker: FakeWorker = { context, pid: ++pid, port: 1, token: '', node: 'local', id: String(pid), servicesToken: '', ...(source.release ? { release: source.release } : {}),
        endpoint: { hostname: '127.0.0.1', port: 1, headers: {} }, exited: false, draining: false, published: false, inFlight: 0, waiting: 0, failed: 0, sockets: new Set(), streams: new Set(),
        stop: async () => die(), kill: async () => die(), die }
      started.push(worker)
      return internals.register(worker)
    } finally { internals.localStarting-- }
  }
  /** What the controller declares as in use; read it at any point, as a running collection does. */
  let inUse: () => Iterable<string> = () => []
  const cache = { cancel() {}, collect: async (_project: string, used: typeof inUse) => { inUse = used; return [] }, ensure: async (_project: string, release: string) => {
    const contexts = Object.fromEntries(Object.entries(options.releases[release] ?? {}).map(([name, owns]) => [name, { owns, entry: name }]))
    return { app: { project: 'unit', contexts }, manifest: { contexts, compatibility: {} } }
  } }
  const source = { kind: 'release', cache, workRoot: '/tmp' } as unknown as ControllerSource
  const controller = new Controller(store, pool, settings, source)
  if (options.cluster) controller.cluster = options.cluster as never
  // Fake processes need no working directory.
  ;(controller as unknown as { workerSource: unknown }).workerSource = async (_context: string, release: string) => ({ app: { project: 'unit', contexts: {} }, cwd: '/', release })
  const set = (context: string, change: { replicas?: number; release?: string }) => controller.set({ project: 'unit', environment: 'development',
    requestId: crypto.randomUUID(), expectedRevision: store.current.revision, context, ...change })
  const done = async (id: string) => {
    const deadline = performance.now() + 5000
    while (!['succeeded', 'failed'].includes(controller.operation(id).phase)) {
      if (performance.now() > deadline) throw new Error(`Operation stuck: ${JSON.stringify(controller.operation(id))}`)
      await Bun.sleep(2)
    }
    return controller.operation(id)
  }
  const context = (name: string) => controller.status().contexts.find(item => item.name === name)
  return { inUse: () => new Set(inUse()), controller, store, pool, hooks, started, set, done, context, ready: (name: string) => pool.ready(name) as FakeWorker[], alive: () => started.filter(worker => !worker.exited) }
}
/** Makes every state write fail until the returned function is called. */
export function breakStorage(store: StateStore) {
  const internals = store as unknown as { persist: unknown }
  const original = internals.persist
  internals.persist = async () => { throw new (await import('../../src/definitions')).MonoripperError('STATE_WRITE_FAILED', 'ENOSPC') }
  return () => { internals.persist = original }
}
