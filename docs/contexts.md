# Contexts

A context is declared in the app manifest and implemented in its own file with a default export.

- [Route ownership](#route-ownership)
- [Bun.serve](#bunserve)
- [Elysia](#elysia)
- [Resources](#resources)
- [Background contexts](#background-contexts)
- [Calls between contexts](#calls-between-contexts)
- [Startup, shutdown and errors](#startup-shutdown-and-errors)
- [The import check](#the-import-check)

## Route ownership

```ts
// monoripper.app.ts
import { defineApp } from 'monoripper'

export default defineApp({
  project: 'shop',
  contexts: {
    user: { entry: './contexts/user.ts', owns: [{ method: '*', path: '/api/user/*' }] },
    login: { entry: './contexts/login.ts', owns: [{ method: 'POST', path: '/api/login' }] },
  },
})
```

Every method and path has at most one owner. A rule is an exact path or a prefix ending in `/*`. `/api/user/*` covers `/api/user` and everything below it, but not `/api/user-old`. Overlapping rules fail with `OWNERSHIP_CONFLICT`.

A rule can have its own limit for the time until the response headers, in place of [`lifecycle.requestTimeoutMs`](configuration.md#lifecycle-and-recovery):

```ts
    report: {
      entry: './contexts/report.ts',
      owns: [
        { method: '*', path: '/api/report/*' },
        { method: 'POST', path: '/api/report/upload', requestTimeoutMs: 300_000 },
      ],
    },
```

If several rules of a context match a request, the closest one decides: an exact path before the longest prefix, then a named method before `*`. The limit belongs to the manifest, so a release carries it. Runtimes before 1.1 ignore it.

HEAD and OPTIONS are not implied by GET. List them or use `*`. A WebSocket upgrade counts as `GET`.

## Bun.serve

```ts
import { defineContext } from 'monoripper'

export default defineContext({
  create: ({ serve }) => serve({
    routes: {
      '/api/user/:id': { GET: request => Response.json({ id: request.params.id }) },
    },
    fetch: () => new Response('Not here', { status: 404 }),
    error: () => Response.json({ error: 'oops' }, { status: 500 }),
  }),
})
```

`serve()` accepts `routes`, `fetch`, `websocket` and `error` with Bun's own types, so `request.params` and `ws.data` are inferred. It needs at least `routes` or `fetch`, and can be called once.

Monoripper owns the listener. Setting the host, port, TLS or `development` is an error, and body and WebSocket limits come from the [configuration](configuration.md#http).

Each route must fit `owns`, method included. A bare handler or a static `Response` serves every method, so it needs a `*` rule. HTML imports are not supported.

`fetch` gets the requests no route matched. The gateway only sends owned paths, but `fetch` itself is not checked against `owns`. Without it, unmatched requests get 404.

## Elysia

```ts
import { defineContext } from 'monoripper'
import { userRoutes } from '../routes/user'

export default defineContext({
  create: ({ app }) => app.use(userRoutes),
})
```

Install `elysia@1.4.30`; it is an exact peer dependency, so your app and the runtime share one copy. Return the `app` you were given and mount existing routers with `app.use()`. Do not call `.listen()`.

Middleware, validation, `status`, cookies, redirects and compressed responses work as usual. Async `onStart` and `onStop` hooks are awaited.

## Resources

A resource is something with a lifetime, such as a connection pool. Declare it and say who may use it:

```ts
// monoripper.app.ts
import { defineApp } from 'monoripper'

export default defineApp({
  project: 'shop',
  resources: {
    db: { entry: './resources/db.ts', contexts: ['user'] },
  },
  contexts: {
    user: { entry: './contexts/user.ts', owns: [{ method: '*', path: '/api/user/*' }], resources: ['db'] },
  },
})
```

```ts
// resources/db.ts
import { SQL } from 'bun'
import { defineResource } from 'monoripper'

export default defineResource({
  start: ({ env }) => new SQL(env.DATABASE_URL!),
  stop: sql => sql.close(),
})
```

```ts
// contexts/user.ts
import type { SQL } from 'bun'
import { defineContext } from 'monoripper'

export default defineContext({
  create: ({ serve, resources }) => {
    const sql = resources.get<SQL>('db')
    return serve({
      routes: { '/api/user/count': { GET: async () => Response.json(await sql`select count(*) from users`) } },
    })
  },
})
```

Every replica starts its own instance. Four replicas with a pool of ten mean up to forty connections. Resources stop in reverse order after the server has stopped.

## Background contexts

Use `owns: []` for work without HTTP, such as pollers and scheduled jobs:

```ts
// contexts/jobs.ts
import { setTimeout as sleep } from 'node:timers/promises'
import { defineContext } from 'monoripper'

let loop: Promise<void> | undefined

async function run(signal: AbortSignal) {
  while (!signal.aborted) {
    console.log('tick')
    await sleep(60_000, undefined, { signal }).catch(() => {})
  }
}

export default defineContext({
  create: ({ serve, signal }) => {
    loop = run(signal) // not awaited, or the replica would never become ready
    return serve({ fetch: () => new Response(null, { status: 404 }) })
  },
  stop: () => loop,
})
```

`signal` aborts when the replica starts stopping. `serve()` still needs a handler, though nothing reaches it from outside. With Elysia, start the loop in `onStart`, wait for it in `onStop` and return `app`. Registering a route in a context with `owns: []` fails startup.

For a job that must run once, set `replicas: 1`. That is not a hard guarantee: during a [network partition](cluster.md#partitions) two copies can overlap. If that would hurt, take a lock in your database.

## Calls between contexts

Contexts cannot import each other. They call through the gateway:

```ts
import { defineContext, requestContext, services } from 'monoripper'

export default defineContext({
  create: ({ serve }) => serve({
    routes: {
      '/api/orders/:id': {
        GET: async request => {
          const { traceId } = requestContext(request)
          const invoice = await services.fetch(`/api/billing/invoices/${request.params.id}`, {
            request,
            claims: { sub: 'user-42' }, // take this from your own authentication
          })
          return Response.json({ traceId, invoice: await invoice.json() })
        },
      },
    },
  }),
})
```

Pass `request` and the call inherits its trace id and the time it has left. The time spent in your handler counts, and the limit covers the response headers of the call; its body may take longer. Calls from a response stream that is still open after the deadline, and from WebSocket handlers, get the full limit of the called route. The path is routed by ownership like a public request, so an unknown path is 404 and a stopped context is 503. It works across machines.

A call is sent once. If it fails, nothing repeats it, so decide yourself whether a retry is safe. Outside a running context `services.fetch` throws `SERVICES_UNAVAILABLE`.

`requestContext(request)` returns:

| Field | Meaning |
| --- | --- |
| `traceId` | From a valid W3C `traceparent` header, otherwise new |
| `requestId` | New for every hop |
| `deadline` | Epoch milliseconds by which the gateway expects the response headers. The same value on every read, except in WebSocket handlers, where each read starts a new limit |
| `caller` | The calling context. Absent for public requests |
| `claims` | What the caller passed, limited to the names in [`services.claims`](configuration.md#other-options) |

No claims are allowed by default. List them in the config: `services: { claims: ['sub', 'tenant'] }`. All claims of a call together may take 4096 bytes as JSON, where a non-ASCII character counts as 6 bytes, or 12 outside the basic plane. More than that throws `INVALID_ARGUMENT`. A single value over 256 characters is dropped. The receiver knows which context sent a claim, not whether it is true, so claims are as good as the caller's authentication. Outside clients cannot send any `x-monoripper-*` header.

## Startup, shutdown and errors

A replica starts its resources, imports the context, calls `create` and then reports ready. If anything throws, it cleans up and the start fails with `CONTEXT_START_FAILED`. The limit is `lifecycle.startupTimeoutMs`. When the whole runtime starts, `serve` prints the message of the error. When a restart, scale or deploy fails later, `status` shows only the code and the [log](operations.md#logs) has the message.

Replicas start one after another, also those of different contexts when the runtime starts. With many replicas or slow starts, let several start at once:

```ts
  lifecycle: { startConcurrency: 4 },
```

When the runtime starts, all contexts share this number. Later, each scale, deploy, restart or recovery of a context has it for itself. Before you raise it, make sure that your start code can run in parallel with itself and with other contexts. Database migrations in `create`, for example, need a lock. Every starting process also takes a CPU core for a moment.

On shutdown a replica leaves routing, finishes requests and responses, stops the server, runs `stop()` and releases resources. All of it has to fit into `lifecycle.shutdownTimeoutMs`. Shortly before that, 2 seconds or half of the limit if that is less, the gateway ends bodies that are still open, so an endless stream does not cost the replica its cleanup. A request without response headers at the limit gets the process killed, and the operation reports `SHUTDOWN_TIMEOUT`. If the controller disappears, replicas on its machine shut themselves down within the same limit.

An unhandled exception gives the client `500 {"error":"INTERNAL_ERROR"}` without details. Your own error handlers run first. To see the message, pass [`onDiagnostic`](sdk.md#serve) to programmatic `serve`. Messages can contain user data, so filter them before you store them.

A context may also export `metrics()`; see [application metrics](operations.md#application-metrics).

## The import check

```sh
bunx monoripper check --app monoripper.app.ts
```

It reads imports, re-exports, `require`, `module.require` and `import.meta.require` calls, tsconfig aliases and dynamic imports with a literal path. The manifest is loaded, your contexts are not executed. The rules:

- a context may not import another context
- a shared module may not import a context
- dynamic imports with a computed path are rejected

A context's territory is the directory of its entry file. If several entries share a directory, it is only the entry file itself. To set it by hand, give the context a `root` and keep each implementation in its own directory.

Every module resolves with the nearest `tsconfig.json` above it, as in Bun. Set `tsconfig` in the app manifest to use one file for all.

npm packages are not analyzed. The check is not a sandbox and does not replace the type checker. `serve` does not run it, `pack` does.

---

← [Concepts](concepts.md) · [All documentation](README.md) · [WebSockets](websocket.md) →
