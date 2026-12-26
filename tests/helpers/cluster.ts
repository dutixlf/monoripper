import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AssignmentSettings, Heartbeat } from '../../src/cluster'
import { runtimeCompatibility } from '../../src/release'
import { caFile, tls } from './releases'

export const ca = readFileSync(caFile, 'utf8')
export const serverTls = { cert: readFileSync(tls('server').certFile, 'utf8'), key: readFileSync(tls('server').keyFile, 'utf8') }
export const assignment: AssignmentSettings = { startupTimeoutMs: 10_000, shutdownTimeoutMs: 3000, maxRequestBodyBytes: 1024 * 1024,
  websocket: { maxMessageBytes: 65536, idleTimeoutSeconds: 120, maxBufferedBytes: 262144 } }

export function heartbeat(id: string, url: string, fields: Partial<Heartbeat> = {}): Heartbeat {
  return { instance: `${id}-1`, id, url, project: 'shop', environment: 'development', maxReplicas: 4, compatibility: runtimeCompatibility(), generation: 0, sequence: 0, workers: [], ...fields }
}

export interface TestCertificate { cert: string; key: string }
/** A throwaway CA with leaf certificates, valid for one day (or already expired). Nothing is kept after the call. */
export async function certificates<Name extends string>(leaves: Record<Name, { san: string; expired?: boolean }>): Promise<{ ca: string } & Record<Name, TestCertificate>> {
  const directory = await mkdtemp(join(tmpdir(), 'monoripper-certs-'))
  const openssl = async (...args: string[]) => {
    const child = Bun.spawn(['openssl', ...args], { cwd: directory, stdout: 'ignore', stderr: 'pipe' })
    const [message, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
    if (code !== 0) throw new Error(`openssl ${args[0]} failed: ${message}`)
  }
  const key = (name: string) => openssl('ecparam', '-genkey', '-noout', '-name', 'prime256v1', '-out', `${name}.key`)
  try {
    await key('ca')
    await openssl('req', '-x509', '-new', '-key', 'ca.key', '-days', '1', '-subj', '/CN=throwaway test CA', '-out', 'ca.crt')
    const out: Record<string, unknown> = { ca: await readFile(join(directory, 'ca.crt'), 'utf8') }
    for (const [name, leaf] of Object.entries(leaves) as [Name, { san: string; expired?: boolean }][]) {
      await key(name)
      await openssl('req', '-new', '-key', `${name}.key`, '-subj', `/CN=${name}`, '-out', `${name}.csr`)
      await writeFile(join(directory, `${name}.ext`), `subjectAltName=${leaf.san}\n`)
      await openssl('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-extfile', `${name}.ext`, '-out', `${name}.crt`,
        ...(leaf.expired ? ['-not_before', '20200101000000Z', '-not_after', '20200201000000Z'] : ['-days', '1']))
      out[name] = { cert: await readFile(join(directory, `${name}.crt`), 'utf8'), key: await readFile(join(directory, `${name}.key`), 'utf8') }
    }
    return out as { ca: string } & Record<Name, TestCertificate>
  } finally { await rm(directory, { recursive: true, force: true }) }
}
