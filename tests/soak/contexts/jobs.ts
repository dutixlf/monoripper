import { defineContext } from '../../../src/index'

let loop: Promise<void> | undefined
export default defineContext({
  create: ({ serve, signal }) => {
    loop = (async () => { while (!signal.aborted) await Bun.sleep(50) })()
    return serve({ fetch: () => new Response(null, { status: 404 }) })
  },
  stop: () => loop,
})
