const hopByHop = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']

/** Removes hop-by-hop headers, including those a Connection header names. */
export function stripHopByHop(headers: Headers): Headers {
  const connection = headers.get('connection')
  if (connection) for (const token of connection.split(',')) {
    const name = token.trim()
    // Invalid Connection tokens cannot name a valid header and must not reach Headers.delete().
    if (/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) headers.delete(name)
  }
  for (const name of hopByHop) headers.delete(name)
  return headers
}

export function forwardingHeaders(source: Headers, request = false): Headers {
  const headers = stripHopByHop(new Headers(source))
  for (const name of [...headers.keys()]) if (name.startsWith('x-monoripper-')) headers.delete(name)
  if (request) headers.delete('host')
  return headers
}

/** Index of the blank line that ends an HTTP head, or -1. */
export function headEnd(bytes: Uint8Array, from = 0): number {
  for (let index = bytes.indexOf(13, from); index >= 0 && index + 3 < bytes.length; index = bytes.indexOf(13, index + 1)) {
    if (bytes[index + 1] === 10 && bytes[index + 2] === 13 && bytes[index + 3] === 10) return index
  }
  return -1
}

/** Parses an HTTP/1.1 response head without its final blank line. Throws on anything malformed. */
export function parseHead(bytes: Uint8Array): { status: number; statusText: string; headers: Headers } {
  // TextDecoder('latin1') maps bytes 0x80–0x9f through Windows-1252, which can produce invalid header values.
  const [statusLine, ...lines] = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1').split('\r\n')
  const match = /^HTTP\/1\.1 ([1-5]\d\d)(?: (.*))?$/.exec(statusLine!)
  if (!match) throw new Error('Malformed upstream status')
  const headers = new Headers()
  for (const line of lines) {
    const colon = line.indexOf(':')
    if (colon <= 0) throw new Error('Malformed upstream header')
    headers.append(line.slice(0, colon), line.slice(colon + 1))
  }
  return { status: Number(match[1]), statusText: match[2] ?? '', headers }
}

export function publicError(status: number, code: string): Response {
  return Response.json({ error: code }, { status })
}
