import { readFileSync } from 'node:fs'
import { MonoripperError, type RuntimeOptions } from './definitions'
import type { ManagedWorker } from './process-worker'
import type { NodeStatus } from './control-types'
import { incompatibility, type ReleaseCompatibility } from './release'
import { publicError } from './http'
import type { ClientConnection } from './proxy'
import { maxControlBytes, postJson, readControlBody, sameSecret } from './cluster-request'

/** Worker settings the controller sends with every assignment so all nodes behave alike. */
export interface AssignmentSettings {
  startupTimeoutMs: number; shutdownTimeoutMs: number; maxRequestBodyBytes: number
  /** `recovery.unresponsiveMs`; the agent watches its own processes. Agents before 1.1 ignore it. */
  unresponsiveMs?: number
  websocket: { maxMessageBytes: number; idleTimeoutSeconds: number; maxBufferedBytes: number }
}
export interface Heartbeat {
  /** Random per agent process; a new instance means the previous one's replicas are gone. */
  instance: string
  id: string; url: string; project: string; environment: string; maxReplicas: number; compatibility: ReleaseCompatibility
  /** Agent-local counter of worker set changes at snapshot time; orders heartbeats against start responses. */
  generation: number
  /** Counts the agent's heartbeats; one that was overtaken by a newer one must not undo it. */
  sequence: number
  workers: { id: string; context: string; release: string; pid: number; ready: boolean }[]
}
interface NodeRecord {
  id: string; instance: string; url: URL; maxReplicas: number; compatibility: ReleaseCompatibility
  lastSeen: number; healthy: boolean; blockedUntil: number
  /** Replicas this controller assigned and still counts as live, by worker id. */
  workers: Map<string, { worker: ManagedWorker; generation: number; lose(): void }>
  /** Assignments whose start request has not answered yet; heartbeats must not stop them. */
  pending: Set<string>
  sequence: number
  /** Processes on the node that this controller does not count: they use slots until the agent has stopped them. */
  strangers: number
  /** Latest instances that left or were replaced. They never speak for this node again. */
  retired: string[]
}

/** This node cannot take the replica now (unreachable, full, stopping, or its registry is down); another node may. */
export class NodeUnavailableError extends MonoripperError {}
const nodeLocal = /^(NODE_UNREACHABLE|CAPACITY_EXCEEDED|SHUTTING_DOWN|REGISTRY_[A-Z_]+|DOWNLOAD_[A-Z_]+)$/
const errorCode = (body: unknown) => {
  const code = (body as { error?: unknown } | null | undefined)?.error
  return typeof code === 'string' && /^[A-Z_]{1,64}$/.test(code) ? code : undefined
}
/** Nodes silent for this long are dropped from status, so replaced machines do not pile up. */
const forgetAfterMs = 24 * 60 * 60 * 1000

export function agentAddress(url: URL): { hostname: string; port: number } {
  return { hostname: url.hostname.replace(/^\[(.*)\]$/, '$1'), port: Number(url.port || 443) }
}

const text = (value: unknown, rule: RegExp) => typeof value === 'string' && rule.test(value)
/** Everything an agent reports is checked here; the rest of the controller relies on it. */
function parseHeartbeat(value: Record<string, unknown>): { beat: Heartbeat; url: URL } | undefined {
  const beat = value as unknown as Heartbeat
  const { compatibility, workers } = beat
  const valid = text(beat.instance, /^[\w-]{1,64}$/) && text(beat.id, /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/) && beat.id !== 'local'
    && Number.isSafeInteger(beat.maxReplicas) && beat.maxReplicas >= 0 && beat.maxReplicas <= 64
    && Number.isSafeInteger(beat.generation) && beat.generation >= 0 && Number.isSafeInteger(beat.sequence) && beat.sequence >= 0
    && !!compatibility && typeof compatibility === 'object' && Number.isSafeInteger(compatibility.monoripper)
    && [compatibility.bun, compatibility.platform, compatibility.arch, compatibility.elysia ?? 'none'].every(item => text(item, /^[\w.+-]{1,64}$/))
    && Array.isArray(workers) && workers.length <= 256 && workers.every(worker => !!worker && text(worker.id, /^[a-f0-9-]{36}$/))
  if (!valid) return undefined
  try {
    const url = new URL(beat.url)
    return url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.username ? undefined : { beat, url }
  } catch { return undefined }
}
type Settings = NonNullable<RuntimeOptions['cluster']>

/**
 * Controller side of multi-node operation: an HTTPS endpoint for agent heartbeats and services calls,
 * node health, and remote replicas that the gateway reaches through each agent.
 */
export class Cluster {
  private nodes = new Map<string, NodeRecord>()
  private server?: ReturnType<typeof Bun.serve>
  private timer?: ReturnType<typeof setInterval>
  private readonly ca: string
  private checkedAt = 0
  readonly heartbeatTimeoutMs: number
  constructor(private settings: Settings, private token: string, private scope: { project: string; environment: string },
    private servicesCall: (request: Request, caller: { context: string }, client: ClientConnection) => Promise<Response>, private onNodeReady: () => void = () => {}, private maxRequestBodyBytes = 16 * 1024 * 1024) {
    this.ca = readFileSync(settings.caFile, 'utf8')
    this.heartbeatTimeoutMs = settings.heartbeatTimeoutMs ?? 5000
  }

  private get checkEveryMs() { return Math.max(50, Math.floor(this.heartbeatTimeoutMs / 4)) }

  get url() { return this.server ? new URL(this.server.url) : undefined }

  start() {
    this.server = Bun.serve({
      hostname: this.settings.host ?? '127.0.0.1', port: this.settings.port ?? 0, idleTimeout: 60, development: false,
      maxRequestBodySize: Math.max(this.maxRequestBodyBytes, maxControlBytes + 1),
      tls: { cert: readFileSync(this.settings.tls.certFile, 'utf8'), key: readFileSync(this.settings.tls.keyFile, 'utf8') },
      fetch: (request, server) => this.handle(request, server),
      error() { return publicError(500, 'INTERNAL_ERROR') },
    })
    this.checkedAt = performance.now()
    this.timer = setInterval(() => this.expire(), this.checkEveryMs)
  }

  async stop() {
    clearInterval(this.timer)
    await this.server?.stop(true)
  }

  status(): NodeStatus[] {
    const now = performance.now()
    return [...this.nodes.values()].map(node => ({ id: node.id, healthy: node.healthy, maxReplicas: node.maxReplicas, replicas: node.workers.size,
      lastSeenMs: Math.max(0, Math.round(now - node.lastSeen)) }))
  }

  /** Healthy nodes that run the release's runtime and have a free slot, fewest replicas first. */
  placeable(compatibility: ReleaseCompatibility | undefined): { id: string; free: number; replicas: number }[] {
    if (!compatibility) return []
    const now = performance.now()
    return [...this.nodes.values()]
      .filter(node => node.healthy && node.blockedUntil <= now && !incompatibility(compatibility, node.compatibility))
      .map(node => {
        const replicas = node.workers.size + node.pending.size + node.strangers
        return { id: node.id, free: node.maxReplicas - replicas, replicas }
      })
      .filter(node => node.free > 0)
  }

  /** On its own connection, so 256 busy streams cannot hold back a stop. */
  private agent(node: NodeRecord, path: string, body: unknown, timeoutMs: number, signal?: AbortSignal) {
    return postJson(new URL(path, node.url), body, { ca: this.ca, token: this.token, timeoutMs, ...(signal ? { signal } : {}) })
  }

  /**
   * Starts one replica on a node agent. Failures that concern only this node block it for one heartbeat timeout and
   * surface as NodeUnavailableError so placement can try another node.
   */
  async startWorker(nodeId: string, context: string, release: string, settings: AssignmentSettings, onExit: (worker: ManagedWorker) => void, signal?: AbortSignal): Promise<ManagedWorker> {
    const node = this.nodes.get(nodeId)
    if (!node) throw new NodeUnavailableError('NODE_UNREACHABLE', `Node ${nodeId} is not connected`)
    const id = crypto.randomUUID()
    const { instance } = node
    const unavailable = (code: string, message: string) => {
      node.blockedUntil = performance.now() + this.heartbeatTimeoutMs
      return new NodeUnavailableError(code, message)
    }
    let response: { status: number; body: unknown }
    node.pending.add(id)
    try { response = await this.agent(node, '/v1/workers', { id, context, release, project: this.scope.project, settings }, settings.startupTimeoutMs + 60_000, signal) }
    catch (error) {
      if (signal?.aborted) throw new MonoripperError('SHUTTING_DOWN', 'Worker startup cancelled during shutdown', { cause: error })
      throw unavailable('NODE_UNREACHABLE', `Node ${nodeId} is unreachable at its advertised address`)
    } finally { node.pending.delete(id) }
    const result = (response.body ?? {}) as { pid?: number; generation?: number }
    if (response.status !== 201 || !Number.isSafeInteger(result.pid) || !Number.isSafeInteger(result.generation)) {
      const code = errorCode(response.body) ?? 'CONTEXT_START_FAILED'
      if (nodeLocal.test(code)) throw unavailable(code, `Node ${nodeId} cannot start ${context} now`)
      throw new MonoripperError(code, `${context} failed to start on node ${nodeId}`)
    }
    // Losing the node withdraws the replicas it had then; one that arrives later would stay routed with nobody watching it.
    if (!node.healthy || node.instance !== instance) {
      throw unavailable('NODE_UNREACHABLE', `Node ${nodeId} was lost while it started ${context}`)
    }
    let lost = false
    const lose = () => {
      if (lost) return
      lost = true
      worker.exited = true
      // Nobody else ends these: a stalled client hides the lost connection, and a silent node never closes it.
      for (const socket of worker.sockets) socket.replicaExited()
      node.workers.delete(id)
      onExit(worker)
    }
    const address = agentAddress(node.url)
    const worker: ManagedWorker = {
      context, pid: result.pid!, port: address.port, token: '', release, node: nodeId, id, servicesToken: '',
      endpoint: { ...address, tls: { ca: this.ca, rejectUnauthorized: true }, headers: { 'x-monoripper-cluster-token': this.token, 'x-monoripper-worker': id } },
      exited: false, draining: false, published: false, inFlight: 0, waiting: 0, failed: 0, sockets: new Set(), streams: new Set(),
      stop: async timeoutMs => {
        if (lost) return
        // A node that left or missed heartbeats cannot confirm a stop; reconciliation stops the process when it returns.
        if (!node.healthy) { lose(); return }
        const timeout = timeoutMs ?? settings.shutdownTimeoutMs
        try {
          const stopped = await this.agent(node, `/v1/workers/${id}/stop`, { timeoutMs: timeout }, timeout + 5000)
          if (stopped.status !== 200 && stopped.status !== 404) throw new MonoripperError(errorCode(stopped.body) ?? 'CONTEXT_STOP_FAILED', `${context} failed to stop on node ${nodeId}`)
        } catch (error) {
          if (error instanceof MonoripperError) throw error
          throw new MonoripperError('NODE_UNREACHABLE', `Node ${nodeId} did not confirm the stop; the process may still run`)
        } finally { lose() }
      },
      kill: async () => {
        if (lost) return
        try { await this.agent(node, `/v1/workers/${id}/kill`, {}, 5000) } catch { /* the node may be partitioned; heartbeat reconciliation stops it later */ }
        finally { lose() }
      },
    }
    node.workers.set(id, { worker, generation: result.generation!, lose })
    return worker
  }

  private async handle(request: Request, server: Bun.Server<undefined>): Promise<Response> {
    if (!sameSecret(request.headers.get('x-monoripper-cluster-token'), this.token)) return publicError(401, 'UNAUTHENTICATED')
    const url = new URL(request.url)
    if (url.pathname === '/v1/nodes/heartbeat' && request.method === 'POST') {
      const body = await readControlBody(request)
      if ('status' in body) return publicError(body.status, 'INVALID_HEARTBEAT')
      if (body.value.project !== this.scope.project || body.value.environment !== this.scope.environment) return publicError(403, 'WRONG_SCOPE')
      const parsed = parseHeartbeat(body.value)
      return parsed ? this.heartbeat(parsed.beat, parsed.url) : publicError(400, 'INVALID_HEARTBEAT')
    }
    if (url.pathname === '/v1/nodes/leave' && request.method === 'POST') {
      const body = await readControlBody(request)
      if ('status' in body || typeof body.value.id !== 'string' || typeof body.value.instance !== 'string') return publicError('status' in body ? body.status : 400, 'INVALID_LEAVE')
      // Sent before the agent drains: withdraw its replicas now, so that running requests finish and new ones go elsewhere.
      const node = this.nodes.get(body.value.id)
      if (node && node.instance === body.value.instance) this.withdraw(node, true)
      return Response.json({ ok: true })
    }
    if (url.pathname.startsWith('/v1/services/')) {
      const node = this.nodes.get(request.headers.get('x-monoripper-node') ?? '')
      const caller = node?.healthy ? node.workers.get(request.headers.get('x-monoripper-caller-worker') ?? '')?.worker : undefined
      if (!caller || caller.exited) return publicError(401, 'UNAUTHENTICATED')
      const target = new URL(url.pathname.slice('/v1/services'.length) + url.search, 'http://services.local')
      return this.servicesCall(new Request(target, request), caller, { signal: request.signal, timeout: seconds => server.timeout(request, seconds) })
    }
    return publicError(404, 'NOT_FOUND')
  }

  private loseWorkers(node: NodeRecord) { for (const record of [...node.workers.values()]) record.lose() }
  private withdraw(node: NodeRecord, retire: boolean) {
    node.healthy = false
    if (retire) node.retired = [...node.retired, node.instance].slice(-16)
    this.loseWorkers(node)
  }

  /** Records liveness and answers with the replicas the agent must stop: ones this controller never assigned or already replaced. */
  private heartbeat(beat: Heartbeat, url: URL): Response {
    let node = this.nodes.get(beat.id)
    if (!node) {
      node = { id: beat.id, instance: beat.instance, url, maxReplicas: beat.maxReplicas, compatibility: beat.compatibility, lastSeen: 0, healthy: false, blockedUntil: 0,
        workers: new Map(), pending: new Set(), sequence: -1, strangers: 0, retired: [] }
      this.nodes.set(beat.id, node)
    }
    const replaced = node.instance !== beat.instance
    // A restarted agent comes back at the same address. Another address while the known agent is alive is a second agent with
    // the same id: accepting both in turn would withdraw all replicas on every heartbeat.
    if (node.retired.includes(beat.instance) || (replaced && node.healthy && node.url.href !== url.href)) {
      return Response.json({ error: 'NODE_ID_IN_USE', stop: beat.workers.map(worker => worker.id), heartbeatTimeoutMs: this.heartbeatTimeoutMs }, { status: 409 })
    }
    if (replaced) {
      // The previous process is gone, and its replicas with it.
      this.withdraw(node, true)
      node.instance = beat.instance
      node.sequence = -1
      node.strangers = 0
      node.blockedUntil = 0
    }
    if (node.url.href !== url.href) { this.loseWorkers(node); node.url = url }
    const arrived = !node.healthy
    node.lastSeen = performance.now()
    node.healthy = true
    let stop: string[] = [], freed = false
    if (beat.sequence > node.sequence) {
      node.sequence = beat.sequence
      node.maxReplicas = beat.maxReplicas
      node.compatibility = beat.compatibility
      const reported = new Set(beat.workers.map(worker => worker.id))
      for (const [id, record] of [...node.workers]) if (!reported.has(id) && beat.generation >= record.generation) record.lose()
      const { workers, pending } = node
      stop = [...reported].filter(id => !workers.has(id) && !pending.has(id))
      freed = stop.length < node.strangers
      node.strangers = stop.length
    }
    // Slots freed by a previous controller's replicas count like a new node: placement may have failed for lack of them.
    if (arrived || freed) queueMicrotask(() => this.onNodeReady())
    return Response.json({ stop, heartbeatTimeoutMs: this.heartbeatTimeoutMs })
  }

  /** Heartbeat loss removes the node's replicas from routing. It does not prove those processes stopped. */
  private expire() {
    const now = performance.now()
    // If this process did not run (blocked, stopped, starved), heartbeats wait unread in its sockets: do not count that time.
    const stalled = now - this.checkedAt - this.checkEveryMs
    this.checkedAt = now
    for (const node of this.nodes.values()) {
      if (stalled > this.checkEveryMs) node.lastSeen = Math.min(now, node.lastSeen + stalled)
      if (node.healthy) { if (now - node.lastSeen > this.heartbeatTimeoutMs) this.withdraw(node, false) }
      else if (now - node.lastSeen > forgetAfterMs && !node.pending.size) this.nodes.delete(node.id)
    }
  }
}
