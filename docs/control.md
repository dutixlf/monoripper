# Control and state

The control API changes a running system: replica counts, releases, autoscaling. The [CLI](cli.md#commands-that-talk-to-a-controller) uses it, and so can your own code.

## Turn it on

```ts
  control: { host: '127.0.0.1', port: 50051, tokenEnv: 'MONORIPPER_CONTROL_TOKEN' },
```

```sh
export MONORIPPER_CONTROL_TOKEN="$(bun -e 'console.log(crypto.randomUUID()+crypto.randomUUID())')"
```

The runtime and the client need the same value, 32 to 512 printable characters without spaces. Do not commit it. Whoever has it controls the whole project environment; there are no separate roles. It is not written to the state directory, and replicas get an empty variable instead of the secret.

Without TLS the API binds loopback only. To reach it from another machine, add a certificate:

```ts
  control: { host: '10.0.0.1', port: 50051, tokenEnv: 'MONORIPPER_CONTROL_TOKEN',
    tls: { certFile: './control.crt', keyFile: './control.key' } },
```

```sh
bunx monoripper status --controller 10.0.0.1:50051 --ca-file ca.pem --project shop
```

A complete config is in [examples/local](../examples/local/monoripper.control.config.ts).

## Scale a context

```sh
bunx monoripper scale --controller 127.0.0.1:50051 --project shop --context user --replicas 3 --wait
```

Growing starts new replicas first. If one does not start, the old ones stay and the desired count goes back.

Shrinking takes replicas out of routing, lets requests and responses finish and then stops them. Bodies that are still open shortly before `lifecycle.shutdownTimeoutMs` are [ended by the gateway](websocket.md#streaming-and-sse), so clients of endless streams must reconnect. A replica with an unanswered request at the limit is killed and the operation reports it. A context scaled to `0` answers 503. If its cleanup fails, it stays off.

While an [autoscaling policy](cluster.md#autoscaling) is active, `scale` is refused with `AUTOSCALE_ACTIVE`.

## Restart a context

```sh
bunx monoripper restart --controller 127.0.0.1:50051 --project shop --contexts user --wait
```

The runtime starts a full set of new replicas, switches routing to them in one step and drains the old ones, as a [deploy](releases.md#deploy) does. Requests in progress finish on the old replicas. If a new replica does not start, the old ones keep serving and the operation fails.

In [source mode](concepts.md#source-mode-and-release-mode) new replicas load the code that is on disk now, so this is how you update one context without stopping the others. The app manifest and the config are read only when the runtime starts: a new context, other `owns` rules or other settings need a restart of the runtime. In release mode the context stays on its release.

Replicas that crash also come back with the code on disk. So do not leave a half-finished checkout under a running runtime.

Old and new replicas run at the same time. If they do not fit into [`capacity.maxReplicas`](configuration.md#other-options), you get `CAPACITY_EXCEEDED`. A restart works while an [autoscaling policy](cluster.md#autoscaling) is active.

## Status

`status` prints one JSON object:

| Field | Meaning |
| --- | --- |
| `revision` | Goes up with every accepted change |
| `persistent` | Whether state is saved to disk |
| `healthy` | `false` while a context has fewer ready replicas than desired, while state cannot be written, and during shutdown |
| `error` | Only while state cannot be written: `STATE_WRITE_FAILED` |
| `contexts[]` | `desiredReplicas`, `readyReplicas`, `restarts`, `error`, `autoscale` if a policy is set, and in release mode `release`, `servingRelease`, `lastGoodRelease` |
| `workers[]` | `context`, `pid`, `ready`, `draining`, and `release` and `node` where they apply |
| `nodes[]` | Only with a [cluster](cluster.md) |

## Operations

Each change is an operation with an id. It goes from `accepted` to `applying` to `succeeded` or `failed`. `--wait` waits for the end. If the wait times out, the operation keeps running and you can come back to it:

```sh
bunx monoripper operation --controller 127.0.0.1:50051 --project shop --id <operationId> --wait
```

A context has one active operation at a time. A second one is refused with `BUSY`. Different contexts deploy, drain, scale and recover independently of each other.

An operation that a controller crash interrupted is applied again at the next start. If the controller stops during three such replays in a row, the next start fails the operation with `REPLAY_LIMIT` and rolls it back like any other failed operation. There is one exception: if a deploy had already switched and another context has since taken the routes of the previous release, the switched release stays, and the error message of the operation says so.

## Safe retries

If the connection drops after you sent a change, you do not know whether it was accepted. `scale`, `restart` and `deploy` print what you need to stderr before sending:

```text
Control requestId: cc50c862-60d9-4adf-b4f8-7e0979e41b19 expectedRevision: 0
```

Repeat `scale` with the same `--request-id` and `--expected-revision`. You get the original operation back, and nothing happens twice. The same id with a different change is refused with `ALREADY_EXISTS`. If someone else changed the state in between, a new request is refused with `ABORTED: State revision changed`; read the status and decide again.

For `deploy` and `restart`, a fixed `--request-id` is enough. In CI use the run number.

This works for the last 1000 finished operations, and separately for the last 100 of the autoscaler. After that an id counts as new. A late `scale` retry then fails because of its old revision, but a late `deploy` or `restart` retry reads the current revision and runs again. So do not retry those more than 1000 operations later.

## Saved state

State is saved when `control` or `dataDir` is set, and always in release mode. It holds desired counts, releases, policies and recent operations. PIDs and in-flight requests are not saved.

- After the first start, saved counts win over `initial`. Your config file is never rewritten.
- Before you upgrade Monoripper, stop the runtime and back up the directory. [Going back](upgrading.md#go-back-to-020) has a limit.
- The directory must be on a local disk, one per controller. Do not use NFS. A lock stops a second controller with `STATE_LOCKED` and is released when the process dies.
- It needs Linux with glibc.
- Snapshots are written with fsync and an atomic rename.
- Damaged state, or a source-mode manifest whose set of contexts changed, stops startup with `INVALID_STATE` and the reason. Nothing is reset silently.
- Active operations are never dropped. Of the finished ones the last 1000 are kept, plus the last 100 of the autoscaler. A longer history from an older version is trimmed when the file is opened.
- `revision` is a 32-bit number. At its limit changes are refused with `CAPACITY_EXCEEDED` and replicas keep running; continue with a new `dataDir`.

If a saved context cannot start when the runtime starts, the whole start fails and the control API is not up yet. Fix the cause first, then start again. In a [cluster](cluster.md) a missing node or missing capacity does not stop the start; those replicas are placed later.

### When the state disk fails

If a write fails, for example because the disk is full, that change is rejected and further ones are refused with `STATE_UNAVAILABLE`. Replicas keep serving, and crashed ones are still replaced. `status` shows `"healthy":false` with the error `STATE_WRITE_FAILED`, and [`/-/readyz`](operations.md#probes) returns 503.

The runtime tries the write again every 5 seconds. Once it succeeds, changes are accepted again and interrupted operations continue. A deploy that had already switched is only saved, not repeated. No restart is needed.

## Recovery

A replica that dies is replaced automatically. The count of attempts is kept per context. With the default settings:

1. The first attempt starts after 100 ms (`recovery.backoffMs`). Each further one doubles the pause, up to 30 seconds (`recovery.maxBackoffMs`). An attempt starts the missing replicas and keeps the ones that come up.
2. After 3 attempts (`recovery.maxRestarts`) the restart budget is exhausted. `status` shows `RESTART_BUDGET_EXHAUSTED`, and attempts go on every 30 seconds. So a context whose database was down comes back without you.
3. When all desired replicas have been ready for 60 seconds (`recovery.resetAfterMs`) without another exit, the count returns to 0.

The desired count never drops by itself. An operation from an operator, a newly connected node or a controller restart also resets the count, and the missing replicas are started at once.

`maxRestarts: 0` turns recovery off. Missing replicas then stay down, with `RESTART_BUDGET_EXHAUSTED` in `status`, until you change the context or restart the runtime.

### Hung replicas

A replica stuck in an endless loop does not exit, so by default nothing replaces it. New requests go to the other replicas while it leaves one unanswered, but it stays. Set a limit to have it replaced:

```ts
  recovery: { unresponsiveMs: 60_000 },
```

The runtime then pings the event loop of every replica and kills one that leaves a ping unanswered for that long. Its unanswered requests get 502, and recovery starts a new replica as after any crash. The log has a `worker_unresponsive` event.

Only a blocked event loop counts. A handler that waits for a database does not block it. Synchronous work does, so choose a limit well above your longest computation. In a cluster each node agent watches its own replicas, which needs agents of version 1.1 or newer.

### Reasons

`status` names only the [error code](errors.md#in-the-status). The reason, for example the message of the error your `create` threw, is in the [log](operations.md#logs) of the runtime as `recovery_failed` or `operation_failed`. For a replica on another machine it is in the log of that node agent, as `worker_start_failed`.

## Use it from code

```ts
import { connectControl } from 'monoripper'

const control = await connectControl({
  address: '127.0.0.1:50051',
  token: process.env.MONORIPPER_CONTROL_TOKEN!,
  project: 'shop',
})
try {
  const { revision } = await control.getStatus()
  const operation = await control.setContext({
    context: 'user', replicas: 3, requestId: crypto.randomUUID(), expectedRevision: revision,
  })
  console.log(await control.waitOperation(operation.id))
} finally {
  control.close()
}
```

All methods are listed in the [SDK reference](sdk.md#connectcontrol).

From other languages, use any gRPC client with [`control.proto`](../src/control.proto), which is also in the package as `dist/control.proto`. It is unary gRPC with an `authorization: Bearer <secret>` header. Messages are limited to 1 MiB and compression is not supported.

The listener checks the secret before it reads a request body. Its limits:

- 128 connections with 100 concurrent calls each. When it is full, connections without an authorized call are closed first.
- 10 seconds until the first authorized call, TLS handshake included
- 10 seconds for a request to arrive, and 10 for its response to be read
- 5 minutes for a connection without calls. gRPC clients reconnect on their next call

---

← [WebSockets](websocket.md) · [All documentation](README.md) · [Releases](releases.md) →
