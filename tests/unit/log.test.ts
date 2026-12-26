import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { pipeLines } from '../../src/log'

test('a line above the limit is truncated even when its newline came in the same chunk', async () => {
  const lines: [number, boolean][] = []
  const source = new Response('x'.repeat(40_000) + '\nshort\n').body!
  await pipeLines(source, (line, truncated) => lines.push([line.length, truncated]))
  expect(lines).toEqual([[16 * 1024, true], [5, false]])
})

const script = (code: string) => Bun.spawn([process.execPath, '-e', `import { writeLine } from ${JSON.stringify(join(import.meta.dir, '../../src/log.ts'))}\n${code}`],
  { stdout: 'pipe', stderr: 'pipe' })

test('a log consumer that goes away does not end the process', async () => {
  const child = script(`for (let i = 0; i < 50; i++) { writeLine('stdout', 'x'.repeat(1000)); await Bun.sleep(5) } console.error('survived')`)
  const reader = child.stdout.getReader()
  await reader.read()
  await reader.cancel()
  expect(await new Response(child.stderr).text()).toBe('survived\n')
  expect(await child.exited).toBe(0)
})

test('a stalled log consumer costs bounded memory and the dropped lines are counted', async () => {
  // 20 MB while nobody reads, then one line after the consumer caught up. A shell pipe, because Bun.spawn reads ahead.
  const code = `import { writeLine } from ${JSON.stringify(join(import.meta.dir, '../../src/log.ts'))}
for (let i = 0; i < 20_000; i++) writeLine('stdout', 'x'.repeat(999)); await Bun.sleep(2500); writeLine('stdout', 'last')`
  const child = Bun.spawn(['sh', '-c', '"$0" -e "$1" | (sleep 1; cat)', process.execPath, code], { stdout: 'pipe', stderr: 'inherit' })
  const lines = (await new Response(child.stdout).text()).trimEnd().split('\n')
  expect(lines.at(-1)).toBe('last')
  const { event, dropped } = JSON.parse(lines.at(-2)!)
  expect(event).toBe('log_lines_dropped')
  expect(dropped + lines.length - 2).toBe(20_000)
  expect(lines.length).toBeLessThan(10_000)
}, 10_000)
