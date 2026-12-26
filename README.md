![Monoripper](assets/banner.svg)

Monoripper runs the parts of one Bun app as separate processes behind one port. The code stays in one repository and one package. Each part has its own replica count, restarts on its own and can be updated on its own. Parts are ordinary `Bun.serve()` handlers or Elysia apps.

> **Prototype, `0.2.0-prototype`.** The APIs will change and it is not ready for production. It runs on Linux with Bun 1.3.13. See [limitations](docs/limitations.md).

[Get started](docs/getting-started.md) · [Documentation](docs/README.md) · [Examples](#examples) · [Changelog](CHANGELOG.md)

## Quick start

```sh
bun add monoripper@prototype
```

```ts
// monoripper.app.ts
import { defineApp } from 'monoripper'

export default defineApp({
  project: 'shop',
  contexts: {
    user: { entry: './contexts/user.ts', owns: [{ method: '*', path: '/api/user/*' }] },
  },
})
```

```ts
// contexts/user.ts
import { defineContext } from 'monoripper'

export default defineContext({
  create: ({ serve }) => serve({
    routes: { '/api/user/status': { GET: () => Response.json({ context: 'user', pid: process.pid }) } },
  }),
})
```

```ts
// monoripper.config.ts
import { defineConfig } from 'monoripper'

export default defineConfig({
  app: './monoripper.app.ts',
  initial: { user: { replicas: 2 } },
  http: { host: '127.0.0.1', port: 3000 },
})
```

```sh
bunx monoripper serve --config monoripper.config.ts
curl http://127.0.0.1:3000/api/user/status
```

With Elysia, return the app you are given: `create: ({ app }) => app.get('/api/user/status', () => ({ pid: process.pid }))`.

[Getting started](docs/getting-started.md) continues from here: a second context, scaling, recovery and the import check.

## Why

Your backend is one Bun process. A slow report blocks the event loop and logins get slow with it. A crash in one corner takes everything down. You need four copies of one endpoint and get four copies of the whole app, cron jobs included.

Split into contexts, the report blocks only its own process, a crash stays where it happened, and you scale the one endpoint that needs it.

## A session

The app has two contexts, `user` and `billing`. The output below is real; ports are changed and long lines are cut.

Start two replicas of `user` and leave `billing` off:

```console
$ bunx monoripper serve --config monoripper.config.ts
{"event":"listening","url":"http://127.0.0.1:3000/","workers":[{"context":"user","pid":2079668,...},{"context":"user","pid":2079694,...}]}
```

Requests alternate between the two processes. `billing` is known but not running, so it answers 503:

```console
$ curl http://127.0.0.1:3000/api/user/status
{"context":"user","pid":2079668}
$ curl http://127.0.0.1:3000/api/user/status
{"context":"user","pid":2079694}
$ curl http://127.0.0.1:3000/api/billing/status
{"error":"CONTEXT_UNAVAILABLE"}
```

Turn it on without restarting anything:

```console
$ bunx monoripper scale --controller 127.0.0.1:50051 --project shop --context billing --replicas 1 --wait
{"context":"billing","replicas":1,"revision":1,"phase":"succeeded",...}
$ curl http://127.0.0.1:3000/api/billing/status
{"context":"billing","pid":2079865}
```

Kill it, wait a second, and a new process has taken over:

```console
$ kill -9 2079865
$ curl http://127.0.0.1:3000/api/billing/status
{"context":"billing","pid":2079881}
```

Import one context from another and `check` refuses:

```console
$ bunx monoripper check --app monoripper.app.ts
contexts/billing.ts:1:1 IMPORT_BOUNDARY_VIOLATION: billing cannot import user: ./user; move shared logic into a shared module
```

## What it does

| | |
| --- | --- |
| [Contexts](docs/contexts.md) | Route ownership, shared resources, background jobs, calls between contexts, the import check |
| [WebSockets](docs/websocket.md) | Relayed through the gateway with bounded buffers |
| [Control](docs/control.md) | Status and scaling over gRPC, desired state kept on disk, crash recovery |
| [Releases](docs/releases.md) | Pack the app once, deploy it to chosen contexts, roll back by digest |
| [Cluster](docs/cluster.md) | Replicas on other machines, autoscaling on requests in flight |
| [Operations](docs/operations.md) | Health, readiness, Prometheus metrics, JSON logs, containers |

The published package has no runtime dependencies. `elysia` and `typescript` are optional peers.

## When to use something else

- You need production stability now, or a gateway that survives the loss of its machine. There is one controller and it has no failover.
- You run code you do not trust. Contexts are processes, not sandboxes.
- Parts of the system are not written for Bun.

[Concepts](docs/concepts.md) explains how the pieces fit and what happens when each one fails.

## Documentation

| Learn | Look up | Contribute |
| --- | --- | --- |
| [Getting started](docs/getting-started.md) | [Configuration](docs/configuration.md) | [Development](docs/development.md) |
| [Concepts](docs/concepts.md) | [CLI](docs/cli.md) | [Design and decisions](specs/README.md) |
| [Contexts](docs/contexts.md) | [SDK](docs/sdk.md) | [Roadmap](specs/ROADMAP.md) |
| [Releases](docs/releases.md) | [Error codes](docs/errors.md) | [Security review](specs/security/REVIEW.md) |
| [Cluster](docs/cluster.md) | [Limitations](docs/limitations.md) | [Issues](https://github.com/dutixlf/monoripper/issues) |

## Examples

- [Local app with two contexts](examples/local/app.ts)
- [WebSockets](examples/websocket/README.md)
- [Pack, publish, deploy, roll back](examples/releases/README.md), with a [GitHub Actions pipeline](examples/releases/ci.yml)
- [A second machine and autoscaling](examples/cluster/README.md)
- [Non-root container](examples/container/README.md)
- [Elysia CRUD with PostgreSQL](examples/elysia/README.md)

## License

[MIT](LICENSE)
