import { expect, test } from 'bun:test'
import { clientAddress, stripForwarding } from '../../src/client-ip'
import { trustedProxyList } from '../../src/config'

const trusted = trustedProxyList(['10.0.0.0/8', 'fd00::/8'])
const resolve = (forwarded: string, peer = '10.0.0.1', name = 'x-forwarded-for') => clientAddress(trusted, peer, new Headers({ [name]: forwarded }))

test('untrusted peers lose all X-Forwarded-* headers, not only the common names', () => {
  const headers = new Headers({ 'X-Forwarded-Server': 'proxy', 'x-forwarded-ssl': 'on', 'x-forwarded': 'keep', forwarded: 'for=test', 'x-real-ip': 'test' })
  stripForwarding(headers)
  expect([...headers]).toEqual([['x-forwarded', 'keep']])
})

test('the first untrusted hop from the right is the client, whatever it claims further left', () => {
  expect(resolve('1.1.1.1, 203.0.113.9, 10.0.0.2')).toBe('203.0.113.9')
  expect(resolve('1.1.1.1', '203.0.113.7')).toBe('203.0.113.7')
  expect(resolve('203.0.113.9, garbage, 10.0.0.2')).toBe('10.0.0.2')
  expect(resolve('::ffff:203.0.113.9', '::ffff:10.0.0.1')).toBe('203.0.113.9')
})
test('hops with a port, as some proxies write them, resolve to the address', () => {
  expect(resolve('203.0.113.9:51234')).toBe('203.0.113.9')
  expect(resolve('[2001:db8::1]:443, 10.0.0.2:80')).toBe('2001:db8::1')
  expect(resolve('2001:db8::1')).toBe('2001:db8::1')
  expect(resolve('203.0.113.9:51234', '10.0.0.1', 'x-real-ip')).toBe('203.0.113.9')
})
