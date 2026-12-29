#!/usr/bin/env bun
import { parseArgs } from 'node:util'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { loadApp, loadRuntimeConfig } from './config'
import { checkApp } from './check'
import { serve } from './runtime'
import { MonoripperError, type RuntimeSettings } from './definitions'
import type { Operation } from './control-types'
import type { ControlClient } from './control-client'
import type { RegistryEndpoint } from './registry-client'
import { GrpcError, status as grpc } from './grpc'
import { validDigest } from './archive'
import { randomUUID } from 'node:crypto'

type Options = Record<string, { type: 'string' | 'boolean' }>
type Values = Record<string, string | boolean | undefined>
const text = { type: 'string' } as const, flag = { type: 'boolean' } as const
const control: Options = { controller: text, project: text, environment: text, 'token-env': text, 'ca-file': text, 'server-name': text, tls: flag }
const wait: Options = { wait: flag, 'timeout-ms': text }
const registry: Options = { registry: text, 'token-env': text, 'ca-file': text }
const controlUsage = `--controller <host:port> --project <name> [--environment <name>] [--token-env <name>]
  TLS controller: --ca-file <pem> [--server-name <name>], or --tls for a publicly trusted certificate`

export interface Command { usage: string; options: Options; positionals?: number; run(values: Values, positionals: string[]): Promise<void> }
export const commands: Record<string, Command> = {
  serve: { usage: 'serve --config <file> [--host <host>] [--port <port>]', options: { config: text, host: text, port: text }, run: serveConfig },
  check: { usage: 'check --app <manifest>', options: { app: text }, run: check },
  pack: { usage: 'pack --app <manifest> --out <release.tar.gz> [--label <label>]', options: { app: text, out: text, label: text }, run: packRelease },
  publish: { usage: 'publish <release.tar.gz> --registry <url> [--token-env <name>] [--ca-file <pem>] [--output <release.json>]', options: { ...registry, output: text }, positionals: 1, run: publish },
  releases: { usage: 'releases --registry <url> --project <name> [--token-env <name>] [--ca-file <pem>]', options: { ...registry, project: text }, run: releases },
  unpublish: { usage: 'unpublish --registry <url> --project <name> --release <release.json|sha256:...> [--token-env <name>] [--ca-file <pem>]', options: { ...registry, project: text, release: text }, run: unpublish },
  registry: { usage: 'registry --config <file>', options: { config: text }, run: values => longRunning('registry', values) },
  node: { usage: 'node --config <file>', options: { config: text }, run: values => longRunning('node', values) },
  status: { usage: `status ${controlUsage}`, options: control, run: values => remote(values, async client => print(await client.getStatus())) },
  scale: { usage: `scale --context <name> --replicas <count> [--wait [--timeout-ms <ms>]] [--request-id <id> --expected-revision <n>]\n  ${controlUsage}`,
    options: { ...control, ...wait, context: text, replicas: text, 'request-id': text, 'expected-revision': text }, run: scale },
  restart: { usage: `restart --contexts <a,b> [--request-id <base>] [--wait [--timeout-ms <ms>]]\n  ${controlUsage}`,
    options: { ...control, ...wait, contexts: text, 'request-id': text }, run: restart },
  deploy: { usage: `deploy --release <release.json|sha256:...> --contexts <a,b> [--replicas <count>] [--request-id <base>] [--wait [--timeout-ms <ms>]]\n  ${controlUsage}`,
    options: { ...control, ...wait, release: text, contexts: text, replicas: text, 'request-id': text }, run: deploy },
  autoscale: { usage: `autoscale --context <name> (--min <n> --max <n> --target-in-flight <n> | --disable)\n  ${controlUsage}`,
    options: { ...control, context: text, min: text, max: text, 'target-in-flight': text, disable: flag }, run: autoscale },
  operation: { usage: `operation --id <operationId> [--wait [--timeout-ms <ms>]]\n  ${controlUsage}`, options: { ...control, ...wait, id: text }, run: operation },
}
const help = `${Object.values(commands).map(command => `monoripper ${command.usage.split('\n')[0]}`).join('\n')}
monoripper --version

status, scale, restart, deploy, autoscale and operation also take:
  ${controlUsage}
Results are JSON on stdout, diagnostics go to stderr. Exit codes: 0 success, 1 failure, 2 invalid command, options or configuration,
3 accepted, but the result is not known yet (--wait timed out or lost the controller).`

const usage = (message: string): never => { throw new MonoripperError('INVALID_COMMAND', message) }
const print = (value: unknown) => console.log(JSON.stringify(value))
function required(values: Values, name: string): string {
  const value = values[name]
  return typeof value === 'string' && value ? value : usage(`--${name} is required`)
}
/** Decimal digits only: Number('') is 0, so an unset shell variable would otherwise scale to zero. */
function integer(values: Values, name: string, low: number, high: number): number | undefined {
  const value = values[name]
  if (value === undefined) return undefined
  const parsed = /^\d{1,10}$/.test(String(value)) ? Number(value) : NaN
  return parsed >= low && parsed <= high ? parsed : usage(`--${name} must be an integer from ${low} to ${high}, got ${JSON.stringify(value)}`)
}
function scopeName(values: Values, name: string) {
  const value = required(values, name)
  return /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value) ? value : usage(`Invalid --${name} name`)
}
const requiredInteger = (values: Values, name: string, low: number, high: number) => integer(values, name, low, high) ?? usage(`--${name} is required`)
/** Bun's resolve and syntax errors are not Error instances, and a module with several problems throws an AggregateError. */
function describe(error: unknown): string {
  if (error instanceof AggregateError && error.errors.length) return error.errors.map(describe).join('\n')
  if (error instanceof MonoripperError) return `${error.code}: ${error.message}`
  const message = (error as { message?: unknown } | undefined)?.message
  return typeof message === 'string' && message ? message : String(error)
}

async function writeAtomically(path: string, text: string) {
  const temporary = `${path}.${crypto.randomUUID()}.tmp`
  try { await writeFile(temporary, text, { mode: 0o644 }); await rename(temporary, path) } finally { await rm(temporary, { force: true }) }
}

async function releaseDigest(reference: string): Promise<string> {
  if (validDigest(reference)) return reference
  let digest: unknown
  try { digest = JSON.parse(await readFile(reference, 'utf8'))?.digest } catch (error) {
    if (!(error instanceof SyntaxError)) return usage(`Cannot read --release: ${describe(error)}`)
  }
  return validDigest(digest) ? digest : usage('--release needs a digest or a release.json written by publish')
}

async function remote(values: Values, run: (client: ControlClient, resume: (id: string) => string) => Promise<void>) {
  const address = required(values, 'controller'), project = scopeName(values, 'project')
  if (values.environment !== undefined) scopeName(values, 'environment')
  const tokenEnv = String(values['token-env'] ?? 'MONORIPPER_CONTROL_TOKEN')
  const token = process.env[tokenEnv]
  if (!token) throw new MonoripperError('INVALID_CONFIG', `Control credential environment variable ${tokenEnv} is not set`)
  const tls = values['ca-file'] || values['server-name'] || values.tls
    ? { ...(values['ca-file'] ? { ca: await readFile(String(values['ca-file']), 'utf8') } : {}), ...(values['server-name'] ? { serverName: String(values['server-name']) } : {}) }
    : undefined
  const { createControlClient } = await import('./control-client')
  const client = createControlClient({ address, project, token, ...(values.environment ? { environment: String(values.environment) } : {}), ...(tls ? { tls } : {}) })
  const quote = (value: string) => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`
  const connection = Object.keys(control).flatMap(name => values[name] === undefined ? [] : values[name] === true ? [`--${name}`] : [`--${name}`, quote(String(values[name]))])
  try { await run(client, id => `monoripper operation ${connection.join(' ')} --id ${id} --wait`) } finally { client.close() }
}

/** Waits for accepted operations. A timeout or a lost controller does not cancel them, so it prints how to resume and exits with 3. */
async function finish(client: ControlClient, accepted: Operation[], values: Values, resume: (id: string) => string): Promise<Operation[]> {
  let pending = false
  const timeout = integer(values, 'timeout-ms', 1, 0x7fffffff) ?? 30_000
  const results = values.wait ? await Promise.all(accepted.map(async operation => {
    if (operation.phase === 'succeeded' || operation.phase === 'failed') return operation
    try { return await client.waitOperation(operation.id, timeout) } catch (error) {
      const unknown = error instanceof MonoripperError ? error.code === 'DEADLINE_EXCEEDED' : error instanceof GrpcError && [grpc.UNAVAILABLE, grpc.DEADLINE_EXCEEDED].includes(error.code as 14 | 4)
      if (!unknown) throw error
      pending = true
      console.error(`${describe(error)}\nOperation ${operation.id}${operation.context ? ` (${operation.context})` : ''} was not cancelled. Resume waiting with:\n  ${resume(operation.id)}`)
      return operation
    }
  })) : accepted
  if (results.some(operation => operation.phase === 'failed')) process.exitCode = 1
  else if (pending && !process.exitCode) process.exitCode = 3
  return results
}

async function scale(values: Values) {
  const context = scopeName(values, 'context'), replicas = requiredInteger(values, 'replicas', 0, 64)
  const revision = integer(values, 'expected-revision', 0, 0xffffffff), requestId = requestIdOf(values)
  integer(values, 'timeout-ms', 1, 0x7fffffff)
  await remote(values, async (client, resume) => {
    const expectedRevision = revision ?? (await client.getStatus()).revision
    console.error(`Control requestId: ${requestId} expectedRevision: ${expectedRevision}`) // Keep the complete retry identity if the response is lost.
    const accepted = await client.setContext({ context, replicas, expectedRevision, requestId })
    print((await finish(client, [accepted], values, resume))[0])
  })
}
const longestSuffix = (contexts: string[]) => `:${contexts.reduce((a, b) => a.length >= b.length ? a : b)}`
function requestIdOf(values: Values, suffix = ''): string {
  const id = values['request-id'] === undefined ? randomUUID() : String(values['request-id'])
  return /^[\w.:-]+$/.test(id) && id.length + suffix.length <= 128 ? id : usage('--request-id must be 1 to 128 letters, digits, or _ . : - including the :<context> suffix of a deployment or restart')
}

function contextNames(values: Values) {
  const contexts = required(values, 'contexts').split(',').map(name => name.trim()).filter(Boolean)
  if (!contexts.length || new Set(contexts).size !== contexts.length || contexts.some(name => !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name))) usage('--contexts must list different context names separated by commas')
  return contexts
}
/** One operation per context; an atomic change of several is not promised. Each request uses the latest revision. */
async function changeEach(label: 'Deploy' | 'Restart', client: ControlClient, contexts: string[], base: string, change: { release: string; replicas?: number } | { restart: true }) {
  const accepted: Operation[] = []
  for (const context of contexts) {
    const requestId = `${base}:${context}`
    try {
      const expectedRevision = (await client.getStatus()).revision
      console.error(`${label} requestId: ${requestId} expectedRevision: ${expectedRevision}`)
      const operation = await client.setContext({ context, requestId, expectedRevision, ...change })
      console.error(`${label} operation: ${operation.id} context: ${context}`)
      accepted.push(operation)
    } catch (error) {
      if (!accepted.length) throw error
      console.error(`${label} of ${context} was not accepted: ${describe(error)}`)
      process.exitCode = 1
    }
  }
  return accepted
}

async function deploy(values: Values) {
  const reference = required(values, 'release')
  const contexts = contextNames(values)
  const replicas = integer(values, 'replicas', 0, 64)
  integer(values, 'timeout-ms', 1, 0x7fffffff)
  const base = requestIdOf(values, longestSuffix(contexts))
  const release = await releaseDigest(reference)
  await remote(values, async (client, resume) => {
    const accepted = await changeEach('Deploy', client, contexts, base, { release, ...(replicas !== undefined ? { replicas } : {}) })
    print({ release, operations: await finish(client, accepted, values, resume) })
  })
}
async function restart(values: Values) {
  const contexts = contextNames(values)
  integer(values, 'timeout-ms', 1, 0x7fffffff)
  const base = requestIdOf(values, longestSuffix(contexts))
  await remote(values, async (client, resume) => {
    print({ operations: await finish(client, await changeEach('Restart', client, contexts, base, { restart: true }), values, resume) })
  })
}

async function autoscale(values: Values) {
  const context = scopeName(values, 'context')
  const names = ['min', 'max', 'target-in-flight']
  if (values.disable && names.some(name => values[name] !== undefined)) usage('Use either --disable or --min, --max and --target-in-flight')
  const policy = values.disable ? undefined : { min: requiredInteger(values, 'min', 1, 64), max: requiredInteger(values, 'max', 1, 64), targetInFlight: requiredInteger(values, 'target-in-flight', 1, 1_000_000) }
  if (policy && policy.min > policy.max) usage('--min must not exceed --max')
  await remote(values, async client => print(await client.setAutoscale(context, policy)))
}

async function operation(values: Values) {
  const id = required(values, 'id')
  integer(values, 'timeout-ms', 1, 0x7fffffff)
  await remote(values, async (client, resume) => print((await finish(client, [await client.getOperation(id)], values, resume))[0]))
}

async function registryEndpoint(values: Values): Promise<RegistryEndpoint> {
  const url = required(values, 'registry')
  const tokenEnv = String(values['token-env'] ?? 'MONORIPPER_REGISTRY_TOKEN')
  const token = process.env[tokenEnv]
  if (!token) throw new MonoripperError('INVALID_CONFIG', `Registry credential environment variable ${tokenEnv} is not set`)
  return { url, token, ...(values['ca-file'] ? { ca: await readFile(String(values['ca-file']), 'utf8') } : {}) }
}

async function publish(values: Values, [archive]: string[]) {
  const endpoint = await registryEndpoint(values)
  const { publishRelease } = await import('./registry-client')
  const result = await publishRelease(endpoint, new Uint8Array(await readFile(archive!)))
  const record = { schemaVersion: 1, project: result.project, digest: result.digest, ...(result.label ? { label: result.label } : {}), bytes: result.bytes }
  if (values.output) await writeAtomically(resolve(String(values.output)), JSON.stringify(record, null, 2) + '\n')
  print({ ...record, created: result.created })
}
async function releases(values: Values) {
  const project = required(values, 'project'), endpoint = await registryEndpoint(values)
  print(await (await import('./registry-client')).listReleases(endpoint, project))
}
async function unpublish(values: Values) {
  const project = required(values, 'project'), digest = await releaseDigest(required(values, 'release')), endpoint = await registryEndpoint(values)
  print(await (await import('./registry-client')).deleteRelease(endpoint, project, digest))
}

async function packRelease(values: Values) {
  const app = required(values, 'app'), out = required(values, 'out')
  const { pack } = await import('./release')
  // Without a handler a signal ends the process at once and leaves the staging directory behind.
  const interrupt = new AbortController()
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) process.on(signal, () => { process.exitCode ||= code; interrupt.abort() })
  print(await pack({ app, out, signal: interrupt.signal, ...(values.label ? { label: String(values.label) } : {}) }))
}

async function check(values: Values) {
  const settings = await loadApp(required(values, 'app'))
  const diagnostics = checkApp(settings.app, { root: settings.root })
  for (const error of diagnostics) console.error(`${error.file}:${error.line}:${error.column} ${error.code}: ${error.message}`)
  if (diagnostics.length) process.exitCode = 1
  else console.error('Import boundaries: PASS')
  print({ status: diagnostics.length ? 'FAIL' : 'PASS', diagnostics })
}

async function serveConfig(values: Values) {
  const config = required(values, 'config')
  const port = integer(values, 'port', 0, 65535)
  const overrides: Partial<RuntimeSettings> = {}
  if (values.host !== undefined || port !== undefined) {
    overrides.http = { ...(values.host !== undefined ? { host: String(values.host) } : {}), ...(port !== undefined ? { port } : {}) }
  }
  const startup = new AbortController()
  let runtime: Awaited<ReturnType<typeof serve>> | undefined
  let stopping = false
  const shutdown = () => {
    if (stopping) return
    stopping = true
    startup.abort()
    if (runtime) runtime.stop().then(() => process.exit(0), error => {
      console.error(describe(error))
      process.exit(1)
    })
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  try {
    const settings = await loadRuntimeConfig(config, overrides)
    if (stopping) return
    runtime = await serve({ ...settings, startupSignal: startup.signal })
    if (stopping) { await runtime.stop(); return }
    console.log(JSON.stringify({ event: 'listening', url: runtime.url.href, workers: runtime.status(), ...(runtime.controlAddress ? { controlAddress: runtime.controlAddress } : {}), ...(runtime.adminUrl ? { adminUrl: runtime.adminUrl.href } : {}), ...(runtime.clusterUrl ? { clusterUrl: runtime.clusterUrl.href } : {}) }))
  } catch (error) {
    if (!(stopping && error instanceof MonoripperError && error.code === 'SHUTTING_DOWN')) throw error
  } finally {
    if (!runtime) { process.off('SIGTERM', shutdown); process.off('SIGINT', shutdown) }
  }
}

/** Registry and node agent: start from a config file, stop cleanly on SIGTERM/SIGINT. */
async function longRunning(command: 'registry' | 'node', values: Values) {
  const config = required(values, 'config')
  let service: { url: URL; stop(): Promise<void> }
  if (command === 'registry') {
    const { loadRegistryConfig, startRegistry } = await import('./registry')
    service = await startRegistry(await loadRegistryConfig(config))
  } else {
    const { loadNodeConfig, startNode } = await import('./node-agent')
    service = await startNode(await loadNodeConfig(config))
  }
  let stopping = false
  const shutdown = () => {
    if (stopping) return
    stopping = true
    service.stop().then(() => process.exit(0), error => { console.error(describe(error)); process.exit(1) })
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  console.log(JSON.stringify({ event: 'listening', role: command, url: service.url.href }))
}

async function main() {
  const [name, ...args] = process.argv.slice(2)
  if (name === '--version' || name === '-v') { console.log((await import('./release')).runtimeVersion()); return }
  if (!name || name === '--help' || name === '-h' || name === 'help') { console.log(help); return }
  const command = Object.hasOwn(commands, name) ? commands[name]! : usage(`Unknown command: ${name}. Run monoripper --help`)
  if (args.includes('--help') || args.includes('-h')) { console.log(`monoripper ${command.usage}`); return }
  try {
    let parsed: { values: Values; positionals: string[] }
    try { parsed = parseArgs({ args, strict: true, allowPositionals: !!command.positionals, options: command.options }) as typeof parsed }
    catch (error) { return usage(error instanceof Error ? error.message : 'Invalid options') }
    if (parsed.positionals.length !== (command.positionals ?? 0)) usage(`${name} takes ${command.positionals} file argument`)
    await command.run(parsed.values, parsed.positionals)
  } catch (error) {
    if (error instanceof MonoripperError && error.code === 'INVALID_COMMAND') console.error(`Usage: monoripper ${command.usage}`)
    throw error
  }
}

if (import.meta.main) {
  main().catch(error => {
    console.error(describe(error))
    process.exitCode ||= error instanceof MonoripperError && ['INVALID_COMMAND', 'INVALID_CONFIG', 'INVALID_ARGUMENT'].includes(error.code) ? 2 : 1
  })
}
