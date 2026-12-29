import { defineContext, services } from '../../../src/index'

const text = (value: string) => new TextEncoder().encode(value)
/** Two bytes now, then `next` decides. `cancelled` counts streams the runtime ended. */
let cancelled = 0
const body = (next: (controller: ReadableStreamDefaultController<Uint8Array>) => unknown) => new ReadableStream<Uint8Array>({
  async start(controller) { controller.enqueue(text('a\n')); await next(controller) },
  cancel() { cancelled++ },
})
const ticks = (count: number, everyMs: number) => body(async controller => {
  for (let index = 0; index < count; index++) { await Bun.sleep(everyMs); try { controller.enqueue(text(`${index}\n`)) } catch { return } }
  controller.close()
})
export default defineContext({
  create: ({ serve }) => serve({
    async fetch(request) {
      const url = new URL(request.url)
      const ms = Number(url.searchParams.get('ms') ?? 0)
      switch (url.pathname.replace('/s/', '')) {
        case 'pid': return Response.json({ pid: process.pid, cancelled })
        case 'sleep': await Bun.sleep(ms); return new Response('awake')
        case 'block': Bun.sleepSync(ms); return new Response(String(process.pid))
        case 'fails-on': if (Number(url.searchParams.get('pid')) === process.pid) return new Response('broken', { status: 500 }); await Bun.sleep(ms); return new Response('ok')
        case 'never': return new Promise<Response>(() => {})
        case 'ticks': return new Response(ticks(Number(url.searchParams.get('count') ?? 5), ms), { headers: { 'content-type': 'text/event-stream' } })
        case 'silent': return new Response(body(() => {}))
        case 'sized': return new Response(body(() => {}), { headers: { 'content-length': '1000' } })
        case 'big': { let left = 256; return new Response(new ReadableStream({ async pull(controller) { await Bun.sleep(0); if (left--) controller.enqueue(new Uint8Array(65536)); else controller.close() } })) }
        case 'upload': return new Response(String((await request.arrayBuffer()).byteLength))
        case 'throw': throw new Error('thrown')
        case 'early': return new Response('no', { status: 401 })
        case 'range': return new Response('ab', { status: 206, headers: { 'content-range': 'bytes 0-1/10', 'content-type': 'text/plain' } })
        case 'empty': return new Response(null, { status: 204 })
        case 'unchanged': return new Response(null, { status: 304, headers: { etag: '"x"' } })
        case 'headers': return new Response('x', { headers: { 'content-type': 'text/plain', 'x-utf8': request.headers.get('x-utf8') ?? '', 'x-large': 'y'.repeat(ms) } })
        case 'call': { const response = await services.fetch('/s/ticks?count=4&ms=150', { request }); return new Response(await response.text()) }
        default: return new Response(`${request.method} ${url.pathname}`, { headers: { 'content-type': 'text/plain' } })
      }
    },
  }),
})
