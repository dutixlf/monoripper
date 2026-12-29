import { message, type MessageType } from './protobuf'

// Mirrors src/control.proto; tests/compat/control-wire.test.ts checks both against protobufjs.
const Scope = message({ 1: { name: 'project', type: 'string' }, 2: { name: 'environment', type: 'string' } })
const SetContextRequest = message({
  1: { name: 'project', type: 'string' }, 2: { name: 'environment', type: 'string' }, 3: { name: 'requestId', type: 'string' },
  4: { name: 'expectedRevision', type: 'uint32', optional: true }, 5: { name: 'context', type: 'string' },
  6: { name: 'replicas', type: 'uint32', optional: true }, 7: { name: 'release', type: 'string', optional: true },
  8: { name: 'restart', type: 'bool', optional: true },
})
const OperationRequest = message({ 1: { name: 'project', type: 'string' }, 2: { name: 'environment', type: 'string' }, 3: { name: 'id', type: 'string' } })
const Failure = message({ 1: { name: 'code', type: 'string' }, 2: { name: 'message', type: 'string' } })
const Operation = message({
  1: { name: 'id', type: 'string' }, 2: { name: 'requestId', type: 'string' }, 3: { name: 'context', type: 'string' },
  4: { name: 'replicas', type: 'uint32' }, 5: { name: 'revision', type: 'uint32' }, 6: { name: 'phase', type: 'string' },
  7: { name: 'createdAt', type: 'uint64' }, 8: { name: 'updatedAt', type: 'uint64' }, 9: { name: 'error', type: Failure },
  10: { name: 'release', type: 'string' }, 11: { name: 'step', type: 'string' }, 12: { name: 'warning', type: Failure },
  13: { name: 'origin', type: 'string' },
})
const Worker = message({
  1: { name: 'context', type: 'string' }, 2: { name: 'pid', type: 'uint32' }, 3: { name: 'ready', type: 'bool' },
  4: { name: 'draining', type: 'bool' }, 5: { name: 'release', type: 'string' }, 6: { name: 'node', type: 'string' },
})
const Policy = message({ 1: { name: 'min', type: 'uint32' }, 2: { name: 'max', type: 'uint32' }, 3: { name: 'targetInFlight', type: 'uint32' } })
const Context = message({
  1: { name: 'name', type: 'string' }, 2: { name: 'desiredReplicas', type: 'uint32' }, 3: { name: 'readyReplicas', type: 'uint32' },
  4: { name: 'restarts', type: 'uint32' }, 5: { name: 'error', type: Failure }, 6: { name: 'release', type: 'string' },
  7: { name: 'servingRelease', type: 'string' }, 8: { name: 'lastGoodRelease', type: 'string' }, 9: { name: 'autoscale', type: Policy },
})
const Node = message({
  1: { name: 'id', type: 'string' }, 2: { name: 'healthy', type: 'bool' }, 3: { name: 'maxReplicas', type: 'uint32' },
  4: { name: 'replicas', type: 'uint32' }, 5: { name: 'lastSeenMs', type: 'uint64' },
})
const Status = message({
  1: { name: 'project', type: 'string' }, 2: { name: 'environment', type: 'string' }, 3: { name: 'revision', type: 'uint32' },
  4: { name: 'persistent', type: 'bool' }, 5: { name: 'healthy', type: 'bool' }, 6: { name: 'contexts', type: Context, repeated: true },
  7: { name: 'workers', type: Worker, repeated: true }, 8: { name: 'nodes', type: Node, repeated: true },
  9: { name: 'error', type: Failure },
})
const SetAutoscaleRequest = message({
  1: { name: 'project', type: 'string' }, 2: { name: 'environment', type: 'string' }, 3: { name: 'context', type: 'string' },
  4: { name: 'policy', type: Policy },
})
const AutoscaleResult = message({ 1: { name: 'context', type: 'string' }, 2: { name: 'policy', type: Policy }, 3: { name: 'revision', type: 'uint32' } })

export interface ControlMethod { path: string; request: MessageType; response: MessageType }
const method = (name: string, request: MessageType, response: MessageType): ControlMethod => ({ path: `/monoripper.v1.Control/${name}`, request, response })
export const controlService = {
  SetContext: method('SetContext', SetContextRequest, Operation),
  GetStatus: method('GetStatus', Scope, Status),
  GetOperation: method('GetOperation', OperationRequest, Operation),
  SetAutoscale: method('SetAutoscale', SetAutoscaleRequest, AutoscaleResult),
}
export type ControlMethodName = keyof typeof controlService
