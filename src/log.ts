export type LogFormat = 'text' | 'json'
const maxLine = 16 * 1024
const maxPending = 8 * 1024 * 1024

const sinks = { stdout: { pending: 0, dropped: 0, guarded: false }, stderr: { pending: 0, dropped: 0, guarded: false } }
/**
 * Writes one line to this process's own output. A log consumer that stalls must not grow the gateway without bound, and one
 * that goes away (EPIPE) must not end it: lines beyond maxPending are dropped, and the count is logged when writing resumes.
 */
export function writeLine(name: 'stdout' | 'stderr', line: string): void {
  const sink = sinks[name], stream = process[name]
  if (!sink.guarded) { sink.guarded = true; stream.on('error', () => { /* the consumer is gone; there is nowhere to report it */ }) }
  if (sink.pending > maxPending) { sink.dropped++; return }
  if (sink.dropped) {
    const { dropped } = sink
    sink.dropped = 0
    writeLine(name, JSON.stringify({ time: new Date().toISOString(), level: 'error', component: 'monoripper', event: 'log_lines_dropped', dropped }))
  }
  const bytes = Buffer.from(line + '\n')
  sink.pending += bytes.length
  stream.write(bytes, () => { sink.pending -= bytes.length })
}

/**
 * Runtime events carry codes and identities, never request data. Only failed starts and operations add the error's message:
 * after startup nobody else would show why a context is down. The `text` format prints errors only.
 */
export function logEvent(format: LogFormat, level: 'info' | 'error', fields: Record<string, unknown>): void {
  if (format !== 'json') {
    if (level !== 'error') return
    const { event, ...rest } = fields
    const show = (value: unknown) => typeof value === 'string' && /^[^\s"=]+$/.test(value) ? value : JSON.stringify(value)
    writeLine('stderr', `[monoripper] ${[event, ...Object.entries(rest).map(([key, value]) => `${key}=${show(value)}`)].join(' ')}`)
    return
  }
  const line = JSON.stringify({ time: new Date().toISOString(), level, component: 'monoripper', ...fields })
  writeLine(level === 'error' ? 'stderr' : 'stdout', line)
}

export function workerLine(line: string, context: string, worker: number, stream: 'stdout' | 'stderr', truncated = false): string {
  let parsed: unknown
  if (!truncated && line.startsWith('{')) try { parsed = JSON.parse(line) } catch { /* plain text */ }
  const base = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed
    : { time: new Date().toISOString(), level: stream === 'stderr' ? 'error' : 'info', msg: line, ...(truncated ? { truncated: true } : {}) }
  return JSON.stringify({ ...base, context, worker })
}

/** Consumes the whole stream so a chatty worker can never block on a full pipe. */
export async function pipeLines(stream: ReadableStream<Uint8Array>, write: (line: string, truncated: boolean) => void): Promise<void> {
  const decoder = new TextDecoder()
  let buffer = ''
  let skipping = false
  try {
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true })
      let newline: number
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '')
        buffer = buffer.slice(newline + 1)
        if (skipping) skipping = false
        else if (line) write(line.slice(0, maxLine), line.length > maxLine)
      }
      if (buffer.length > maxLine) {
        if (!skipping) write(buffer.slice(0, maxLine), true)
        skipping = true
        buffer = ''
      }
    }
  } catch { /* the worker exited; remaining output is lost with it */ }
  buffer += decoder.decode()
  if (buffer && !skipping) write(buffer.slice(0, maxLine), buffer.length > maxLine)
}
