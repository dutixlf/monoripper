# SDK

Everything here is exported from `monoripper`. The type declarations work with `moduleResolution` `Bundler` and `NodeNext`.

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
| `requestClientAddress(request)` | The client's IP address or `undefined`, see [client addresses](operations.md#client-addresses-behind-a-proxy) |

`services.fetch` takes the usual `fetch` options plus `request` and `claims`. It does not follow redirects and never repeats a call. See [calls between contexts](contexts.md#calls-between-contexts).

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
| `onDiagnostic` | Receives errors from contexts, and failed recoveries and operations. Messages may contain user data |

It does not run the [import check](contexts.md#the-import-check). `monoripper.serve` is the same function.

The runtime has `url`, `controlAddress`, `adminUrl`, `clusterUrl`, `status()`, `getStatus()`, `setContext()`, `setAutoscale()`, `getOperation()`, `waitOperation()` and `stop()`. `status()` lists replicas; `getStatus()` returns the full [status](control.md#status). `waitOperation()` waits 30 seconds unless you pass another limit. `setContext()` and `setAutoscale()` also need `project` and `environment` here.

## connectControl

A client for a running controller. There is an example in [control](control.md#use-it-from-code).

| Option | Default |
| --- | --- |
| `address`, `token`, `project` | required |
| `environment` | `development` |
| `timeoutMs` | `5000` per call, retries included |
| `tls` | none; `{ ca?, serverName? }` for a remote controller |

| Method | Does |
| --- | --- |
| `getStatus()` | Reads the status |
| `setContext({ context, replicas?, release?, restart?, requestId, expectedRevision })` | Scales, deploys or [restarts](control.md#restart-a-context). Give `replicas`, `release` or both, or only `restart: true` |
| `setAutoscale(context, policy?)` | Sets `{ min, max, targetInFlight }`, or removes the policy without one |
| `getOperation(id)` | Reads an operation |
| `waitOperation(id, timeoutMs?)` | Polls until it ends, 30 seconds by default. A failed operation is returned, not thrown |
| `close()` | Lets calls in progress finish, then closes the connection. Always call it |

A call that gets no answer in time makes the next one use a new connection. The client repeats a call, once, only if the server refused it without processing it.

Failed calls throw an error whose `code` is the numeric [gRPC status](errors.md#from-the-control-api), for example `10` for `ABORTED`. A wait that ran out throws a `MonoripperError` with the code `DEADLINE_EXCEEDED`.

## Tools

| Function | CLI equivalent |
| --- | --- |
| `checkApp(app, { root })` | [`check`](cli.md#check). Returns a list of problems |
| `pack({ app, out, label?, signal? })` | [`pack`](cli.md#pack). `signal` stops it and removes temporary files |
| `publishRelease({ url, token, ca? }, bytes)` | [`publish`](cli.md#publish). `ca` is the PEM text, not a path |
| `listReleases({ url, token, ca? }, project)` | [`releases`](cli.md#releases) |
| `deleteRelease({ url, token, ca? }, project, digest)` | [`unpublish`](cli.md#unpublish) |
| `startRegistry(config)` | [`registry`](cli.md#registry) |
| `startNode(config)` | [`node`](cli.md#node) |
| `loadConfig(file)` | Loads a source-mode config for `serve` |
| `loadRuntimeConfig(file)` | Loads either kind |

Errors are `MonoripperError` with a `code`, except for [calls of a control client](#connectcontrol). See [error codes](errors.md).

## Types

| For | Types |
| --- | --- |
| App and contexts | `AppDefinition`, `ContextSpec`, `ContextDefinition`, `ContextInput`, `ResourceDefinition`, `ResourceAccess`, `Ownership`, `BunServeHandlers`, `BunServed` |
| Calls between contexts | `RequestContext`, `Services`, `ServiceFetchInit` |
| Configs | `RuntimeConfig`, `ReleaseRuntimeConfig`, `RuntimeSettings`, `RegistryConfig`, `NodeConfig` |
| `serve` | `ServeOptions`, `ReleaseServeOptions`, `Runtime` |
| Control | `ControlClient`, `ControlClientOptions`, `ControlStatus`, `WorkerStatus`, `NodeStatus`, `Operation`, `OperationStep`, `SetContextRequest`, `AutoscalePolicy` |
| Tools | `ImportDiagnostic`, `PackResult`, `ReleaseManifest`, `RegistryEndpoint`, `PublishedRelease`, `Registry`, `NodeAgent` |

---

← [CLI](cli.md) · [All documentation](README.md) · [Error codes](errors.md) →
