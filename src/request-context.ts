import { MonoripperError, type ServiceFetchInit, type Services } from './definitions'

export interface RequestContext {
  traceId: string
  requestId: string
  /** Local epoch milliseconds by which the gateway expects response headers; a response body may take longer. */
  deadline: number
  /** Calling context for `services.fetch` requests; absent for public ingress. */
  caller?: string
  claims: Record<string, string>
}
export const traceRule = /^[0-9a-f]{32}$/
export const claimName = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/
const randomHex = (bytes: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString('hex')
export const newTraceId = () => randomHex(16)

/** W3C traceparent trace-id when valid and non-zero, otherwise a new random id. */
export function traceFrom(headers: Headers): string {
  const match = /^(?!ff)[0-9a-f]{2}-([0-9a-f]{32})-(?!0{16})[0-9a-f]{16}-[0-9a-f]{2}$/.exec(headers.get('traceparent')?.trim() ?? '')
  return match && !/^0+$/.test(match[1]!) ? match[1]! : newTraceId()
}

const maxClaimsHeader = 4096
/** JSON escapes keep the internal header ASCII even for non-Latin claim values. */
export const claimsHeader = (claims: Record<string, string>) => JSON.stringify(claims).replace(/[\x7f-\uffff]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))

/** Parses the claim header; anything malformed yields no claims rather than partial trust. */
export function parseClaims(value: string | null, allowed?: readonly string[]): Record<string, string> {
  if (!value || value.length > maxClaimsHeader) return {}
  try {
    const parsed = JSON.parse(value) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [name, claim] of Object.entries(parsed)) {
      if (!claimName.test(name) || typeof claim !== 'string' || claim.length > 256 || (allowed && !allowed.includes(name))) continue
      out[name] = claim
    }
    return out
  } catch { return {} }
}

/**
 * The gateway's request envelope. The headers are trusted only inside a worker: the gateway removes
 * them from external requests and workers reject requests without the internal credential.
 */
export function requestContext(request: Request): RequestContext {
  const headers = request.headers
  const remaining = Number(headers.get('x-monoripper-deadline-ms'))
  const caller = headers.get('x-monoripper-caller')
  return {
    traceId: headers.get('x-monoripper-trace-id') ?? newTraceId(),
    requestId: headers.get('x-monoripper-request-id') ?? crypto.randomUUID(),
    deadline: (Number(headers.get('x-monoripper-received-ms')) || Date.now()) + (Number.isSafeInteger(remaining) && remaining > 0 ? remaining : 30_000),
    ...(caller ? { caller } : {}),
    claims: parseClaims(headers.get('x-monoripper-claims')),
  }
}

/**
 * Before 1.4.0 Bun's fetch sends a request again, POST included, when its reused connection dies, and appends the second
 * response to the part of the first it already delivered. A connection per call avoids both.
 */
const reuseConnections = Bun.semver.satisfies(Bun.version, '>=1.4.0')

/** Calls other contexts from inside a replica; the runtime supplies the listener URL and credential through the environment. */
export const services: Services = {
    async fetch(path: string, init: ServiceFetchInit = {}) {
      const url = process.env.MONORIPPER_SERVICES_URL, token = process.env.MONORIPPER_SERVICES_TOKEN
      if (!url || !token) throw new MonoripperError('SERVICES_UNAVAILABLE', 'services.fetch is available inside a running context only')
      if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) throw new MonoripperError('INVALID_ARGUMENT', 'services.fetch takes a path such as /billing/invoices')
      const endpoint = new URL(url)
      const target = new URL(path, endpoint)
      // Check the parsed destination before attaching credentials: URL parsing normalizes separators.
      if (target.origin !== endpoint.origin) throw new MonoripperError('INVALID_ARGUMENT', 'services.fetch path must stay on the runtime listener')
      const { request, claims, ...rest } = init
      const headers = new Headers(rest.headers)
      for (const name of [...headers.keys()]) if (name.toLowerCase().startsWith('x-monoripper-')) headers.delete(name)
      headers.set('x-monoripper-services-token', token)
      if (claims) {
        const value = claimsHeader(claims)
        if (value.length > maxClaimsHeader) throw new MonoripperError('INVALID_ARGUMENT', `services.fetch claims exceed ${maxClaimsHeader} bytes as ASCII JSON`)
        headers.set('x-monoripper-claims', value)
      }
      const late = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      if (request) {
        const parent = requestContext(request)
        const remaining = parent.deadline - Date.now()
        const expired = () => new DOMException('The operation timed out.', 'TimeoutError')
        headers.set('x-monoripper-trace-id', parent.traceId)
        // The gateway aborts a request without response headers at its deadline. One that is still open is streaming its
        // response, which the deadline does not cover; its calls get the gateway's own limit.
        if (remaining > 0) {
          headers.set('x-monoripper-deadline-ms', String(remaining))
          timer = setTimeout(() => late.abort(expired()), remaining)
        } else if (request.signal.aborted) throw expired()
      }
      const signal = rest.signal ? AbortSignal.any([rest.signal, late.signal]) : late.signal
      // The deadline covers response headers; the gateway bounds the body. `timeout: false` lifts Bun's own 300 s limit.
      try { return await fetch(target, { ...rest, headers, redirect: 'manual', proxy: '', signal, timeout: false, ...(reuseConnections ? {} : { keepalive: false }) } as BunFetchRequestInit) } finally { clearTimeout(timer) }
    },
}
