import { expect, test } from 'bun:test'
import * as grpc from '@grpc/grpc-js'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { controlService, type ControlMethodName } from '../../src/control-protocol'
import { connectGrpc, GrpcError, listenGrpc, status } from '../../src/grpc'
import { decode, encode } from '../../src/protobuf'
import { referenceControlService as reference } from '../helpers/grpc-reference'

const tls = join(import.meta.dir, '../fixtures/tls')
// Settles a promise into its error without expect().rejects, which stalls node:http2 clients on Bun 1.4.
const failure = (promise: Promise<unknown>) => promise.then(() => { throw new Error('Call unexpectedly succeeded') }, (error: unknown) => error as GrpcError)
const withoutOneofMarkers = (value: unknown): unknown => Array.isArray(value) ? value.map(withoutOneofMarkers)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([key]) => !key.startsWith('_')).map(([key, item]) => [key, withoutOneofMarkers(item)]))
    : value

const failure0 = { code: 'E', message: 'ünïcode ✓' }
const policy = { min: 1, max: 64, targetInFlight: 1_000_000 }
const samples: Record<ControlMethodName, { request: object[]; response: object[] }> = {
  SetContext: {
    request: [{ project: 'p', environment: 'e', requestId: 'r', expectedRevision: 0, context: 'api', replicas: 0, release: `sha256:${'a'.repeat(64)}` },
      { project: 'p', environment: 'e', requestId: 'r', context: 'api' }, {}],
    response: [{ id: 'id', requestId: 'r', context: 'api', replicas: 3, revision: 0xffffffff, phase: 'failed', createdAt: Date.now(), updatedAt: 2 ** 53 - 1,
      error: failure0, release: 'sha256:x', step: 'draining', warning: failure0, origin: 'autoscaler' }, {}],
  },
  GetStatus: {
    request: [{ project: 'p', environment: 'e' }, {}],
    response: [{ project: 'p', environment: 'e', revision: 7, persistent: true, healthy: true,
      contexts: [{ name: 'a', desiredReplicas: 2, readyReplicas: 1, restarts: 3, error: failure0, release: 'r', servingRelease: 's', lastGoodRelease: 'l', autoscale: policy },
        { name: 'b', desiredReplicas: 0, readyReplicas: 0, restarts: 0 }],
      workers: [{ context: 'a', pid: 4_194_304, ready: true, draining: true, release: 'r', node: 'n' }, { context: 'b', pid: 1, ready: false }],
      nodes: [{ id: 'n', healthy: true, maxReplicas: 64, replicas: 2, lastSeenMs: Date.now() }], error: failure0 }, {}],
  },
  GetOperation: { request: [{ project: 'p', environment: 'e', id: 'id' }, {}], response: [] },
  SetAutoscale: {
    request: [{ project: 'p', environment: 'e', context: 'a', policy }, { project: 'p', environment: 'e', context: 'a' }],
    response: [{ context: 'a', policy, revision: 9 }, { context: 'a', revision: 9 }],
  },
}

test('the built-in codec and src/control.proto under protobufjs encode and decode every control message identically', () => {
  for (const [name, { request, response }] of Object.entries(samples) as [ControlMethodName, typeof samples[ControlMethodName]][]) {
    const ours = controlService[name], theirs = reference[name]!
    expect(theirs.path).toBe(ours.path)
    for (const value of request) {
      expect(decode(ours.request, theirs.requestSerialize(value))).toEqual(withoutOneofMarkers(theirs.requestDeserialize(theirs.requestSerialize(value))) as Record<string, unknown>)
      expect(withoutOneofMarkers(theirs.requestDeserialize(Buffer.from(encode(ours.request, value as Record<string, unknown>))))).toEqual(decode(ours.request, encode(ours.request, value as Record<string, unknown>)))
    }
    for (const value of response) {
      expect(decode(ours.response, theirs.responseSerialize(value))).toEqual(withoutOneofMarkers(theirs.responseDeserialize(theirs.responseSerialize(value))) as Record<string, unknown>)
      expect(withoutOneofMarkers(theirs.responseDeserialize(Buffer.from(encode(ours.response, value as Record<string, unknown>))))).toEqual(decode(ours.response, encode(ours.response, value as Record<string, unknown>)))
    }
  }
})

test('the codec skips unknown fields and rejects truncated or malformed input', () => {
  const known = encode(controlService.GetStatus.request, { project: 'p' })
  const unknown = Uint8Array.from([0x48, 0x96, 0x01, 0x52, 0x01, 0x78, 0x5d, 1, 2, 3, 4, 0x61, 1, 2, 3, 4, 5, 6, 7, 8])
  expect(decode(controlService.GetStatus.request, Uint8Array.from([...unknown, ...known]))).toEqual({ project: 'p', environment: '' })
  for (const bad of [[0x0a, 0x05, 0x61], [0x08], [0x0a], [0x0b], [0x08, ...Array(11).fill(0xff)], [0x08, 0x01]]) {
    expect(() => decode(controlService.GetStatus.request, Uint8Array.from(bad))).toThrow()
  }
})

async function ourServer(slowMs = 0, credentials?: { cert: Buffer; key: Buffer }) {
  return listenGrpc({ host: '127.0.0.1', port: 0, ...(credentials ? { tls: credentials } : {}), methods: [
    [controlService.GetStatus, async (request, headers) => {
      if (headers.authorization !== 'Bearer test-only') throw new GrpcError(status.UNAUTHENTICATED, 'Denied: 100% ✗')
      if (request.project === 'slow') await Bun.sleep(slowMs)
      return { project: request.project, environment: request.environment, revision: 1, contexts: [{ name: 'a', desiredReplicas: 1 }], workers: [] }
    }],
    [controlService.SetContext, () => { throw new Error('private detail') }],
  ] })
}

test('a grpc-js client talks to the built-in server: metadata, status details, unknown methods, deadlines, limits and bad bodies', async () => {
  const server = await ourServer(500)
  const client = new grpc.Client(`127.0.0.1:${server.port}`, grpc.credentials.createInsecure())
  const call = (method: ControlMethodName, input: unknown, token = 'test-only', timeout = 2000, serialize = reference[method]!.requestSerialize) =>
    new Promise<any>((resolve, reject) => {
      const metadata = new grpc.Metadata()
      metadata.set('authorization', `Bearer ${token}`)
      client.makeUnaryRequest(reference[method]!.path, serialize, reference[method]!.responseDeserialize, input, metadata, { deadline: Date.now() + timeout },
        (error, value) => error ? reject(error) : resolve(value))
    })
  try {
    expect(await call('GetStatus', { project: 'p', environment: 'e' })).toMatchObject({ project: 'p', environment: 'e', revision: 1, contexts: [{ name: 'a', desiredReplicas: 1 }] })
    expect(await failure(call('GetStatus', {}, 'wrong'))).toMatchObject({ code: grpc.status.UNAUTHENTICATED, details: 'Denied: 100% ✗' })
    expect(await failure(call('SetContext', {}))).toMatchObject({ code: grpc.status.INTERNAL, details: 'Internal error' })
    expect(await failure(call('GetOperation', {}))).toMatchObject({ code: grpc.status.UNIMPLEMENTED })
    expect(await failure(call('GetStatus', { project: 'slow' }, 'test-only', 50))).toMatchObject({ code: grpc.status.DEADLINE_EXCEEDED })
    expect(await failure(call('GetStatus', {}, 'test-only', 2000, () => Buffer.from([0x0a, 0x05, 0x61])))).toMatchObject({ code: grpc.status.INTERNAL })
    expect(await failure(call('GetStatus', { project: 'x'.repeat(1024 * 1024 + 1) }))).toMatchObject({ code: grpc.status.RESOURCE_EXHAUSTED })
    expect(await call('GetStatus', { project: 'still-serving' })).toMatchObject({ project: 'still-serving' })
  } finally { client.close(); server.close() }
})

test('the built-in client talks to a grpc-js server: responses, status details, deadlines and unavailable servers', async () => {
  const server = new grpc.Server()
  server.addService(reference, {
    GetStatus(call: grpc.ServerUnaryCall<{ project: string }, unknown>, callback: grpc.sendUnaryData<unknown>) {
      if (call.metadata.get('authorization')[0] !== 'Bearer test-only') callback({ code: grpc.status.PERMISSION_DENIED, details: 'Denied ✗' })
      else if (call.request.project === 'slow') setTimeout(() => callback(null, {}), 500)
      else callback(null, samples.GetStatus.response[0])
    },
  })
  const port = await new Promise<number>((resolve, reject) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (error, port) => error ? reject(error) : resolve(port)))
  const client = connectGrpc({ host: '127.0.0.1', port })
  const auth = { authorization: 'Bearer test-only' }
  try {
    expect(await client.call(controlService.GetStatus, { project: 'p' }, auth, 2000)).toEqual(decode(controlService.GetStatus.response, encode(controlService.GetStatus.response, samples.GetStatus.response[0] as Record<string, unknown>)))
    expect(await failure(client.call(controlService.GetStatus, {}, {}, 2000))).toMatchObject({ code: status.PERMISSION_DENIED, details: 'Denied ✗', message: '7 PERMISSION_DENIED: Denied ✗' })
    expect(await failure(client.call(controlService.SetContext, {}, auth, 2000))).toMatchObject({ code: status.UNIMPLEMENTED })
    expect(await failure(client.call(controlService.GetStatus, { project: 'slow' }, auth, 50))).toMatchObject({ code: status.DEADLINE_EXCEEDED })
  } finally { client.close(); server.forceShutdown() }
  const closed = connectGrpc({ host: '127.0.0.1', port })
  try { expect(await failure(closed.call(controlService.GetStatus, {}, auth, 2000))).toMatchObject({ code: status.UNAVAILABLE }) } finally { closed.close() }
  expect(await failure(closed.call(controlService.GetStatus, {}, auth, 2000))).toMatchObject({ code: status.UNAVAILABLE })
})

test('TLS control verifies the server certificate against the supplied CA and name', async () => {
  const server = await ourServer(0, { cert: readFileSync(join(tls, 'server.crt')), key: readFileSync(join(tls, 'server.key')) })
  const ca = readFileSync(join(tls, 'ca.crt'), 'utf8')
  const auth = { authorization: 'Bearer test-only' }
  const attempt = async (host: string, options: { ca?: string; serverName?: string }) => {
    const client = connectGrpc({ host, port: server.port, tls: options })
    try { return await client.call(controlService.GetStatus, { project: 'tls' }, auth, 2000) } finally { client.close() }
  }
  try {
    expect(await attempt('127.0.0.1', { ca })).toMatchObject({ project: 'tls' })
    expect(await attempt('localhost', { ca })).toMatchObject({ project: 'tls' })
    expect(await attempt('127.0.0.1', { ca, serverName: 'localhost' })).toMatchObject({ project: 'tls' })
    expect(await failure(attempt('127.0.0.1', { ca, serverName: 'wrong.example' }))).toMatchObject({ code: status.UNAVAILABLE })
    expect(await failure(attempt('127.0.0.1', { ca: readFileSync(join(tls, 'other.crt'), 'utf8') }))).toMatchObject({ code: status.UNAVAILABLE })
    expect(await failure(attempt('127.0.0.1', {}))).toMatchObject({ code: status.UNAVAILABLE })
    const referenceClient = new grpc.Client(`localhost:${server.port}`, grpc.credentials.createSsl(Buffer.from(ca)))
    try {
      const metadata = new grpc.Metadata(); metadata.set('authorization', 'Bearer test-only')
      const method = reference.GetStatus!
      expect(await new Promise((resolve, reject) => referenceClient.makeUnaryRequest(method.path, method.requestSerialize, method.responseDeserialize, { project: 'grpc-js-tls' }, metadata,
        { deadline: Date.now() + 2000 }, (error, value) => error ? reject(error) : resolve(value)))).toMatchObject({ project: 'grpc-js-tls' })
    } finally { referenceClient.close() }
  } finally { server.close() }
})
