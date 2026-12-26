import { expect, test } from 'bun:test'
import { connect } from 'node:net'
import { processStart, sameProcessAlive, until } from '../helpers/control'
import { nodeCluster, ready, whoami } from '../helpers/nodes'

const { gateway, agent } = nodeCluster('cut-body')

/** Reads one response from the socket, so a cut body cannot be mistaken for a complete one by an HTTP client. */
function rawGet(url: URL, onBody: () => void, timeoutMs = 10_000): Promise<{ text: string; ended: 'complete' | 'cut' }> {
  return new Promise((resolve, reject) => {
    let text = ''
    const socket = connect(Number(url.port), url.hostname, () => socket.write(`GET ${url.pathname} HTTP/1.1\r\nHost: ${url.host}\r\n\r\n`))
    const timer = setTimeout(() => { socket.destroy(); reject(new Error(`The response neither ended nor failed: ${JSON.stringify(text.slice(-40))}`)) }, timeoutMs)
    const finish = (ended: 'complete' | 'cut') => { clearTimeout(timer); socket.destroy(); resolve({ text, ended }) }
    socket.on('data', data => {
      const before = text.includes('part;')
      text += data.toString('latin1')
      if (!before && text.includes('part;')) onBody()
      if (text.endsWith('\r\n0\r\n\r\n')) finish('complete')
    })
    socket.on('close', () => finish('cut'))
    socket.on('error', () => {})
  })
}

test('a remote worker killed in the middle of a body cuts the client connection instead of ending the body', async () => {
  const runtime = await gateway(1)
  await agent('cut', runtime)
  await until(() => ready(runtime).length === 1, 10_000)
  const { pid } = ready(runtime)[0]!
  const { text, ended } = await rawGet(new URL('/api/stream', runtime.url), () => process.kill(pid, 'SIGKILL'))
  expect(text).toStartWith('HTTP/1.1 200')
  expect(ended).toBe('cut')
}, 40_000)

test('a killed agent fails its running requests, leaves no worker processes, and its replicas move', async () => {
  const runtime = await gateway(2)
  const a = await agent('killed', runtime)
  await until(() => ready(runtime).length === 2, 10_000)
  const pids = ready(runtime).map(worker => [worker.pid, processStart(worker.pid)] as const)
  const b = await agent('survivor', runtime)
  await until(() => runtime.getStatus().nodes!.filter(node => node.healthy).length === 3)
  const started = performance.now()
  const waiting = fetch(new URL('/api/wait', runtime.url)).then(response => response.status, () => 0)
  const stream = rawGet(new URL('/api/stream', runtime.url), () => a.child.kill('SIGKILL'))
  expect((await stream).ended).toBe('cut')
  expect(await waiting).toBe(502)
  expect(performance.now() - started).toBeLessThan(8000)
  await until(() => pids.every(([pid, start]) => !sameProcessAlive(pid, start)), 10_000)
  await until(() => ready(runtime).length === 2 && ready(runtime).every(worker => worker.node === 'survivor'), 10_000)
  expect((await whoami(runtime)).ppid).toBe(b.child.pid)
}, 60_000)
