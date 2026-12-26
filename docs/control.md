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

Shrinking takes replicas out of routing, lets open responses finish and then stops them. Replicas that miss `lifecycle.shutdownTimeoutMs` are killed and the operation reports it. A context scaled to `0` answers 503. If its cleanup fails, it stays off.

While an [autoscaling policy](cluster.md#autoscaling) is active, `scale` is refused with `AUTOSCALE_ACTIVE`.

## Status

`status` prints one JSON object:

| Field | Meaning |
| --- | --- |
| `revision` | Goes up with every accepted change |
| `persistent` | Whether state is saved to disk |
| `healthy` | `false` after a failed write to the state directory |
| `contexts[]` | `desiredReplicas`, `readyReplicas`, `restarts`, `error`, and in release mode `release`, `servingRelease`, `lastGoodRelease`, `autoscale` |
| `workers[]` | `context`, `pid`, `ready`, `draining`, and `release` and `node` where they apply |
| `nodes[]` | Only with a [cluster](cluster.md) |

## Operations

Each change is an operation with an id. It goes from `accepted` to `applying` to `succeeded` or `failed`. `--wait` waits for the end. If the wait times out, the operation keeps running and you can come back to it:

```sh
bunx monoripper operation --controller 127.0.0.1:50051 --project shop --id <operationId> --wait
```

A context has one active operation at a time. A second one is refused with `BUSY`.

## Safe retries

If the connection drops after you sent a change, you do not know whether it was accepted. `scale` and `deploy` print what you need to stderr before sending:

```text
Control requestId: cc50c862-60d9-4adf-b4f8-7e0979e41b19 expectedRevision: 0
```

Repeat `scale` with the same `--request-id` and `--expected-revision`. You get the original operation back, and nothing happens twice. The same id with a different change is refused with `ALREADY_EXISTS`. If someone else changed the state in between, a new request gets `CONFLICT`; read the status and decide again.

For `deploy`, a fixed `--request-id` is enough. In CI use the run number.

## Saved state

State is saved when `control` or `dataDir` is set, and always in release mode. It holds desired counts, releases, policies and past operations. PIDs and in-flight requests are not saved.

- After the first start, saved counts win over `initial`. Your config file is never rewritten.
- The directory must be on a local disk, one per controller. Do not use NFS. A lock stops a second controller with `STATE_LOCKED` and is released when the process dies.
- It needs Linux with glibc.
- Snapshots are written with fsync and an atomic rename.
- Damaged state, or a manifest whose set of contexts changed, stops startup. Nothing is reset silently.
- After a failed write, changes are refused until you repair the disk and restart.
- 10,000 request ids are kept. After that new changes are refused with `CAPACITY_EXCEEDED`, because dropping old ids would break retries.

If a saved context cannot start when the runtime starts, the whole start fails and the control API is not up yet. Fix the cause first, then start again.

## Recovery

A replica that dies is restarted after `recovery.backoffMs`, 100 ms by default. Each context has `recovery.maxRestarts` attempts, 3 by default. When they are used up, `status` shows `RESTART_BUDGET_EXHAUSTED`, the desired count stays, and nothing more happens until you act.

A new operation on the context or a controller restart gives it a fresh budget.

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

---

← [WebSockets](websocket.md) · [All documentation](README.md) · [Releases](releases.md) →
