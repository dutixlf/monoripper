import { expect, test } from 'bun:test'
import { services } from '../../src/index'
import { failure } from '../helpers/failure'

/** Keeps connections open, but drops the one that carries the first POST in the middle of the response body. */
function droppingServer() {
  const seen = { posts: 0 }
  const listener = Bun.listen<{ input: string }>({ hostname: '127.0.0.1', port: 0, socket: {
    open(socket) { socket.data = { input: '' } },
    async data(socket, chunk) {
      socket.data.input += chunk.toString()
      if (!socket.data.input.includes('\r\n\r\n')) return
      const { input } = socket.data
      socket.data.input = ''
      if (input.startsWith('GET')) { socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'); return }
      seen.posts++
      socket.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\npart\r\n')
      await Bun.sleep(50)
      if (seen.posts === 1) socket.end(); else socket.write('0\r\n\r\n')
    },
  } })
  return { seen, url: `http://127.0.0.1:${listener.port}/`, stop: () => listener.stop(true) }
}

test('services.fetch does not repeat a POST whose connection dies, and the caller sees the error', async () => {
  const server = droppingServer()
  const previous = { url: process.env.MONORIPPER_SERVICES_URL, token: process.env.MONORIPPER_SERVICES_TOKEN }
  process.env.MONORIPPER_SERVICES_URL = server.url
  process.env.MONORIPPER_SERVICES_TOKEN = 'test-token'
  try {
    expect(await (await services.fetch('/warm')).text()).toBe('ok') // Leaves a connection that the next call could reuse.
    const outcome = await failure(services.fetch('/order', { method: 'POST' }).then(response => response.text()))
    expect(outcome).toMatchObject({ code: 'ECONNRESET' })
    expect(server.seen.posts).toBe(1)
  } finally {
    for (const [name, value] of [['MONORIPPER_SERVICES_URL', previous.url], ['MONORIPPER_SERVICES_TOKEN', previous.token]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value
    }
    server.stop()
  }
})
