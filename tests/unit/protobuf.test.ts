import { expect, test } from 'bun:test'
import { controlService } from '../../src/control-protocol'
import { decode, encode, type MessageType } from '../../src/protobuf'

const Status = controlService.GetStatus.response
const Scope = controlService.GetStatus.request
const bytes = (...values: number[]) => Uint8Array.from(values)

test('strings must be valid UTF-8 and keep a byte order mark', () => {
  for (const invalid of [[0xff], [0xc3], [0xc0, 0x80], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80]]) {
    expect(() => decode(Scope, bytes(0x0a, invalid.length, ...invalid))).toThrow()
  }
  for (const project of ['\uFEFFmarked', 'ünï✓😀', '\0', '']) expect(decode(Scope, encode(Scope, { project })).project).toBe(project)
})

test('malformed tags, lengths and wire types are errors, never partial messages', () => {
  const varint = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]
  const cases: Record<string, number[]> = {
    'field number 0': [0x02, 0x00],
    'field number above 2^29-1': [0x82, 0x80, 0x80, 0x80, 0x10, 0x00],
    'length of 2^64-1': [0x0a, ...varint],
    'unknown field with a length of 2^64-1': [0x7a, ...varint],
    'length past the end': [0x0a, 0x7f, 0x61],
    'varint longer than 10 bytes': [0x18, ...Array(10).fill(0x80), 0x01],
    'truncated varint': [0x18, 0x80],
    'truncated fixed64': [0x79, 1, 2, 3],
    'truncated fixed32': [0x7d, 1, 2, 3],
    'group': [0x7b, 0x7c],
    'string as varint': [0x08, 0x01],
    'uint32 as bytes': [0x1a, 0x01, 0x00],
    'message as varint': [0x30, 0x01],
    'nested message overrunning its parent': [0x32, 0x02, 0x0a, 0x05, 0x61, 0x61, 0x61, 0x61, 0x61],
  }
  for (const [name, input] of Object.entries(cases)) expect(() => decode(Status, bytes(...input)), name).toThrow()
})

/** mulberry32: failures print the seed and reproduce. */
function random(seed: number) {
  return () => {
    seed = seed + 0x6d2b79f5 | 0
    let value = Math.imul(seed ^ seed >>> 15, 1 | seed)
    value = value + Math.imul(value ^ value >>> 7, 61 | value) ^ value
    return ((value ^ value >>> 14) >>> 0) / 4294967296
  }
}

test('seeded fuzz: valid messages round-trip; mutated and random input either decodes to the schema or throws, quickly', () => {
  const seed = Number(process.env.FUZZ_SEED ?? 20261226)
  const next = random(seed)
  const int = (max: number) => Math.floor(next() * max)
  const text = () => Array.from({ length: int(12) }, () => String.fromCodePoint([0x20 + int(95), 0xa0 + int(0x500), 0x4e00 + int(0x1000), 0x1f600 + int(60)][int(4)]!)).join('')
  const sample = (type: MessageType): Record<string, unknown> => Object.fromEntries(Object.values(type.fields).filter(() => next() < 0.8).map(field => {
    const one = () => typeof field.type === 'object' ? sample(field.type) : field.type === 'string' ? text() : field.type === 'bool' ? next() < 0.5
      : field.type === 'uint32' ? int(2 ** 32) : int(2 ** 53)
    return [field.name, field.repeated ? Array.from({ length: int(4) }, one) : one()]
  }))
  const conforms = (type: MessageType, value: Record<string, unknown>): boolean => Object.values(type.fields).every(field => {
    const item = value[field.name]
    const one = (entry: unknown) => typeof field.type === 'object' ? conforms(field.type, entry as Record<string, unknown>)
      : typeof entry === (field.type === 'string' ? 'string' : field.type === 'bool' ? 'boolean' : 'number')
    if (item === undefined) return field.optional === true
    if (field.repeated) return Array.isArray(item) && item.every(one)
    return item === null ? typeof field.type === 'object' : one(item)
  }) && Object.keys(value).length <= Object.keys(type.fields).length
  const types = Object.values(controlService).flatMap(method => [method.request, method.response])
  let rejected = 0, slowest = 0
  for (let round = 0; round < 20_000; round++) {
    const type = types[int(types.length)]!
    const value = sample(type)
    const valid = encode(type, value)
    if (!Bun.deepEquals(decode(type, valid), decode(type, encode(type, decode(type, valid))))) throw new Error(`Round trip changed the message: seed ${seed}, round ${round}`)
    let input = Uint8Array.from(valid)
    if (next() < 0.2 || !input.length) input = Uint8Array.from({ length: int(64) }, () => int(256))
    else for (let edits = 1 + int(4); edits > 0; edits--) {
      const at = int(input.length)
      const kind = int(4)
      if (kind === 0) input[at] = int(256)
      else if (kind === 1) input[at]! ^= 1 << int(8)
      else if (kind === 2) input = input.slice(0, Math.max(1, at))
      else input = Uint8Array.from([...input.slice(0, at), ...Array.from({ length: 1 + int(10) }, () => 0x80 | int(128)), ...input.slice(at)])
    }
    const started = performance.now()
    let decoded: Record<string, unknown> | undefined
    try { decoded = decode(type, input) } catch (error) { if (!(error instanceof Error)) throw error; rejected++ }
    slowest = Math.max(slowest, performance.now() - started)
    if (decoded && !conforms(type, decoded)) throw new Error(`Decoded value does not match the schema: seed ${seed}, round ${round}, input ${Buffer.from(input).toString('hex')}`)
  }
  expect(rejected).toBeGreaterThan(5000)
  expect(slowest).toBeLessThan(500)
})
