import { MonoripperError } from './definitions'
import { sha256Digest, validDigest } from './archive'
import { inspectRelease } from './release'
import { bypassProxyForLoopback } from './loopback'

export interface RegistryEndpoint { url: string; token: string; /** PEM bundle for a private CA. */ ca?: string }
const loopback = new Set(['127.0.0.1', '[::1]', 'localhost'])
const fail = (code: string, message: string): never => { throw new MonoripperError(code, message) }

/** HTTPS, or plain HTTP to loopback only. No embedded credentials, query or fragment. */
export function registryBase(url: string): URL {
  let parsed: URL
  try { parsed = new URL(url) } catch { return fail('INVALID_CONFIG', 'Invalid registry URL') }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) fail('INVALID_CONFIG', 'Registry URL must not contain credentials, query or fragment')
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback.has(parsed.hostname))) fail('INVALID_CONFIG', 'Registry URL must use https unless it is loopback')
  if (!parsed.pathname.endsWith('/')) parsed.pathname += '/'
  return parsed
}
export function validToken(token: unknown): token is string { return typeof token === 'string' && /^[\x21-\x7e]{32,512}$/.test(token) }

/** A download or a short request that receives nothing for this long is given up. */
const stallTimeoutMs = 30_000
/** Upper bound for one complete upload or download. */
const transferTimeoutMs = 300_000

function request(endpoint: RegistryEndpoint, path: string, init: RequestInit & { signal: AbortSignal }) {
  if (!validToken(endpoint.token)) fail('INVALID_CONFIG', 'Registry credential must be 32–512 printable ASCII characters')
  const url = new URL(path, registryBase(endpoint.url))
  if (loopback.has(url.hostname)) bypassProxyForLoopback()
  const headers = new Headers(init.headers)
  headers.set('authorization', `Bearer ${endpoint.token}`)
  return fetch(url, { ...init, headers, redirect: 'manual', ...(endpoint.ca ? { tls: { ca: endpoint.ca } } : {}) })
}
/** One short request, or an upload, with transport failures reported as registry errors. */
async function send(endpoint: RegistryEndpoint, path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const signal = AbortSignal.timeout(timeoutMs)
  try { return await request(endpoint, path, { ...init, signal }) } catch (error) {
    if (error instanceof MonoripperError) throw error
    if (signal.aborted) return fail('REGISTRY_TIMEOUT', `Registry did not answer within ${timeoutMs / 1000} s`)
    return fail('REGISTRY_UNAVAILABLE', `Registry is unreachable: ${error instanceof Error ? error.message : 'connection failed'}`)
  }
}
async function failure(response: Response, action: string): Promise<never> {
  let code = 'REGISTRY_ERROR'
  try { const body = await response.json() as { error?: unknown }; if (typeof body.error === 'string' && /^[A-Z_]{1,64}$/.test(body.error)) code = body.error } catch { /* not JSON */ }
  return fail(code, `Registry ${action} failed with HTTP ${response.status}`)
}

export async function publishRelease(endpoint: RegistryEndpoint, archive: Uint8Array) {
  const { digest, manifest } = inspectRelease(archive)
  const response = await send(endpoint, `v1/projects/${manifest.project}/releases/${digest}/blob`, {
    method: 'PUT', body: new Blob([archive as Uint8Array<ArrayBuffer>]), headers: { 'content-type': 'application/gzip' } }, transferTimeoutMs)
  if (response.status !== 200 && response.status !== 201) return failure(response, 'upload')
  await response.body?.cancel()
  return { project: manifest.project, digest, ...(manifest.label ? { label: manifest.label } : {}), created: response.status === 201, bytes: archive.length }
}

export interface PublishedRelease { digest: string; label: string | null; bytes: number; publishedAt: string; damaged?: boolean }
const projectPath = (project: string) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(project) ? `v1/projects/${project}/releases` : fail('INVALID_ARGUMENT', 'Invalid project name')

/** Published releases of a project, newest first. */
export async function listReleases(endpoint: RegistryEndpoint, project: string): Promise<{ project: string; releases: PublishedRelease[] }> {
  const response = await send(endpoint, projectPath(project), {}, stallTimeoutMs)
  if (response.status !== 200) return failure(response, 'listing')
  return await response.json() as { project: string; releases: PublishedRelease[] }
}

/** Deletes one published release; needs the write credential. `deleted` is false when it was already absent. */
export async function deleteRelease(endpoint: RegistryEndpoint, project: string, digest: string): Promise<{ project: string; digest: string; deleted: boolean }> {
  if (!validDigest(digest)) fail('INVALID_ARGUMENT', 'Invalid release digest')
  const response = await send(endpoint, `${projectPath(project)}/${digest}`, { method: 'DELETE' }, stallTimeoutMs)
  if (response.status !== 200) return failure(response, 'deletion')
  return await response.json() as { project: string; digest: string; deleted: boolean }
}

/**
 * Downloads into memory up to `maxBytes`, then verifies the digest. An interrupted download leaves nothing behind, and a
 * registry that stops sending data for `stallTimeoutMs` ends it, so a hung registry cannot block deployments for long.
 */
export async function downloadRelease(endpoint: RegistryEndpoint, project: string, digest: string, maxBytes: number,
  options: { signal?: AbortSignal; stallTimeoutMs?: number } = {}): Promise<Uint8Array> {
  if (!validDigest(digest)) fail('INVALID_ARGUMENT', 'Invalid release digest')
  const limit = options.stallTimeoutMs ?? stallTimeoutMs
  const stall = new AbortController(), total = AbortSignal.timeout(transferTimeoutMs)
  const timer = setTimeout(() => stall.abort(), limit)
  const interrupted = (error: unknown, code: string, message: string): never => {
    if (error instanceof MonoripperError) throw error
    if (options.signal?.aborted) fail('SHUTTING_DOWN', 'Release download cancelled during shutdown')
    if (stall.signal.aborted) fail('REGISTRY_TIMEOUT', `Registry sent no data for ${limit / 1000} s`)
    if (total.aborted) fail('REGISTRY_TIMEOUT', `Release download took longer than ${transferTimeoutMs / 1000} s`)
    return fail(code, message)
  }
  try {
    let response: Response
    try {
      response = await request(endpoint, `v1/projects/${project}/releases/${digest}/blob`,
        { signal: AbortSignal.any([stall.signal, total, ...(options.signal ? [options.signal] : [])]) })
    } catch (error) { return interrupted(error, 'REGISTRY_UNAVAILABLE', 'Registry is unreachable') }
    timer.refresh()
    if (response.status !== 200) return await failure(response, 'download')
    const declared = Number(response.headers.get('content-length') ?? NaN)
    if (declared > maxBytes) { await response.body?.cancel(); fail('RELEASE_TOO_LARGE', 'Release exceeds the configured size limit') }
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for await (const chunk of response.body!) {
        timer.refresh()
        size += chunk.length
        if (size > maxBytes) fail('RELEASE_TOO_LARGE', 'Release exceeds the configured size limit')
        chunks.push(chunk)
      }
    } catch (error) { interrupted(error, 'DOWNLOAD_INTERRUPTED', 'Release download was interrupted') }
    if (Number.isFinite(declared) && declared !== size) fail('DOWNLOAD_INTERRUPTED', 'Release download was truncated')
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
    if (sha256Digest(bytes) !== digest) fail('DIGEST_MISMATCH', 'Downloaded release does not match its digest; publishing it again repairs a damaged registry copy')
    return bytes
  } finally { clearTimeout(timer) }
}
