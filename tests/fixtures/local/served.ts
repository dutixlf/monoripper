import { appendFile } from 'node:fs/promises'
import { defineContext, requestContext } from '../../../src/index'

export default defineContext({
  create({ serve, resources }) {
    const db = resources.get<{ value: string }>('db')
    return serve({
      routes: {
        '/served/users/:id': { GET: request => Response.json({ id: request.params.id, pid: process.pid, value: db.value }) },
        '/served/static': new Response('static'),
        '/served/trace': { GET: request => Response.json({ traceId: requestContext(request).traceId }) },
        '/served/boom': { GET: () => { throw new Error('served boom') } },
        '/served/handled': { POST: () => { throw new Error('handled') } },
      },
      fetch(request, server) {
        const url = new URL(request.url)
        if (url.pathname === '/served/socket') return server.upgrade(request, { data: { path: url.pathname } }) ? undefined : new Response('Upgrade failed', { status: 400 })
        return new Response(`fallback ${request.method} ${url.pathname}`)
      },
      websocket: {
        data: {} as { path: string },
        open(ws) { ws.send(`ready ${ws.data.path}`) },
        message(ws, message) { ws.send(message) },
      },
      error(error) { if (error.message === 'handled') return new Response('handled', { status: 418 }) },
    })
  },
  async stop() { await appendFile(process.env.LIFECYCLE_FILE!, 'context:stop\n') },
  metrics: () => 'served_requests_total 7\n',
})
