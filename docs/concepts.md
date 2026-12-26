# Concepts

```text
                         clients
                            │ HTTP, WebSocket
                            ▼
   CLI / CI  ──gRPC──▶ ┌──────────────────────────────┐
                       │ controller process           │
                       │   gateway      :3000         │
                       │   control API  :50051        │
                       │   desired state on disk      │
                       └───┬───────────┬──────────┬───┘
                           │ loopback  │          │ TLS
                           ▼           ▼          ▼
                       ┌───────┐  ┌─────────┐  ┌────────────┐
                       │ user  │  │ billing │  │ node agent │
                       ├───────┤  └─────────┘  │   user     │
                       │ user  │               └────────────┘
                       └───────┘               another machine
```

## The parts

A **context** is a piece of your app with an entry file and a list of paths it owns. It serves `Bun.serve()` options or an Elysia app. A context that owns no paths is a [background context](contexts.md#background-contexts).

A **replica** is one Bun process running one context. It listens on loopback and accepts only requests with the internal credential. Replicas share nothing in memory.

The **gateway** is the public HTTP port. It matches the method and path to a context and passes the request to one of its ready replicas, round-robin.

The **controller** keeps the desired replica count and release of every context, starts and stops replicas, and takes commands through the [control API](control.md). The gateway and the controller are the same process, and there is exactly one.

A **release** is an immutable archive of the whole app, named by the sha256 of its bytes. Contexts can run different releases at the same time. See [releases](releases.md).

A **registry** is an HTTP service that stores releases. It comes with the package.

A **node agent** is a process on another machine that runs replicas the controller assigns to it. See [cluster](cluster.md).

You need only the first four to start.

## Source mode and release mode

In source mode the config has `app` and the runtime imports your TypeScript files directly. This is what [getting started](getting-started.md) uses.

In release mode the config has `release` and the runtime runs a packed archive. `deploy`, `registry` and `cluster` need release mode. The context code is the same in both.

## The path of a request

1. The gateway finds the owner of the method and path. No owner is 404.
2. It picks a ready replica. A known context with none is 503.
3. It removes hop-by-hop headers, `x-monoripper-*` headers and [untrusted forwarding headers](operations.md#client-addresses-behind-a-proxy), then adds a trace id, a request id and a deadline.
4. The replica answers and the body streams back.

The gateway does not follow redirects and does not retry. If the replica fails before sending headers, the client gets 502, or 504 when `requestTimeoutMs` ran out. If time runs out after the body has started, the stream is cut and the status stays what it was.

## What happens during a deploy

1. The controller gets the release and checks its route ownership against the other contexts.
2. New replicas start next to the old ones.
3. Once all are ready, routing switches in one step.
4. Old replicas finish the requests they have and exit.

A failure before step 3 leaves the old release serving. After a controller crash the operation is replayed from disk.

## What happens on failure

| What fails | What happens |
| --- | --- |
| A replica crashes | It is restarted, up to 3 times per context by default. Its WebSockets close with 1012. |
| A new replica does not start | The old replicas stay and the desired count goes back. |
| A node stops sending heartbeats | Its replicas leave routing and replacements start where there is room. |
| The registry is down | Cached releases still start. A digest that is not cached fails before the switch. |
| The controller crashes | Ingress stops until it is back. Replicas notice the lost parent and exit. |
| The state disk fails | Changes are refused until you repair it and restart. |

## What Monoripper does not do

It does not sandbox contexts, authenticate your users, terminate public TLS or make the controller redundant. The full list is in [limitations](limitations.md).

---

← [Getting started](getting-started.md) · [All documentation](README.md) · [Contexts](contexts.md) →
