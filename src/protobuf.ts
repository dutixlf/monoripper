/** Minimal proto3 codec for the control schema. Decoding matches @grpc/proto-loader with { defaults: true, longs: Number }. */
export type Scalar = 'string' | 'bool' | 'uint32' | 'uint64'
export interface Field { name: string; type: Scalar | MessageType; optional?: boolean; repeated?: boolean }
export interface MessageType { fields: Record<number, Field> }
type Value = Record<string, unknown>

export const message = (fields: Record<number, Field>): MessageType => ({ fields })
export class ProtobufError extends Error {}

const utf8 = new TextEncoder()
// proto3 strings are valid UTF-8; a BOM is part of the value.
const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

class Writer {
  private parts: number[] = []
  varint(value: bigint) {
    while (value > 0x7fn) { this.parts.push(Number(value & 0x7fn) | 0x80); value >>= 7n }
    this.parts.push(Number(value))
  }
  bytes(value: Uint8Array) { this.varint(BigInt(value.length)); for (const byte of value) this.parts.push(byte) }
  finish() { return Uint8Array.from(this.parts) }
}

function writeField(writer: Writer, no: number, type: Field['type'], value: unknown) {
  if (typeof type === 'object') { writer.varint(BigInt(no << 3 | 2)); writer.bytes(encode(type, value as Value)); return }
  if (type === 'string') { writer.varint(BigInt(no << 3 | 2)); writer.bytes(utf8.encode(String(value))); return }
  writer.varint(BigInt(no << 3))
  if (type === 'bool') writer.varint(value ? 1n : 0n)
  else if (type === 'uint32') writer.varint(BigInt(Number(value) >>> 0))
  else { const number = Math.trunc(Number(value)); writer.varint(BigInt.asUintN(64, BigInt(Number.isFinite(number) ? number : 0))) }
}

export function encode(type: MessageType, value: Value): Uint8Array {
  const writer = new Writer()
  for (const [no, field] of Object.entries(type.fields)) {
    const item = value[field.name]
    if (item === undefined || item === null) continue
    if (field.repeated) { for (const entry of item as unknown[]) writeField(writer, Number(no), field.type, entry) }
    else writeField(writer, Number(no), field.type, item)
  }
  return writer.finish()
}

class Reader {
  offset = 0
  constructor(private readonly buffer: Uint8Array, private readonly end = buffer.length) {}
  get done() { return this.offset >= this.end }
  varint(): bigint {
    let result = 0n
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (this.offset >= this.end) throw new ProtobufError('Truncated varint')
      const byte = this.buffer[this.offset++]!
      result |= BigInt(byte & 0x7f) << shift
      if (byte < 0x80) return BigInt.asUintN(64, result)
    }
    throw new ProtobufError('Varint is too long')
  }
  take(length: number) {
    if (length > this.end - this.offset) throw new ProtobufError('Truncated field')
    const start = this.offset
    this.offset += length
    return this.buffer.subarray(start, this.offset)
  }
  skip(wire: number) {
    if (wire === 0) this.varint()
    else if (wire === 1) this.take(8)
    else if (wire === 2) this.take(Number(this.varint()))
    else if (wire === 5) this.take(4)
    else throw new ProtobufError(`Unsupported wire type ${wire}`)
  }
}

const defaultOf = (field: Field) => field.repeated ? [] : typeof field.type === 'object' ? null
  : field.type === 'string' ? '' : field.type === 'bool' ? false : 0

function read(reader: Reader, type: Field['type'], wire: number): unknown {
  if (typeof type === 'object') {
    if (wire !== 2) throw new ProtobufError('Invalid wire type for message')
    return decode(type, reader.take(Number(reader.varint())))
  }
  if (type === 'string') {
    if (wire !== 2) throw new ProtobufError('Invalid wire type for string')
    return text.decode(reader.take(Number(reader.varint())))
  }
  if (wire !== 0) throw new ProtobufError(`Invalid wire type for ${type}`)
  const value = reader.varint()
  return type === 'bool' ? value !== 0n : type === 'uint32' ? Number(value & 0xffffffffn) : Number(value)
}

export function decode(type: MessageType, buffer: Uint8Array): Value {
  const reader = new Reader(buffer)
  const out: Value = {}
  while (!reader.done) {
    const key = reader.varint()
    const no = Number(key >> 3n), wire = Number(key & 7n)
    if (no < 1 || no > 0x1fffffff) throw new ProtobufError('Invalid field number')
    const field = type.fields[no]
    if (!field) { reader.skip(wire); continue }
    const value = read(reader, field.type, wire)
    if (field.repeated) ((out[field.name] ??= []) as unknown[]).push(value)
    else out[field.name] = value
  }
  for (const field of Object.values(type.fields)) if (!(field.name in out) && !field.optional) out[field.name] = defaultOf(field)
  return out
}
