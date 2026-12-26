# SDK

Everything here is exported from `monoripper`. The APIs are provisional and can change between prototypes.

## Declarations

| Function | Used in | Described in |
| --- | --- | --- |
| `defineApp` | app manifest | [Contexts](contexts.md#route-ownership) |
| `defineContext` | context entry | [Contexts](contexts.md) |
| `defineResource` | resource entry | [Resources](contexts.md#resources) |
| `defineConfig` | runtime config | [Configuration](configuration.md#runtime) |
| `defineRegistry` | registry config | [Configuration](configuration.md#registry) |
| `defineNode` | node config | [Configuration](configuration.md#node-agent) |

They return their argument and exist for type checking.

### What `create` receives

| Field | Meaning |
| --- | --- |
| `serve(options)` | Takes `Bun.serve()` handlers. Return its result |
| `app` | The Elysia app. Reading it needs the `elysia` package. Return it |
| `resources.get<T>(name)` | A started resource |
| `signal` | Aborts when the replica starts stopping |

A context can also export `stop()` and `metrics()`.

## Inside a context

| Function | Returns |
| --- | --- |
| `requestContext(request)` | `{ traceId, requestId, deadline, caller?, claims }` |
| `services.fetch(path, init)` | `Promise<Response>` from the context that owns `path` |
| `requestClientAddress(request)` | The client's IP address, see [client addresses](operations.md#client-addresses-behind-a-proxy) |

`services.fetch` takes the usual `fetch` options plus `request` and `claims`. See [calls between contexts](contexts.md#calls-between-contexts).

## serve

Runs the gateway and controller in your own process. The CLI command does the same with a config file.

```ts
import { serve } from 'monoripper'
import app from './monoripper.app'

const runtime = await serve({
  app,
  root: import.meta.dir, // the directory of the manifest
  initial: { user: { replicas: 1 } },
  http: { port: 3000 },
  onDiagnostic: ({ context, code, message }) => console.error(context, code, message),
})

console.log(runtime.url.href)
await runtime.stop()
```

It takes the options of the [runtime config](configuration.md#runtime), with `app` as an object, and three more:

| Option | Meaning |
| --- | --- |
| `root` | Base for relative paths. Defaults to the working directory |
| `startupSignal` | Cancels startup. Once `serve` has resolved, use `stop()` |
| `onDiagnostic` | Receives errors from contexts. Messages may contain user data |

It does not run the [import check](contexts.md#the-import-check). `monoripper.serve` is the same function.

The runtime has `url`, `controlAddress`, `adminUrl`, `clusterUrl`, `status()`, `getStatus()`, `setContext()`, `setAutoscale()`, `getOperation()`, `waitOperation()` and `stop()`. `status()` lists replicas; `getStatus()` returns the full [status](control.md#status). `setContext()` and `setAutoscale()` also need `project` and `environment` here.

## connectControl

A client for a running controller. There is an example in [control](control.md#use-it-from-code).

| Option | Default |
| --- | --- |
| `address`, `token`, `project` | required |
| `environment` | `development` |
| `timeoutMs` | `5000` per call |
| `tls` | none; `{ ca?, serverName? }` for a remote controller |

| Method | Does |
| --- | --- |
| `getStatus()` | Reads the status |
| `setContext({ context, replicas?, release?, requestId, expectedRevision })` | Scales or deploys. Give `replicas`, `release` or both |
| `setAutoscale(context, policy?)` | Sets `{ min, max, targetInFlight }`, or removes the policy without one |
| `getOperation(id)` | Reads an operation |
| `waitOperation(id, timeoutMs?)` | Polls until it ends, 30 seconds by default. A failed operation is returned, not thrown |
| `close()` | Closes the connection. Always call it |

## Tools

| Function | CLI equivalent |
| --- | --- |
| `checkApp(app, { root })` | [`check`](cli.md#check). Returns a list of problems |
| `pack({ app, out, label? })` | [`pack`](cli.md#pack) |
| `publishRelease({ url, token, ca? }, bytes)` | [`publish`](cli.md#publish) |
| `startRegistry(config)` | [`registry`](cli.md#registry) |
| `startNode(config)` | [`node`](cli.md#node) |
| `loadConfig(file)` | Loads a source-mode config for `serve` |
| `loadRuntimeConfig(file)` | Loads either kind |

Errors are `MonoripperError` with a `code`. See [error codes](errors.md).

---

← [CLI](cli.md) · [All documentation](README.md) · [Error codes](errors.md) →
