/**
 * Bun sends every fetch, loopback included, to HTTP_PROXY, and an empty `proxy` option does not turn that off (Bun 1.3.13).
 * Loopback requests carry internal credentials and a proxy cannot reach them, so exclude loopback for this process and its workers.
 */
export function bypassProxyForLoopback(env: Record<string, string | undefined> = process.env): void {
  const names = ['NO_PROXY', 'no_proxy'].filter(name => env[name])
  for (const name of names.length ? names : ['NO_PROXY']) {
    const entries = (env[name] ?? '').split(',').map(entry => entry.trim()).filter(Boolean)
    env[name] = [...entries, ...['127.0.0.1', 'localhost', '::1'].filter(host => !entries.includes(host))].join(',')
  }
}
