import { expect, test } from 'bun:test'
import { createControlClient } from '../../src/control-client'
import { controlService } from '../../src/control-protocol'
import { listenGrpc } from '../../src/grpc'
import { failure } from '../helpers/failure'

test('a wait that ends during a poll reports the same error as one that ends between polls', async () => {
  const id = crypto.randomUUID()
  let calls = 0
  const operation = { id, requestId: 'r', context: 'api', replicas: 1, revision: 1, phase: 'applying', createdAt: 1, updatedAt: 1 }
  const server = await listenGrpc({ host: '127.0.0.1', port: 0, methods: [[controlService.GetOperation, () => calls++ ? new Promise(() => {}) : operation]] })
  const client = createControlClient({ address: `127.0.0.1:${server.port}`, token: 't', project: 'p' })
  try { expect((await failure(client.waitOperation(id, 100))).code).toBe('DEADLINE_EXCEEDED') } finally { client.close(); server.close() }
})
