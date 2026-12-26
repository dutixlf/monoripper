import { defineContext, requestContext, services } from '../../../src/index'

let overrun = ''
export default defineContext({
  create: ({ app }) => app
    .get('/front/call', async ({ request }) => {
      const response = await services.fetch('/back/echo?from=front', { request, claims: { sub: 'user-1', role: 'admin', 'bad name': 'x' }, headers: { 'x-monoripper-caller': 'forged' } })
      return { front: requestContext(request), back: await response.json(), status: response.status }
    })
    .get('/front/budget', async ({ request }) => {
      const started = Date.now()
      while (Date.now() === started) await Bun.sleep(1)
      const first = requestContext(request).deadline
      const back = await services.fetch('/back/echo', { request })
      return { started, first, last: requestContext(request).deadline, budget: (await back.json()).budget }
    })
    .get('/front/unicode', async ({ request }) => (await services.fetch('/back/echo', { request, claims: { sub: 'café 雪 🌱' } })).json())
    .get('/front/stream', ({ request }) => new Response(new ReadableStream({ async start(controller) {
      controller.enqueue(new TextEncoder().encode('open '))
      while (Date.now() <= requestContext(request).deadline) await Bun.sleep(10)
      const outcome = await services.fetch('/back/echo', { request }).then(response => response.status, error => error.name)
      controller.enqueue(new TextEncoder().encode(String(outcome)))
      controller.close()
    } })))
    .get('/front/overrun', async ({ request }) => {
      while (Date.now() <= requestContext(request).deadline + 100) await Bun.sleep(10)
      overrun = await services.fetch('/back/echo', { request }).then(response => String(response.status), error => error.name)
    })
    .get('/front/overrun-result', () => overrun)
    .ws('/front/socket', { async message(ws: { data: object; send(text: string): unknown }) {
      ws.send(await services.fetch('/back/echo', { request: (ws.data as { request: Request }).request }).then(response => String(response.status), error => error.name))
    } })
    .get('/front/large-claims', ({ request }) => services.fetch('/back/echo', { request, claims: { sub: 'я'.repeat(256), a: 'я'.repeat(256), b: 'я'.repeat(256) } })
      .then(response => response.json(), error => ({ code: error.code })))
    .get('/front/missing', async () => (await services.fetch('/nobody/home')).status)
    .get('/front/forge', async () => (await fetch(new URL('/back/echo', process.env.MONORIPPER_SERVICES_URL), { headers: { 'x-monoripper-services-token': 'guess' } })).status),
})
