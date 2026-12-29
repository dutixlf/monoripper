import { expect, test } from 'bun:test'
import { loadSync } from '@grpc/proto-loader'
import { join } from 'node:path'
import { commands } from '../../src/cli'
import { validateRuntimeConfig } from '../../src/config'
import { validateNodeConfig } from '../../src/node-agent'
import { validateApp } from '../../src/ownership'
import { validateRegistryConfig } from '../../src/registry'
import type * as v1 from './v1.0.0/index'

/** What 1.0.0 promised outside TypeScript. The declarations are compared in sdk.ts. */
const control = ['controller', 'project', 'environment', 'token-env', 'ca-file', 'server-name', 'tls']
const registry = ['registry', 'token-env', 'ca-file']
const cli: Record<string, string[]> = {
  serve: ['config', 'host', 'port'], check: ['app'], pack: ['app', 'out', 'label'], publish: [...registry, 'output'],
  releases: [...registry, 'project'], unpublish: [...registry, 'project', 'release'], registry: ['config'], node: ['config'], status: control,
  scale: [...control, 'wait', 'timeout-ms', 'context', 'replicas', 'request-id', 'expected-revision'],
  deploy: [...control, 'wait', 'timeout-ms', 'release', 'contexts', 'replicas', 'request-id'],
  autoscale: [...control, 'context', 'min', 'max', 'target-in-flight', 'disable'], operation: [...control, 'wait', 'timeout-ms', 'id'],
}

test('the CLI keeps every command and flag of 1.0.0', () => {
  for (const [name, flags] of Object.entries(cli)) {
    const command = commands[name]
    expect(command, name).toBeDefined()
    for (const flag of flags) expect(command!.options[flag]?.type, `${name} --${flag}`).toBe(['wait', 'tls', 'disable'].includes(flag) ? 'boolean' : 'string')
  }
  expect(commands.publish!.positionals).toBe(1)
})

test('control.proto keeps the methods, messages, field numbers and types of 1.0.0', () => {
  type Field = { name: string; number: number; type: string; typeName: string; label: string }
  const load = (file: string) => loadSync(join(import.meta.dir, file), { keepCase: true }) as unknown as Record<string, { type?: { field: Field[] } } & Record<string, unknown>>
  const before = load('v1.0.0/control.proto'), now = load('../../src/control.proto')
  let fields = 0
  for (const [name, definition] of Object.entries(before)) {
    expect(now[name], name).toBeDefined()
    if (!definition.type?.field) {
      for (const [method, item] of Object.entries(definition)) expect(now[name]![method]).toMatchObject({ path: (item as { path: string }).path })
      continue
    }
    for (const field of definition.type.field) {
      fields++
      const { number, type, typeName, label } = field
      expect(now[name]!.type!.field.find(item => item.name === field.name), `${name}.${field.name}`).toMatchObject({ number, type, typeName, label })
    }
  }
  expect(fields).toBeGreaterThan(50)
})

test('configs and manifests with every option of 1.0.0 are accepted', () => {
  const tls = { certFile: './a.crt', keyFile: './a.key' }
  const settings: v1.RuntimeSettings = {
    capacity: { maxReplicas: 0 }, services: { claims: ['sub'] }, autoscale: { intervalMs: 1000, upWindowMs: 10_000, downWindowMs: 60_000, cooldownMs: 30_000, maxStep: 2 },
    initial: { user: { replicas: 2 } }, http: { host: '127.0.0.1', port: 0, maxRequestBodyBytes: 1, trustedProxies: ['10.0.0.0/8', '::1'],
      websocket: { maxMessageBytes: 1, maxConnections: 1, idleTimeoutSeconds: 960, maxBufferedBytes: 1 } },
    admin: { host: '0.0.0.0', port: 9090 }, logging: { format: 'json' },
    lifecycle: { startupTimeoutMs: 1, shutdownTimeoutMs: 1, requestTimeoutMs: 1, streamIdleTimeoutMs: 0 },
    recovery: { maxRestarts: 0, backoffMs: 1, maxBackoffMs: 1, resetAfterMs: 1 }, environment: 'production', dataDir: './state',
    control: { host: '10.0.0.1', port: 50051, tokenEnv: 'TOKEN', tls }, env: { NAME: '' },
  }
  const source: v1.RuntimeConfig = { ...settings, app: './app.ts' }
  const release: v1.ReleaseRuntimeConfig = { ...settings, release: './release.json', registry: { url: 'https://registry/', tokenEnv: 'READ', caFile: './ca.crt' },
    cluster: { host: '10.0.0.1', port: 7400, tls, caFile: './ca.crt', tokenEnv: 'CLUSTER', heartbeatTimeoutMs: 5000 } }
  validateRuntimeConfig(source)
  validateRuntimeConfig(release)
  const node: v1.NodeConfig = { id: 'node-b', project: 'shop', environment: 'production', controller: { url: 'https://10.0.0.1:7400/', tokenEnv: 'CLUSTER', caFile: './ca.crt' },
    listen: { host: '10.0.0.2', port: 7443, tls }, advertise: 'https://10.0.0.2:7443/', registry: { url: 'https://registry/', tokenEnv: 'READ', caFile: './ca.crt' },
    dataDir: './data', capacity: { maxReplicas: 64 }, heartbeatMs: 1000, http: { websocket: settings.http!.websocket! }, logging: { format: 'text' }, env: { NAME: 'x' } }
  validateNodeConfig(node)
  const store: v1.RegistryConfig = { dataDir: './data', http: { host: '0.0.0.0', port: 4873, tls }, projects: { shop: { readTokenEnv: 'READ', writeTokenEnv: 'WRITE' } },
    limits: { maxArchiveBytes: 1, maxExtractedBytes: 1, maxEntries: 1 } }
  validateRegistryConfig(store)
  // 1.0.0 did not look at other fields of a rule, so neither may a later version.
  const rule = { method: '*', path: '/api/user/*', note: 'mine' }
  const app: v1.AppDefinition = { project: 'shop', tsconfig: './tsconfig.json', resources: { db: { entry: './db.ts', contexts: ['user'] } },
    contexts: { user: { entry: './user.ts', root: '.', resources: ['db'], owns: [rule] } } }
  validateApp(app)
})
