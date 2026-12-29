import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { MonoripperError, type AppDefinition, type Ownership, type RuntimeOptions } from './definitions'
import { assertKeys } from './config'
import { closestRule, owns, validateApp } from './ownership'
import { publicOperation, type AutoscalePolicy, type ControlError, type ControlStatus, type OperationStep, type SetAutoscaleRequest, type SetContextRequest, type StoredOperation } from './control-types'
import { Autoscaler, defaultAutoscale } from './autoscale'
import { isActive, totalReplicas, type Snapshot, type StateStore, type StoredOperationView } from './state-store'
import { logEvent } from './log'
import { NodeUnavailableError } from './cluster'
import { FirstFailure, type WorkerPool } from './worker-pool'
import type { WorkerSource } from './process-worker'
import { collectReleases, type ReleaseCache } from './release-cache'

/** Source mode runs one resolved app from a checkout; release mode runs extracted releases from the cache. */
export type ControllerSource = { kind: 'source'; app: AppDefinition; root: string } | { kind: 'release'; cache: ReleaseCache; workRoot: string }
const digestRule = /^sha256:[a-f0-9]{64}$/
const contextRule = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
/** An operation that was applying at this many controller starts in a row is failed instead of applied again. */
const maxReplays = 3
const codeOf = (error: unknown, fallback: string) => error instanceof MonoripperError ? error.code : fallback
const storageFailed = (error: unknown) => error instanceof MonoripperError && (error.code === 'STATE_WRITE_FAILED' || error.code === 'STATE_UNAVAILABLE')
interface Recovery { restarts: number; retry?: ReturnType<typeof setTimeout>; stable?: ReturnType<typeof setTimeout> }
/** What a context's traffic currently runs on. It can be ahead of the stored `serving` release while storage fails. */
interface Route { owns: Ownership[]; release?: string }

export class Controller {
  /** The last queued lifecycle change of each context that has one. */
  private jobs = new Map<string, Promise<void>>()
  /** Changes already made to live workers whose final state write may need retrying. */
  private applied = new Map<string, ControlError | undefined>()
  /**
   * Accepted operations that replace all replicas. Not stored: a controller that lost this starts every replica anew
   * anyway, and 1.0 refuses state files with fields it does not know.
   */
  private restarts = new Set<string>()
  private closing = false
  private recoveries = new Map<string, Recovery>()
  /** Contexts that never got all their replicas since startup because no node had room. */
  private waiting = new Set<string>()
  private errors = new Map<string, ControlError>()
  private closePromise?: Promise<void>
  /** The gateway reads it on every request. */
  private routing = new Map<string, Route>()
  /** Loopback listener for services.fetch from local workers. */
  servicesUrl?: string
  /** Node agents, when the runtime runs a cluster. */
  cluster?: import('./cluster').Cluster
  private compatibility = new Map<string, import('./release').ReleaseCompatibility>()
  readonly autoscaler: Autoscaler
  constructor(readonly store: StateStore, readonly pool: WorkerPool, private options: RuntimeOptions, private source: ControllerSource) {
    store.onRecovered = () => this.resume()
    this.autoscaler = new Autoscaler({ ...defaultAutoscale, ...options.autoscale }, {
      policies: () => this.store.healthy && !this.closing ? this.store.current.autoscale : {},
      current: context => this.store.current.desired[context] ?? 0,
      inFlight: context => this.pool.inFlight(context),
      free: context => this.pool.free(this.compatibility.get(context)),
      busy: context => this.activeOperation(context) !== undefined,
      apply: async (context, replicas) => {
        const state = this.store.current
        await this.set({ project: state.project, environment: state.environment, requestId: `autoscale:${randomUUID()}`, expectedRevision: state.revision, context, replicas }, 'autoscaler')
      },
    })
  }

  private activeOperation(context: string) {
    return this.store.current.operations.find(operation => operation.context === context && isActive(operation))
  }

  /** Enables (policy) or disables (no policy) bounded autoscaling for one context. */
  async setAutoscale(input: SetAutoscaleRequest): Promise<{ context: string; policy?: AutoscalePolicy; revision: number }> {
    assertKeys(input, ['project', 'environment', 'context', 'policy'], 'SetAutoscale')
    if (this.closing) throw new MonoripperError('SHUTTING_DOWN', 'Controller is shutting down')
    const state = this.store.current
    if (input.project !== state.project || input.environment !== state.environment) throw new MonoripperError('PERMISSION_DENIED', 'Wrong project or environment')
    if (typeof input.context !== 'string' || !Object.hasOwn(state.desired, input.context)) throw new MonoripperError('INVALID_ARGUMENT', 'Unknown context')
    const policy = input.policy
    if (policy !== undefined) {
      assertKeys(policy, ['min', 'max', 'targetInFlight'], 'autoscale policy')
      const int = (value: unknown, low: number, high: number) => Number.isSafeInteger(value) && Number(value) >= low && Number(value) <= high
      if (!int(policy.min, 1, 64) || !int(policy.max, 1, 64) || policy.min > policy.max || !int(policy.targetInFlight, 1, 1_000_000)) {
        throw new MonoripperError('INVALID_ARGUMENT', 'Autoscale needs 1 <= min <= max <= 64 and targetInFlight >= 1')
      }
    }
    return this.store.update(next => {
      if (policy) next.autoscale[input.context] = { min: policy.min, max: policy.max, targetInFlight: policy.targetInFlight }
      else delete next.autoscale[input.context]
      this.assertRevisions(next)
      next.revision++
      return { context: input.context, ...(policy ? { policy: next.autoscale[input.context]! } : {}), revision: next.revision }
    })
  }

  get releaseMode() { return this.source.kind === 'release' }

  async initialize() {
    const snapshot = this.store.current
    for (const context of Object.keys(snapshot.desired)) {
      const release = snapshot.serving[context]
      // A new context whose first deployment never switched has no routes yet. Replaying that deployment adds them or fails it.
      if (this.releaseMode && !release) continue
      this.routing.set(context, { owns: await this.ownership(context, release), ...(release ? { release } : {}) })
    }
    const replay = async (context: string) => {
      const pending = this.activeOperation(context)
      if (pending) await this.enqueue(context, () => this.apply(pending.id, true))
    }
    const bringUp = async (context: string) => {
      // Replayed growth can roll back desired state without any old processes still alive.
      if (this.routing.has(context) && Object.hasOwn(this.store.current.desired, context)) await this.enqueue(context, () => this.coldScale(context))
    }
    const contexts = Object.keys(snapshot.desired)
    if ((this.options.lifecycle?.startConcurrency ?? 1) === 1) for (const context of contexts) { await replay(context); await bringUp(context) }
    else await this.pool.shareStarts(async () => {
      // First, because the cancellation below would fail these accepted operations and roll them back.
      await Promise.all(contexts.map(replay))
      const failure = new FirstFailure()
      // One context that cannot start stops the whole start, so end the others early, but wait until they have cleaned up.
      await Promise.all(contexts.map(context => bringUp(context).catch(error => { failure.add(error); this.pool.cancelStarts() })))
      failure.rethrow()
    })
    void this.collectReleases()
  }
  /**
   * Bounds the release cache. Kept: everything the state refers to, what routes run on (it can be ahead of the state) and
   * live workers. A starting worker runs the release of its context's active operation or route, so those cover it.
   */
  private async collectReleases() {
    if (this.source.kind !== 'release' || this.closing || !this.store.healthy) return
    await collectReleases(this.source.cache, this.store.current.project, () => {
      const state = this.store.current
      return [...Object.values(state.releases), ...Object.values(state.serving), ...Object.values(state.lastGood),
        ...state.operations.filter(isActive).flatMap(operation => [operation.release, operation.previousRelease]),
        ...[...this.routing.values()].map(route => route.release), ...this.pool.status().map(worker => worker.release)]
        .filter(release => release !== undefined)
    }, this.options.logging?.format)
  }
  /** With node agents, missing capacity or an unavailable node at startup is not fatal: replicas are placed when nodes can take them. */
  private async coldScale(context: string) {
    const count = this.liveTarget(context)!
    const source = await this.workerSource(context, this.routing.get(context)?.release)
    if (!this.cluster) return this.pool.scale(context, count, source)
    try { await this.pool.fill(context, count, source) } catch (error) {
      if (!(error instanceof NodeUnavailableError) && codeOf(error, '') !== 'CAPACITY_EXCEEDED') throw error
      this.waiting.add(context)
      this.scheduleRecovery(context, { code: 'CAPACITY_EXCEEDED', message: 'Waiting for node capacity' })
    }
  }
  /** A node connected: retry contexts below their desired count now, with a fresh restart budget. */
  capacityChanged() {
    if (this.closing) return
    for (const [context, count] of Object.entries(this.store.current.desired)) {
      if (this.pool.ready(context).length >= count || this.activeOperation(context)) continue
      if (this.recoveryLimits.maxRestarts === 0 && !this.waiting.has(context)) continue
      this.resetRecovery(context)
      this.run(context, () => this.recover(context))
    }
  }
  /** Storage works again: finish the operations it interrupted. */
  private resume() {
    if (this.closing) return
    for (const operation of this.store.current.operations) if (isActive(operation)) this.run(operation.context, () => this.apply(operation.id))
  }

  /** The context owning a request, from the serving routing table. */
  owner(method: string, path: string): string | undefined {
    for (const [context, route] of this.routing) if (owns(route.owns, method, path)) return context
    return undefined
  }

  /** The route's own limit until response headers, if its rule sets one. */
  requestTimeout(context: string, method: string, path: string): number | undefined {
    return closestRule(this.routing.get(context)?.owns ?? [], method, path)?.requestTimeoutMs
  }

  status(): ControlStatus {
    const state = this.store.current
    return { project: state.project, environment: state.environment, revision: state.revision, persistent: this.store.persistent,
      healthy: !this.closing && this.store.healthy && Object.entries(state.desired).every(([name, count]) => this.pool.ready(name).length >= count), workers: this.pool.status(),
      ...(this.store.healthy ? {} : { error: { code: 'STATE_WRITE_FAILED', message: 'State storage failed; changes are refused until it works again' } }),
      contexts: Object.entries(state.desired).map(([name, desiredReplicas]) => ({
        name, desiredReplicas, readyReplicas: this.pool.ready(name).length, restarts: this.recoveries.get(name)?.restarts ?? 0,
        ...(this.errors.has(name) ? { error: this.errors.get(name)! } : {}),
        ...(state.releases[name] ? { release: state.releases[name] } : {}),
        ...(state.serving[name] ? { servingRelease: state.serving[name] } : {}),
        ...(state.lastGood[name] ? { lastGoodRelease: state.lastGood[name] } : {}),
        ...(state.autoscale[name] ? { autoscale: { ...state.autoscale[name] } } : {}),
      })),
      ...(this.cluster ? { nodes: [{ id: 'local', healthy: true, maxReplicas: this.pool.maxReplicas, replicas: this.pool.processes }, ...this.cluster.status()] } : {}) }
  }
  operation(id: string) {
    const operation = this.store.current.operations.find(operation => operation.id === id)
    if (!operation) throw new MonoripperError('NOT_FOUND', 'Operation not found')
    return publicOperation(operation)
  }

  async set(input: SetContextRequest, origin: 'operator' | 'autoscaler' = 'operator') {
    assertKeys(input, ['project', 'environment', 'requestId', 'expectedRevision', 'context', 'replicas', 'release', 'restart'], 'SetContext')
    if (this.closing) throw new MonoripperError('SHUTTING_DOWN', 'Controller is shutting down')
    const state = this.store.current
    if (input.project !== state.project || input.environment !== state.environment) throw new MonoripperError('PERMISSION_DENIED', 'Wrong project or environment')
    const known = typeof input.context === 'string' && Object.hasOwn(state.desired, input.context)
    if (typeof input.requestId !== 'string' || !/^[\w.:-]{1,128}$/.test(input.requestId)
      || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0 || input.expectedRevision > 0xffffffff
      || (input.replicas !== undefined && (!Number.isSafeInteger(input.replicas) || input.replicas < 0 || input.replicas > 64))
      || typeof input.context !== 'string' || !contextRule.test(input.context)
      || (input.release !== undefined && (typeof input.release !== 'string' || !digestRule.test(input.release)))
      || (input.restart !== undefined && typeof input.restart !== 'boolean') || (input.restart && (input.replicas !== undefined || input.release !== undefined))
      || (input.release === undefined && (!known || (input.replicas === undefined && !input.restart)))) throw new MonoripperError('INVALID_ARGUMENT', 'Invalid SetContext request')
    if (input.release !== undefined && !this.releaseMode) throw new MonoripperError('RELEASES_DISABLED', 'This runtime serves a source app; start it from a release to deploy digests')
    // The idempotency key of a deployment or restart is its intent, so a CI retry that re-read the revision still finds the original operation.
    const payload = input.restart ? [input.project, input.environment, input.context, 'restart'] : input.release === undefined
      ? [input.project, input.environment, input.context, input.replicas, input.expectedRevision, ...(origin === 'autoscaler' ? [origin] : [])]
      : [input.project, input.environment, input.context, input.replicas ?? null, input.release, origin]
    const payloadHash = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
    let accepted: string | undefined
    const operation = await this.store.update(next => {
      if (this.closing) throw new MonoripperError('SHUTTING_DOWN', 'Controller is shutting down')
      const previous = next.operations.find(operation => operation.requestId === input.requestId)
      if (previous) {
        if (previous.payloadHash !== payloadHash) throw new MonoripperError('ALREADY_EXISTS', 'requestId was used with another payload')
        return previous
      }
      if (next.revision !== input.expectedRevision) throw new MonoripperError('CONFLICT', 'State revision changed; read status before retrying')
      if (next.operations.some(operation => operation.context === input.context && isActive(operation))) throw new MonoripperError('BUSY', 'Context already has an active operation')
      const current = next.desired[input.context]
      const replicas = input.replicas ?? current ?? 1
      if (origin === 'operator' && next.autoscale[input.context] && replicas !== current) {
        throw new MonoripperError('AUTOSCALE_ACTIVE', 'Autoscaling manages this context; disable its policy before changing replicas manually')
      }
      this.assertRevisions(next)
      next.desired[input.context] = replicas
      if (committedReplicas(next, input.context, input.release ? current ?? 0 : 0) > totalReplicas) {
        throw new MonoripperError('CAPACITY_EXCEEDED', `At most ${totalReplicas} total replicas, including those a running deployment may restore`)
      }
      const created: StoredOperation = { id: randomUUID(), requestId: input.requestId, context: input.context, replicas,
        ...(input.release ? { release: input.release } : {}), previousReplicas: current ?? 0,
        ...(next.releases[input.context] ? { previousRelease: next.releases[input.context] } : {}),
        payloadHash, revision: ++next.revision, phase: 'accepted', createdAt: Date.now(), updatedAt: Date.now(), ...(origin === 'autoscaler' ? { origin } : {}) }
      if (input.release) next.releases[input.context] = input.release
      next.operations.push(created)
      accepted = created.id
      return created
    })
    if (input.restart && operation.id === accepted) this.restarts.add(operation.id)
    if (operation.phase === 'accepted') this.run(operation.context, () => this.apply(operation.id))
    return publicOperation(operation)
  }

  /** Every operation can take a second revision when it is rolled back; the control protocol carries revisions as uint32. */
  private assertRevisions(next: Snapshot) {
    if (next.revision >= 0xffffffff - next.operations.filter(isActive).length - 1) {
      throw new MonoripperError('CAPACITY_EXCEEDED', 'State revision reached the uint32 limit; start this environment with a new dataDir')
    }
  }

  unexpectedExit(context: string) { this.scheduleRecovery(context, { code: 'WORKER_EXITED', message: 'Worker exited; recovery scheduled' }) }

  private get recoveryLimits() {
    const { maxRestarts = 3, backoffMs = 100, maxBackoffMs = Math.max(30_000, backoffMs), resetAfterMs = 60_000 } = this.options.recovery ?? {}
    return { maxRestarts, backoffMs, maxBackoffMs, resetAfterMs }
  }
  private resetRecovery(context: string) {
    const recovery = this.recoveries.get(context)
    clearTimeout(recovery?.retry); clearTimeout(recovery?.stable)
    this.recoveries.delete(context)
  }
  /**
   * Plans one recovery attempt. Delays double from backoffMs up to maxBackoffMs. After maxRestarts attempts without a
   * stable period the budget is exhausted: attempts go on, but only every maxBackoffMs. maxRestarts 0 disables recovery.
   */
  private scheduleRecovery(context: string, cause: ControlError) {
    if (this.closing) return
    const recovery = this.recoveries.get(context) ?? { restarts: 0 }
    this.recoveries.set(context, recovery)
    clearTimeout(recovery.stable); delete recovery.stable
    if (recovery.retry) return
    const { maxRestarts, backoffMs, maxBackoffMs } = this.recoveryLimits
    const waiting = cause.code === 'CAPACITY_EXCEEDED' // Not a crash: keep saying what is missing.
    if (maxRestarts === 0) {
      this.errors.set(context, waiting ? cause : { code: 'RESTART_BUDGET_EXHAUSTED', message: 'Automatic recovery is disabled; apply an explicit operator change to start the missing replicas' })
      return
    }
    const exhausted = recovery.restarts >= maxRestarts
    const delay = exhausted ? maxBackoffMs : Math.min(backoffMs * 2 ** recovery.restarts, maxBackoffMs)
    this.errors.set(context, exhausted && !waiting
      ? { code: 'RESTART_BUDGET_EXHAUSTED', message: `Worker restart budget exhausted; retrying every ${maxBackoffMs} ms until the context stays up or an operator changes it` } : cause)
    logEvent(this.options.logging?.format ?? 'text', 'error', { event: 'recovery_scheduled', context, code: cause.code, restarts: recovery.restarts, exhausted, delayMs: delay })
    recovery.retry = setTimeout(() => {
      delete recovery.retry
      this.run(context, () => this.recover(context))
    }, delay)
  }
  /** All desired replicas are ready. The restart budget resets once that lasts resetAfterMs without another exit. */
  private recovered(context: string) {
    this.errors.delete(context)
    this.waiting.delete(context)
    const recovery = this.recoveries.get(context)
    if (!recovery || recovery.stable || this.closing) return
    recovery.stable = setTimeout(() => this.resetRecovery(context), this.recoveryLimits.resetAfterMs)
  }
  beginClose() {
    this.closing = true
    for (const { retry, stable } of this.recoveries.values()) { clearTimeout(retry); clearTimeout(stable) }
    this.autoscaler.stop()
    this.pool.cancelStarts()
    if (this.source.kind === 'release') this.source.cache.cancel()
  }
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.beginClose()
    this.closePromise = (async () => {
      try {
        while (this.jobs.size) await Promise.all(this.jobs.values())
        await this.pool.stop()
      } finally { await this.store.close() }
    })()
    return this.closePromise
  }
  /**
   * Serializes the lifecycle changes of one context; contexts do not wait for each other. What they share is checked
   * and changed without an await in between: replica totals and revisions in StateStore.update, processes in
   * WorkerPool.startCandidates, route ownership in deploy.
   */
  private enqueue<T>(context: string, work: () => Promise<T>): Promise<T> {
    const result = (this.jobs.get(context) ?? Promise.resolve()).then(work)
    const settled = result.then(() => {}, () => {}).then(() => { if (this.jobs.get(context) === settled) this.jobs.delete(context) })
    this.jobs.set(context, settled)
    return result
  }
  /** Status carries only a code. The reason, often an application error, goes to the operator's log and `onDiagnostic`. */
  private reportFailure(event: string, context: string, error: unknown, fallback: string, fields: Record<string, unknown> = {}) {
    const code = codeOf(error, fallback), message = (error instanceof Error ? error.message : String(error)).slice(0, 2000)
    logEvent(this.options.logging?.format ?? 'text', 'error', { event, context, code, message, ...fields })
    // The callback may be async; its failure must not disturb the lifecycle change.
    void (async () => this.options.onDiagnostic?.({ context, code, message }))().catch(() => console.error('[monoripper] Diagnostic sink failed'))
  }
  /** Queues work nobody awaits; an unexpected failure shows in the context's status. */
  private run(context: string, work: () => Promise<void>) {
    this.enqueue(context, work).catch(error => {
      this.errors.set(context, { code: codeOf(error, 'APPLY_FAILED'), message: 'A lifecycle change failed unexpectedly' })
      this.reportFailure('lifecycle_failed', context, error, 'APPLY_FAILED')
    })
  }

  private async ownership(context: string, release?: string): Promise<Ownership[]> {
    if (this.source.kind === 'source') return structuredClone(this.source.app.contexts[context]!.owns)
    const loaded = await this.source.cache.ensure(this.store.current.project, release!)
    const spec = loaded.manifest.contexts[context]
    if (!spec || !Object.hasOwn(loaded.manifest.contexts, context)) throw new MonoripperError('RELEASE_CONTEXT_MISSING', `Release ${release} does not declare context ${context}`)
    return structuredClone(spec.owns)
  }
  private async workerSource(context: string, release: string | undefined): Promise<WorkerSource> {
    const services = this.servicesUrl ? { services: this.servicesUrl } : {}
    if (this.source.kind === 'source') return { app: this.source.app, cwd: this.source.root, ...services }
    const loaded = await this.source.cache.ensure(this.store.current.project, release!)
    if (!Object.hasOwn(loaded.manifest.contexts, context)) throw new MonoripperError('RELEASE_CONTEXT_MISSING', `Release ${release} does not declare context ${context}`)
    const cwd = join(this.source.workRoot, context)
    await mkdir(cwd, { recursive: true, mode: 0o700 })
    this.compatibility.set(context, loaded.manifest.compatibility)
    return { app: loaded.app, cwd, release, compatibility: loaded.manifest.compatibility, ...services }
  }
  private async step(id: string, step: OperationStep) {
    await this.store.update(next => { const op = next.operations.find(op => op.id === id)!; op.step = step; op.updatedAt = Math.max(Date.now(), op.createdAt) })
  }
  private assertRoutable(context: string, rules: Ownership[]) {
    const contexts = Object.fromEntries([...this.routing].filter(([name]) => name !== context).map(([name, route]) => [name, { entry: name, owns: route.owns }]))
    contexts[context] = { entry: context, owns: rules }
    validateApp({ project: this.store.current.project, contexts })
  }

  /** A switch can free routes another deployment takes before the first drain ends. If storage failed in between,
   * save all such switches together so a crash cannot leave two durable owners of the same routes. */
  private saveSwitches(next: Snapshot) {
    for (const [name, route] of this.routing) {
      if (route.release && route.release === next.releases[name]) next.serving[name] = route.release
    }
  }

  /**
   * Deploys `release`, or restarts the context on what it runs now (always so in source mode, where new replicas load the code on disk).
   * Prepares the complete new serving set, then switches routing and replicas in one synchronous step.
   * Until the switch, any failure or shutdown stops the new replicas and leaves the old ones serving.
   */
  private async replace(operation: StoredOperationView, release: string | undefined, onSwitched: () => void): Promise<ControlError | undefined> {
    const { context } = operation
    await this.step(operation.id, 'preparing')
    const rules = await this.ownership(context, release)
    this.assertRoutable(context, rules)
    const source = await this.workerSource(context, release)
    await this.step(operation.id, 'starting')
    const candidates = await this.pool.startCandidates(context, operation.replicas, source)
    let previous
    try {
      if (this.closing) throw new MonoripperError('SHUTTING_DOWN', 'Deployment interrupted by shutdown')
      await this.step(operation.id, 'switching')
      this.assertRoutable(context, rules) // Another context may have switched to these paths meanwhile.
      previous = this.pool.switchTo(context, candidates)
    } catch (error) {
      await this.pool.stopCandidates(candidates)
      throw error
    }
    this.routing.set(context, { owns: rules, ...(release ? { release } : {}) })
    onSwitched()
    if (process.env.MONORIPPER_FAILPOINT === 'deploy-after-switch') process.kill(process.pid, 'SIGKILL') // Test hook: crash before persisting the switch.
    let unsaved: unknown
    try {
      await this.store.update(next => {
        this.saveSwitches(next)
        const op = next.operations.find(op => op.id === operation.id)!; op.step = 'draining'; op.updatedAt = Math.max(Date.now(), op.createdAt)
      })
    } catch (error) { unsaved = error } // The old replicas have left routing, so they must still drain.
    let warning: ControlError | undefined
    try { await this.pool.drainAll(previous) } catch (error) {
      warning = { code: codeOf(error, 'DRAIN_FAILED'), message: 'Previous replicas did not drain cleanly' }
    }
    // The final write includes the serving release. Retry that write, never the switch, when storage returns.
    if (unsaved && !storageFailed(unsaved)) throw unsaved
    return warning
  }

  /** Applies one stored operation. It stays active, to be applied again, when shutdown or a storage failure interrupts it. */
  private async apply(id: string, replay = false) {
    const operation = this.store.current.operations.find(operation => operation.id === id)
    if (this.closing || !this.store.healthy || !operation || !isActive(operation)) return
    const { context } = operation
    // The operation itself starts missing replicas, so a planned recovery is not needed. Only an operator resets the budget.
    if (operation.origin !== 'autoscaler') this.resetRecovery(context)
    try { await this.execute(operation, replay) } catch (error) {
      if (this.closing) return
      if (!storageFailed(error)) throw error
      this.errors.set(context, { code: 'STATE_WRITE_FAILED', message: 'State storage failed; the operation continues when it works again' })
      if (this.store.healthy) this.run(context, () => this.apply(id)) // It already recovered while this operation was unwinding.
    } finally {
      const desired = this.store.current.desired[context]
      if (desired === undefined) this.forget(context)
      // A replica died meanwhile and the operation did not replace it. At startup, coldScale starts the replicas instead.
      else if (!replay && this.pool.ready(context).length < desired) this.unexpectedExit(context)
    }
    if (operation.release && !replay) await this.collectReleases()
  }

  private async execute(operation: StoredOperationView, replay: boolean) {
    const { id, context, release } = operation
    let replays = operation.replays ?? 0
    if (replay && operation.phase === 'applying') replays++
    await this.store.update(next => {
      const op = next.operations.find(op => op.id === id)!
      op.phase = 'applying'; op.updatedAt = Math.max(Date.now(), op.createdAt)
      if (replays) op.replays = replays
    })
    let switched = false
    try {
      if (replays > maxReplays) throw new MonoripperError('REPLAY_LIMIT', 'The controller stopped every time it applied this operation')
      let warning = this.applied.get(id)
      if (!this.applied.has(id)) {
        const route = this.routing.get(context)
        if (release !== undefined && (route?.release !== release || this.pool.ready(context).some(worker => worker.release !== release))) {
          warning = await this.replace(operation, release, () => { switched = true })
        } else if (this.restarts.has(id)) warning = await this.replace(operation, route?.release, () => { switched = true })
        else await this.pool.scale(context, operation.replicas, await this.workerSource(context, route?.release))
        if (this.closing && !switched) return // Keep pending desired state for replay, rather than cancelling an accepted mutation.
        this.applied.set(id, warning)
      }
      await this.finish(id, (op, next) => {
        op.phase = 'succeeded'
        if (warning) op.warning = warning
        if (op.release) { this.saveSwitches(next); next.lastGood[context] = op.release }
      })
      this.applied.delete(id); this.restarts.delete(id)
      if (this.pool.ready(context).length >= operation.replicas) this.recovered(context)
    } catch (error) {
      // After the switch the new release serves, so the only failure left is storing that fact.
      if (switched || storageFailed(error) || this.closing) throw error
      const failure = { code: codeOf(error, 'APPLY_FAILED'), message: 'Context did not complete the requested lifecycle change' }
      this.reportFailure('operation_failed', context, error, 'APPLY_FAILED', { operation: id })
      const restored = release !== undefined && release !== operation.previousRelease ? operation.previousRelease : undefined
      // After a persisted switch another context could already own the old routes. Check before committing a rollback.
      let rollback: Route | undefined
      if (restored && this.routing.get(context)?.release !== restored) {
        const owns = await this.ownership(context, restored)
        try {
          this.assertRoutable(context, owns)
          rollback = { owns, release: restored }
        } catch (error) {
          if (codeOf(error, '') !== 'OWNERSHIP_CONFLICT') throw error
          failure.message += '; kept the switched release because another context owns its previous routes'
        }
      }
      await this.finish(id, (op, next) => {
        op.phase = 'failed'; op.error = failure
        if (restored && this.routing.get(context)?.release !== restored && !rollback) return
        if (release !== undefined && release !== op.previousRelease) {
          // Nothing switched: the previous release and count keep serving. A new context disappears again.
          if (restored) { next.desired[context] = op.previousReplicas; next.releases[context] = restored; next.serving[context] = restored }
          else for (const map of [next.desired, next.releases, next.serving, next.lastGood, next.autoscale]) delete map[context]
          next.revision++
        } else if (op.replicas > op.previousReplicas) { next.desired[context] = op.previousReplicas; next.revision++ }
      })
      this.restarts.delete(id)
      this.errors.set(context, failure)
      if (operation.origin === 'autoscaler') this.autoscaler.failed(context)
      if (rollback) this.routing.set(context, rollback)
    }
  }
  /** Ends an operation and moves it behind the ones that finished earlier; retention drops the first ones. */
  private finish(id: string, change: (operation: StoredOperation, next: Snapshot) => void) {
    return this.store.update(next => {
      const index = next.operations.findIndex(op => op.id === id)
      const [op] = next.operations.splice(index, 1) as [StoredOperation]
      delete op.step; delete op.replays
      op.updatedAt = Math.max(Date.now(), op.createdAt)
      change(op, next)
      next.operations.push(op)
    })
  }
  /** Drops what is remembered about a context whose first deployment failed. */
  private forget(context: string) {
    this.resetRecovery(context)
    this.errors.delete(context); this.waiting.delete(context); this.routing.delete(context); this.compatibility.delete(context)
  }

  /** Replicas the serving release should have now. An unapplied operation must not grow it: that could take the capacity the operation needs. */
  private liveTarget(context: string): number | undefined {
    const pending = this.activeOperation(context)
    return pending && !this.applied.has(pending.id) ? pending.previousReplicas : this.store.current.desired[context]
  }

  /** Starts missing replicas on the release that serves traffic now. It needs no storage, so it also works while storage fails. */
  private async recover(context: string) {
    if (this.closing) return
    const target = this.liveTarget(context), route = this.routing.get(context)
    if (target === undefined || !route) return
    if (this.pool.ready(context).length >= target) { this.recovered(context); return }
    if (this.store.healthy && this.activeOperation(context)) return // That operation is queued next; it recovers or reschedules.
    const recovery = this.recoveries.get(context) ?? { restarts: 0 }
    this.recoveries.set(context, recovery)
    recovery.restarts++
    let cause: ControlError = { code: 'WORKER_EXITED', message: 'Worker exited; recovery scheduled' }
    try { await this.pool.fill(context, target, await this.workerSource(context, route.release)) } catch (error) {
      if (this.closing) return
      cause = { code: codeOf(error, 'CONTEXT_START_FAILED'), message: 'Missing replicas could not start; recovery scheduled' }
      this.reportFailure('recovery_failed', context, error, 'CONTEXT_START_FAILED')
    }
    if (this.pool.ready(context).length >= target) this.recovered(context)
    else this.scheduleRecovery(context, cause)
  }
}

/** Replicas the state promises: desired ones, or the previous count a running deployment restores if that is higher. */
function committedReplicas(next: Snapshot, context: string, restorable: number): number {
  return Object.entries(next.desired).reduce((sum, [name, count]) => {
    const running = next.operations.find(operation => operation.context === name && operation.release !== undefined && isActive(operation))
    return sum + Math.max(count, name === context ? restorable : running?.previousReplicas ?? 0)
  }, 0)
}
