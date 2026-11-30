import { defineContext, type BunServeHandlers } from '../../../src/index'

const variants: Record<string, unknown> = {
  outside: { routes: { '/elsewhere': { GET: () => new Response('no') } } },
  method: { routes: { '/served/any': () => new Response('all methods') } },
  listener: { port: 3000, fetch: () => new Response('no') },
  empty: {},
  html: { routes: { '/served/page': { index: '/page.html' } } },
}

export default defineContext({
  create({ serve, app }) {
    if (process.env.SERVED_MODE === 'both') { serve({ fetch: () => new Response('no') }); return app }
    return serve(variants[process.env.SERVED_MODE!] as BunServeHandlers)
  },
})
