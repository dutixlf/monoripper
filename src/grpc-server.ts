import { timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { controlService } from './control-protocol'
import { MonoripperError, type RuntimeConfig } from './definitions'
import type { Controller } from './controller'
import type { SetContextRequest } from './control-types'
import { GrpcError, listenGrpc, status, type GrpcHandler } from './grpc'

const codes: Record<string, number> = {
  INVALID_ARGUMENT: status.INVALID_ARGUMENT, INVALID_CONFIG: status.INVALID_ARGUMENT,
  PERMISSION_DENIED: status.PERMISSION_DENIED, CONFLICT: status.ABORTED, BUSY: status.FAILED_PRECONDITION,
  ALREADY_EXISTS: status.ALREADY_EXISTS, NOT_FOUND: status.NOT_FOUND,
  CAPACITY_EXCEEDED: status.RESOURCE_EXHAUSTED, SHUTTING_DOWN: status.UNAVAILABLE,
  STATE_UNAVAILABLE: status.UNAVAILABLE, STATE_WRITE_FAILED: status.UNAVAILABLE, UNIMPLEMENTED: status.UNIMPLEMENTED,
  RELEASES_DISABLED: status.FAILED_PRECONDITION, AUTOSCALE_ACTIVE: status.FAILED_PRECONDITION,
}
export async function startControlServer(controller: Controller, config: NonNullable<RuntimeConfig['control']>, token: string) {
  const expected = Buffer.from(`Bearer ${token}`)
  function handler<T extends { project: string; environment: string }>(run: (input: T) => unknown): GrpcHandler {
    return async request => {
      const input = request as T
      const scope = controller.store.current
      if (input.project !== scope.project || input.environment !== scope.environment) throw new GrpcError(status.PERMISSION_DENIED, 'Wrong project or environment')
      try { return await run(input) } catch (error) {
        throw error instanceof MonoripperError ? new GrpcError(codes[error.code] ?? status.INTERNAL, error.message) : new GrpcError(status.INTERNAL, 'Control request failed')
      }
    }
  }
  const host = config.host ?? '127.0.0.1'
  if (!config.tls && !['127.0.0.1', '::1'].includes(host)) throw new MonoripperError('INVALID_CONFIG', 'Control without TLS permits loopback only')
  const bracketed = host.includes(':') ? `[${host}]` : host
  const server = await listenGrpc({
    host, port: config.port ?? 50051,
    ...(config.tls ? { tls: { cert: readFileSync(config.tls.certFile), key: readFileSync(config.tls.keyFile) } } : {}),
    authorize(headers) {
      const received = Buffer.from(headers.authorization ?? '')
      if (received.length !== expected.length || !timingSafeEqual(received, expected)) throw new GrpcError(status.UNAUTHENTICATED, 'Invalid control credential')
    },
    methods: [
      [controlService.SetContext, handler<SetContextRequest>(input => controller.set({ project: input.project, environment: input.environment,
        requestId: input.requestId, context: input.context, expectedRevision: input.expectedRevision,
        ...(input.replicas !== undefined && input.replicas !== null ? { replicas: input.replicas } : {}),
        ...(input.release ? { release: input.release } : {}), ...(input.restart ? { restart: true } : {}) }))],
      [controlService.GetStatus, handler(() => controller.status())],
      [controlService.GetOperation, handler<{ project: string; environment: string; id: string }>(input => controller.operation(input.id))],
      [controlService.SetAutoscale, handler<{ project: string; environment: string; context: string; policy?: { min: number; max: number; targetInFlight: number } | null }>(input =>
        controller.setAutoscale({ project: input.project, environment: input.environment, context: input.context, ...(input.policy ? { policy: input.policy } : {}) }))],
    ],
  })
  return { address: `${bracketed}:${server.port}`, close: () => server.close() }
}
