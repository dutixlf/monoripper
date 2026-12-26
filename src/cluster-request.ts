import { timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import { connect } from 'node:tls'

const maxResponseBytes = 1024 * 1024
/** Heartbeats and assignments are small; anything larger is not one. */
export const maxControlBytes = 1024 * 1024

export function sameSecret(supplied: string | null, expected: string): boolean {
  const a = Buffer.from(supplied ?? ''), b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

export type ControlBody = { value: Record<string, unknown> } | { status: 400 | 413 }
/** Reads a JSON object of at most `maxControlBytes`. */
export async function readControlBody(request: Request): Promise<ControlBody> {
  if (Number(request.headers.get('content-length') ?? 0) > maxControlBytes) return { status: 413 }
  const decoder = new TextDecoder()
  let text = '', size = 0
  try {
    for await (const chunk of request.body ?? []) {
      size += chunk.length
      if (size > maxControlBytes) return { status: 413 }
      text += decoder.decode(chunk, { stream: true })
    }
    const value: unknown = JSON.parse(text + decoder.decode())
    return value && typeof value === 'object' && !Array.isArray(value) ? { value: value as Record<string, unknown> } : { status: 400 }
  } catch { return { status: 400 } }
}

/** Decodes a chunked body; undefined until its last chunk has arrived. */
function dechunk(data: Buffer): Buffer | undefined {
  const parts: Buffer[] = []
  let offset = 0
  while (true) {
    const line = data.indexOf('\r\n', offset)
    if (line < 0) return undefined
    const size = /^[0-9a-f]{1,8}(?=;|$)/i.exec(data.toString('latin1', offset, line))?.[0]
    if (size === undefined) throw new Error('Malformed control response')
    const start = line + 2, end = start + parseInt(size, 16)
    if (end === start) return Buffer.concat(parts)
    if (end + 2 > data.length) return undefined
    parts.push(data.subarray(start, end))
    offset = end + 2
  }
}

/** Undefined while the response is incomplete. */
function parseResponse(data: Buffer): { status: number; body: unknown } | undefined {
  const end = data.indexOf('\r\n\r\n')
  if (end < 0) return undefined
  const head = data.toString('latin1', 0, end)
  const status = Number(/^HTTP\/1\.1 (\d{3})(?: |\r|$)/.exec(head)?.[1])
  const length = /^content-length:[ \t]*(\d+)[ \t]*$/im.exec(head)?.[1]
  const chunked = /^transfer-encoding:[ \t]*chunked[ \t]*$/im.test(head)
  if (!status || (length === undefined && !chunked)) throw new Error('Malformed control response')
  const rest = data.subarray(end + 4)
  const payload = chunked ? dechunk(rest) : rest.length >= Number(length) ? rest.subarray(0, Number(length)) : undefined
  if (!payload) return undefined
  let body: unknown
  try { body = JSON.parse(payload.toString('utf8')) } catch { /* not JSON: the caller decides by status */ }
  return { status, body }
}

/**
 * One JSON POST between the controller and an agent, on its own verified TLS connection.
 * fetch() is not used: Bun allows 256 concurrent fetches per process and queues the rest, so proxied streams would hold
 * back heartbeats and stop requests. The certificate is always verified, also under NODE_TLS_REJECT_UNAUTHORIZED=0.
 */
export function postJson(url: URL, body: unknown, options: { ca: string; token: string; timeoutMs: number; signal?: AbortSignal }): Promise<{ status: number; body: unknown }> {
  const payload = Buffer.from(JSON.stringify(body))
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1')
  return new Promise((resolve, reject) => {
    let received = Buffer.alloc(0)
    const settle = (action: () => void) => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', aborted)
      socket.destroy()
      action()
    }
    const fail = (message: string) => settle(() => reject(new Error(message)))
    const aborted = () => fail('Control request aborted')
    const socket = connect({ host, port: Number(url.port || 443), ca: options.ca, rejectUnauthorized: true, ...(isIP(host) ? {} : { servername: host }) }, () => {
      socket.write(Buffer.concat([Buffer.from([`POST ${url.pathname}${url.search} HTTP/1.1`, `Host: ${url.host}`, 'Connection: close', 'Content-Type: application/json',
        `Content-Length: ${payload.length}`, `x-monoripper-cluster-token: ${options.token}`].join('\r\n') + '\r\n\r\n'), payload]))
    })
    const timer = setTimeout(() => fail('Control request timed out'), options.timeoutMs)
    socket.on('data', (chunk: Buffer) => {
      if (received.length + chunk.length > maxResponseBytes) return fail('Control response is too large')
      received = Buffer.concat([received, chunk])
      let response: ReturnType<typeof parseResponse>
      try { response = parseResponse(received) } catch { return fail('Malformed control response') }
      if (response) settle(() => resolve(response))
    })
    socket.on('error', error => fail(`Control connection failed: ${(error as NodeJS.ErrnoException).code ?? error.message}`))
    socket.on('close', () => fail('Control response was cut off'))
    if (options.signal?.aborted) aborted()
    else options.signal?.addEventListener('abort', aborted, { once: true })
  })
}
