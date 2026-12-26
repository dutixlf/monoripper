import { createHash } from 'node:crypto'
import { defineContext } from '../../../src/index'

let served = 0
export default defineContext({
  create: ({ serve }) => serve({
    routes: {
      '/api/echo/:nonce': {
        GET: request => { served++; return Response.json({ nonce: request.params.nonce, pid: process.pid }) },
        // The digest proves that bodies are neither truncated nor mixed between requests.
        POST: async request => {
          served++
          const body = new Uint8Array(await request.arrayBuffer())
          return Response.json({ nonce: request.params.nonce, bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') })
        },
      },
      '/api/slow/:ms': { GET: async request => { served++; await Bun.sleep(Number(request.params.ms)); return new Response('slow') } },
      '/api/blob/:bytes': { GET: request => { served++; return new Response(new Uint8Array(Number(request.params.bytes)).fill(97)) } },
      '/api/stream/:chunks': { GET: request => {
        served++
        const chunks = Number(request.params.chunks)
        return new Response(async function* () { for (let index = 0; index < chunks; index++) { yield `${index}\n`; await Bun.sleep(20) } } as unknown as BodyInit)
      } },
      '/api/fail': { GET: () => { served++; throw new Error('expected soak failure') } },
    },
  }),
  metrics: () => `# TYPE soak_served_total counter\nsoak_served_total ${served}\n`,
})
