import type { ServiceDefinition } from '@grpc/grpc-js'
import { loadSync } from '@grpc/proto-loader'
import { fileURLToPath } from 'node:url'

/** The published control.proto loaded by the reference grpc-js/protobufjs stack, to check wire compatibility. */
export const referenceControlService = loadSync(fileURLToPath(new URL('../../src/control.proto', import.meta.url)), {
  keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true, arrays: true,
})['monoripper.v1.Control'] as ServiceDefinition
