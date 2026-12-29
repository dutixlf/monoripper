import type { RuntimeOptions } from './definitions'
import { MonoripperError } from './definitions'
import { startWorker, websocketLimits, type ManagedWorker, type WorkerSource } from './process-worker'
import { drainGraceMs } from './proxy'
import { closeIdleConnections } from './upstream'
import { NodeUnavailableError, type AssignmentSettings, type Cluster } from './cluster'

/** The error of several parallel starts to report: the first one, except that a real failure counts more than a start that was only cancelled. */
export class FirstFailure {
  private failure?: { error: unknown }
  get occurred() { return this.failure !== undefined }
  add(error: unknown) {
    const cancelled = this.failure?.error instanceof MonoripperError && this.failure.error.code === 'SHUTTING_DOWN'
    if (!this.failure || cancelled) this.failure = { error }
  }
  rethrow() { if (this.failure) throw this.failure.error }
}

const failureMemoryMs = 1000

/** Hands out a fixed number of slots, first come, first served. */
class Slots {
  private queue: (() => void)[] = []
  constructor(private free: number) {}
  async take() { if (this.free) this.free--; else await new Promise<void>(resolve => this.queue.push(resolve)) }
  give() { const next = this.queue.shift(); if (next) next(); else this.free++ }
}

/** Owns processes and request leases; controller owns desired counts and serialization. */
export class WorkerPool {
  private workers: ManagedWorker[] = []
  private localStarting = 0
  /** Slots promised to running starts whose processes do not exist yet, so contexts starting in parallel cannot split the last ones. */
  private reserved = 0
  private abort = new AbortController()
  /** Set while the runtime starts: all contexts share these slots. */
  private shared?: Slots
  /** Where each context's next search for a replica starts. */
  private turns = new Map<string, number>()
  constructor(private options: RuntimeOptions, private onUnexpectedExit: (context: string) => void, readonly maxReplicas = 64, private cluster?: Cluster) {}
  ready(context: string) { return this.workers.filter(worker => worker.context === context && worker.published && !worker.exited && !worker.draining) }
  /**
   * The replica for the next request: the next in turn if it has no unanswered request, otherwise the one with the fewest.
   * A replica whose event loop is blocked answers nothing, so it gets no more than the others have waiting. Open bodies do
   * not count: a new replica would otherwise get every request until it held as many streams as the old ones.
   * Recent failures count in that search only: a replica that fails at once is always idle and would attract the traffic
   * of the busy ones, but a single error must not take its own turn away.
   */
  pick(context: string): ManagedWorker | undefined {
    const ready = this.ready(context)
    if (!ready.length) return undefined
    const start = (this.turns.get(context) ?? 0) % ready.length
    const load = (index: number) => ready[index]!.waiting + ready[index]!.failed
    let chosen = start
    if (ready[start]!.waiting > 0) for (let step = 1; step < ready.length; step++) {
      const index = (start + step) % ready.length
      if (load(index) < load(chosen)) chosen = index
    }
    this.turns.set(context, chosen + 1)
    return ready[chosen]
  }
  /** Ends one unit of `waiting`. */
  answered(worker: ManagedWorker, status: number) {
    worker.waiting--
    if (status < 500) return
    worker.failed++
    setTimeout(() => { worker.failed-- }, failureMemoryMs).unref()
  }
  targets() { return this.workers.filter(worker => worker.published && !worker.exited && !worker.draining).map(({ context, pid, endpoint }) => ({ context, pid, endpoint })) }
  inFlight(context: string) { return this.workers.reduce((sum, worker) => sum + (worker.context === context ? worker.inFlight : 0), 0) }
  sockets(context: string) { return this.workers.reduce((sum, worker) => sum + (worker.context === context ? worker.sockets.size : 0), 0) }
  /** Live local processes, including draining replicas and unpublished candidates. */
  get processes() { return this.workers.filter(worker => worker.node === 'local').length + this.localStarting }
  status() {
    return this.workers.filter(worker => worker.published).map(worker => ({ context: worker.context, pid: worker.pid, ready: !worker.exited && !worker.draining,
      draining: worker.draining, ...(worker.release ? { release: worker.release } : {}), ...(this.cluster ? { node: worker.node } : {}) }))
  }
  private settings(): AssignmentSettings {
    const limits = websocketLimits(this.options)
    return { startupTimeoutMs: this.options.lifecycle?.startupTimeoutMs ?? 15_000, shutdownTimeoutMs: this.options.lifecycle?.shutdownTimeoutMs ?? 10_000,
      maxRequestBodyBytes: this.options.http?.maxRequestBodyBytes ?? 16 * 1024 * 1024,
      ...(this.options.recovery?.unresponsiveMs ? { unresponsiveMs: this.options.recovery.unresponsiveMs } : {}),
      websocket: { maxMessageBytes: limits.maxMessageBytes, idleTimeoutSeconds: limits.idleTimeoutSeconds, maxBufferedBytes: limits.maxBufferedBytes } }
  }
  /**
   * Places one replica on the node with the fewest replicas (ties by node id): this process, or a healthy node agent
   * that runs the release's runtime and has a free slot. A node that cannot take the replica is skipped for the next candidate.
   */
  private async place(context: string, source: WorkerSource, onExit: (worker: ManagedWorker) => void, signal: AbortSignal): Promise<ManagedWorker> {
    if (signal.aborted) throw new MonoripperError('SHUTTING_DOWN', 'Worker startup cancelled during shutdown')
    const local = this.processes < this.maxReplicas ? [{ id: 'local', replicas: this.processes }] : []
    const remote = source.release ? this.cluster?.placeable(source.compatibility) ?? [] : []
    const choices = [...local, ...remote].sort((a, b) => a.replicas - b.replicas || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    if (!choices.length) throw new MonoripperError('CAPACITY_EXCEEDED', `No node has replica capacity for another ${context} process`)
    let unreachable: unknown
    for (const choice of choices) {
      // While an earlier choice failed, other starts may have taken the slots of this one.
      if (choice.id === 'local') {
        if (this.processes >= this.maxReplicas) continue
        this.localStarting++
        try { return this.register(await startWorker(context, source, this.options, onExit, signal)) } finally { this.localStarting-- }
      }
      if (signal.aborted) throw new MonoripperError('SHUTTING_DOWN', 'Worker startup cancelled during shutdown')
      if (!this.cluster!.placeable(source.compatibility).some(node => node.id === choice.id)) continue
      try { return this.register(await this.cluster!.startWorker(choice.id, context, source.release!, this.settings(), onExit, signal)) } catch (error) {
        if (!(error instanceof NodeUnavailableError)) throw error
        unreachable = error
      }
    }
    throw unreachable
  }
  /** Counts a started process in the same step that ends its start, so capacity checks see it exactly once. */
  private register(worker: ManagedWorker) {
    if (!worker.exited) this.workers.push(worker)
    return worker
  }
  cancelStarts() { this.abort.abort() }
  byServicesToken(token: string) { return token ? this.workers.find(worker => worker.servicesToken === token && !worker.exited) : undefined }

  /** Processes that could still start for this source, here and on node agents. */
  free(compatibility?: WorkerSource['compatibility']) {
    const remote = this.cluster?.placeable(compatibility).reduce((sum, node) => sum + node.free, 0) ?? 0
    return Math.max(0, Math.max(0, this.maxReplicas - this.processes) + remote - this.reserved)
  }

  private get startConcurrency() { return this.options.lifecycle?.startConcurrency ?? 1 }
  /** Runs `work` for up to `startConcurrency` of `count` replicas at once. After a failure no further one begins; the first error is thrown once all ended. */
  private async startEach(count: number, work: (signal: AbortSignal) => Promise<void>, cancelOthers: boolean): Promise<void> {
    const workers = Math.min(count, this.startConcurrency)
    const cancel = new AbortController()
    const signal = workers > 1 && cancelOthers ? AbortSignal.any([this.abort.signal, cancel.signal]) : this.abort.signal
    const failure = new FirstFailure()
    const next = async () => {
      while (count > 0 && !failure.occurred) {
        count--
        try { await work(signal) } catch (error) { failure.add(error); if (cancelOthers) cancel.abort() }
      }
    }
    await Promise.all(Array.from({ length: workers }, next))
    failure.rethrow()
  }
  /** Lets all contexts start at once while they share `startConcurrency`. */
  async shareStarts(work: () => Promise<void>): Promise<void> {
    this.shared = new Slots(this.startConcurrency)
    try { await work() } finally { this.shared = undefined }
  }

  /**
   * Starts ready but unpublished replicas. Capacity for all of them is reserved first, so a start that cannot fit fails
   * before it launches anything. On any failure the started ones are stopped and the error is rethrown.
   */
  async startCandidates(context: string, count: number, source: WorkerSource): Promise<ManagedWorker[]> {
    const free = this.free(source.release ? source.compatibility : undefined)
    if (count > free) throw new MonoripperError('CAPACITY_EXCEEDED', `${context} needs ${count} more processes, but only ${free} can start (capacity.maxReplicas is ${this.maxReplicas})`)
    const candidates: ManagedWorker[] = [], shared = this.shared
    let pending = count
    this.reserved += pending
    try {
      await this.startEach(count, async signal => {
        await shared?.take()
        try {
          const placing = this.place(context, source, exited => {
            this.workers = this.workers.filter(item => item !== exited)
            if (exited.published && !exited.draining) this.onUnexpectedExit(exited.context)
          }, signal)
          // place() has already counted the starting process, so its reservation ends here, before the first await.
          pending--; this.reserved--
          candidates.push(await placing)
        } finally { shared?.give() }
      }, true)
      this.assertAlive(candidates)
      return candidates
    } catch (error) {
      await this.stopCandidates(candidates)
      throw error
    } finally { this.reserved -= pending }
  }

  private assertAlive(candidates: ManagedWorker[]) {
    const dead = candidates.find(worker => worker.exited)
    if (dead) throw new MonoripperError('CONTEXT_START_FAILED', `${dead.context} replica exited before it received traffic`)
  }

  async stopCandidates(candidates: ManagedWorker[]) {
    for (const worker of candidates) worker.draining = true
    await Promise.allSettled(candidates.map(worker => this.drain(worker)))
  }

  /**
   * Publishes candidates and withdraws the context's previous ready replicas in one synchronous step,
   * so no request can observe a mixed or empty serving set. Returns the withdrawn replicas for draining.
   * Throws without changing anything when a candidate died since it became ready: its exit was not reported as a crash.
   */
  switchTo(context: string, candidates: ManagedWorker[]): ManagedWorker[] {
    this.assertAlive(candidates)
    const previous = this.ready(context).filter(worker => !candidates.includes(worker))
    for (const worker of previous) worker.draining = true
    for (const worker of candidates) worker.published = true
    return previous
  }

  async drainAll(workers: ManagedWorker[]): Promise<void> {
    const results = await Promise.allSettled(workers.map(worker => this.drain(worker)))
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (errors.length === 1) throw errors[0]!.reason
    if (errors.length) throw new AggregateError(errors.map(error => error.reason), 'Worker drain/cleanup failed')
  }

  async scale(context: string, count: number, source: WorkerSource): Promise<void> {
    const missing = Math.max(0, count - this.ready(context).length)
    const candidates = missing ? await this.startCandidates(context, missing, source) : []
    try { this.assertAlive(candidates) } catch (error) { await this.stopCandidates(candidates); throw error }
    for (const worker of candidates) worker.published = true
    // Replicas of another release (after a failed deployment restored its predecessor) are withdrawn first.
    const ready = this.ready(context)
    const ordered = [...ready.filter(worker => worker.release !== source.release), ...ready.filter(worker => worker.release === source.release)]
    const withdrawn = ordered.slice(0, Math.max(0, ready.length - count))
    for (const worker of withdrawn) worker.draining = true // Withdraw synchronously before any await.
    await this.drainAll(withdrawn)
  }

  /**
   * Adds missing replicas and publishes each as soon as it is ready, so a failure or missing capacity
   * keeps the ones that did start. Each missing replica is tried once.
   */
  async fill(context: string, count: number, source: WorkerSource): Promise<void> {
    await this.startEach(Math.max(0, count - this.ready(context).length), async () => {
      const [worker] = await this.startCandidates(context, 1, source)
      this.assertAlive([worker!])
      worker!.published = true
    }, false)
  }

  async stop(): Promise<void> {
    this.cancelStarts()
    const workers = [...this.workers]
    for (const worker of workers) worker.draining = true
    const results = await Promise.allSettled(workers.map(worker => this.drain(worker)))
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (errors.length) throw new AggregateError(errors.map(error => error.reason), 'One or more contexts failed to stop')
  }

  private async drain(worker: ManagedWorker) {
    worker.draining = true
    for (const socket of worker.sockets) socket.goAway()
    const timeout = this.options.lifecycle?.shutdownTimeoutMs ?? 10_000
    const started = performance.now(), deadline = started + timeout
    const busy = () => (worker.inFlight > 0 || worker.sockets.size > 0) && !worker.exited
    while (busy() && performance.now() < deadline) {
      // Bodies had their chance to finish. End the rest here, so that an endless stream does not cost the replica its cleanup.
      if (performance.now() - started >= drainGraceMs(timeout)) for (const stream of [...worker.streams]) stream.end()
      await Bun.sleep(5)
    }
    try {
      if (busy()) {
        await worker.kill()
        throw new MonoripperError('SHUTDOWN_TIMEOUT', `${worker.context} still had unanswered requests or open WebSockets at shutdown deadline`)
      }
      await worker.stop(Math.max(1, Math.ceil(deadline - performance.now())))
    } finally { closeIdleConnections(worker.endpoint); this.workers = this.workers.filter(item => item !== worker) }
  }
}
