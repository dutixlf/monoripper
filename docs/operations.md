# Operations

```ts
import { defineConfig } from 'monoripper'

export default defineConfig({
  app: './monoripper.app.ts',
  initial: { api: { replicas: 2 }, jobs: { replicas: 1 } },
  http: { host: '0.0.0.0', port: 3000, trustedProxies: ['10.42.0.0/16'] },
  admin: { host: '0.0.0.0', port: 9090 },
  logging: { format: 'json' },
})
```

`admin` opens a second port for probes and metrics. It has no authentication, so keep it off the public network.

## Probes

| Path | 200 when | Use for |
| --- | --- | --- |
| `/-/healthz` | the runtime is up and not stopping | liveness |
| `/-/readyz` | state storage works and each context that should run has a ready replica | readiness |

`readyz` answers 503 with the names of the contexts it waits for, and with `"storage":"unavailable"` while [state cannot be written](control.md#when-the-state-disk-fails). On shutdown both turn 503 before draining starts.

## Metrics

`/-/metrics` is Prometheus text.

| Metric | Labels |
| --- | --- |
| `monoripper_info` | `project`, `environment` |
| `monoripper_ready` | |
| `monoripper_context_replicas_desired` | `context` |
| `monoripper_context_replicas_ready` | `context` |
| `monoripper_context_restarts` | `context` |
| `monoripper_http_in_flight` | `context` |
| `monoripper_http_requests_total` | `context`, `method`, `status` |
| `monoripper_http_request_duration_seconds` (histogram, until response headers) | `context` |
| `monoripper_gateway_errors_total` | `context`, `code` |
| `monoripper_http_bodies_cut_total` | `context`, `reason` |
| `monoripper_websocket_connections` | `context` |
| `monoripper_websocket_opened_total` | `context` |
| `monoripper_websocket_closed_total` | `context`, `reason` |
| `monoripper_worker_scrape_errors_total` | `context` |

`monoripper_context_restarts` is the current count of the [restart budget](control.md#recovery) and returns to 0. An accepted WebSocket counts as status 101 in `monoripper_http_requests_total`, and a client that left before the response as 499. Requests without an owner have an empty `context`.

For closed WebSockets, `reason` is `client`, `upstream`, `going_away`, `upstream_lost`, `protocol_error`, `message_too_big`, `backpressure` or `internal_error`. For [response bodies that ended early](websocket.md#streaming-and-sse) it is:

| `reason` | The body ended because |
| --- | --- |
| `client` | the client left |
| `upstream_lost` | the replica died or closed the connection |
| `idle` | nothing moved for `lifecycle.streamIdleTimeoutMs` |
| `going_away` | the replica was draining |

 Labels never contain paths, query strings, client addresses or identities.

### Application metrics

A context can add its own:

```ts
export default defineContext({
  create: ({ serve }) => serve({ routes }),
  metrics: () => `# TYPE shop_orders_total counter\nshop_orders_total ${orders}\n`,
})
```

The runtime collects them from every ready replica and adds `context` and `worker` labels, where `worker` is the PID. Do not use those two labels or a `monoripper_` prefix yourself. Values such as `Infinity` and blanks around the labels are accepted, as in Prometheus. Invalid output is dropped as a whole and counted in `monoripper_worker_scrape_errors_total`.

Each replica reports its own numbers. Sum counters across `worker`. For a gauge that all replicas read from the same database, use `max`.

## Logs

With `logging.format: 'json'`, every line a replica prints becomes one JSON object. Lines that are JSON objects already get `context` and `worker` added. Others become `{time, level, msg, context, worker}`. Lines are cut at 16 KiB. If the reader of the output stalls, lines beyond a backlog of 8 MiB are dropped and counted in a `log_lines_dropped` event.

The runtime's own events have `component: "monoripper"`:

| `event` | Meaning |
| --- | --- |
| `worker_ready`, `worker_exited` | A replica started or ended, the latter with `exitCode` |
| `worker_unresponsive` | A replica was killed because its event loop was blocked for `silentMs`, see [hung replicas](control.md#hung-replicas) |
| `recovery_scheduled` | A replica is missing. Has `code`, `restarts`, `exhausted` and `delayMs` |
| `recovery_failed`, `operation_failed` | A replacement, or an operation such as a scale or deploy, failed. Has `code` and `message` |
| `lifecycle_failed` | A lifecycle change failed unexpectedly. Has `code` and `message` |
| `diagnostic` | An error in a context, by [code](errors.md#diagnostics). The message is left out |
| `diagnostic_sink_failed` | Your `onDiagnostic` threw |
| `releases_removed`, `release_cleanup_failed` | [Cleanup](releases.md#clean-up) of the release cache |
| `log_lines_dropped` | Lines lost because nobody read the output |
| `controller_connected`, `controller_unavailable`, `worker_start_failed`, `worker_stop_failed` | From node agents, with `node` |

With the default `text`, replica output passes through unchanged. The runtime then prints only its errors, crashes and restarts included, to stderr:

```text
[monoripper] worker_exited context=api worker=41250 exitCode=137
[monoripper] recovery_failed context=api code=CONTEXT_START_FAILED message="api: dependency is down"
```

There is no access log. The message of an error your code throws is logged only when it keeps a replica from starting or makes an operation fail, so keep secrets out of those messages. Errors in request handlers are logged by code alone; to receive their messages, use [`onDiagnostic`](sdk.md#serve).

## Client addresses behind a proxy

By default the gateway removes `Forwarded`, `X-Real-IP` and every `X-Forwarded-*` header, because any client can send them. If the direct peer is in `http.trustedProxies`, the headers are kept, and the client is the first untrusted address in `X-Forwarded-For` counted from the right. `X-Real-IP` is the fallback. Entries with a port resolve to the address.

```ts
import { requestClientAddress } from 'monoripper'

const address = requestClientAddress(request)
```

Without a proxy this is the address of the direct peer.

## Public traffic

The gateway speaks plain HTTP and does not know your users. Put a reverse proxy with TLS in front and add it to `trustedProxies`. Authentication belongs in your contexts.

## Outgoing proxies

If `HTTP_PROXY` is set, the runtime adds `127.0.0.1`, `localhost` and `::1` to `NO_PROXY` for itself and its replicas, so internal requests and their credentials do not go to the proxy.

## Containers

The [container example](../examples/container/README.md) builds a non-root Debian image and runs it with rootless Podman, a read-only root filesystem and a volume for state. Only the HTTP port is published. Admin commands go through `podman exec`, so the control port stays inside.

Give the container engine a stop timeout longer than `lifecycle.shutdownTimeoutMs`, or it will kill replicas while they drain. The example embeds a source app. For [release mode](releases.md#run-from-a-release), set `release` and mount the registry secret.

An app [compiled to an executable](executable.md) needs no Bun in the image, only glibc and `/proc`.

All replicas share the container's memory and CPU limits.

## Backups

The state directory holds desired counts, releases, policies and the operation history. It does not hold application data. If you lose it, the runtime starts from `initial` and `release` in the config. See [saved state](control.md#saved-state).

---

← [Cluster](cluster.md) · [All documentation](README.md) · [Executable](executable.md) →
