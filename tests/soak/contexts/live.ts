import { defineContext } from '../../../src/index'

export default defineContext({
  create: ({ serve }) => serve({
    fetch: (request, server) => server.upgrade(request) ? undefined : new Response('Upgrade required', { status: 426 }),
    websocket: { message(ws, message) { ws.send(message) } },
  }),
})
