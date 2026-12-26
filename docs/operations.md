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

`readyz` answers 503 with the names of the contexts it waits for. On shutdown it turns 503 before draining starts.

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
| `monoripper_websocket_connections` | `context` |
| `monoripper_websocket_opened_total` | `context` |
| `monoripper_websocket_closed_total` | `context`, `reason` |
| `monoripper_worker_scrape_errors_total` | `context` |

`reason` is `client`, `upstream`, `going_away`, `upstream_lost`, `protocol_error`, `message_too_big`, `backpressure` or `internal_error`. An accepted WebSocket counts as status 101 in `monoripper_http_requests_total`. Labels never contain paths, query strings, client addresses or identities.

### Application metrics

A context can add its own:

```ts
export default defineContext({
  create: ({ serve }) => serve({ routes }),
  metrics: () => `# TYPE shop_orders_total counter\nshop_orders_total ${orders}\n`,
})
```

The runtime collects them from every ready replica and adds `context` and `worker` labels, where `worker` is the PID. Do not use those two labels or a `monoripper_` prefix yourself. Invalid output is dropped and counted in `monoripper_worker_scrape_errors_total`.

Each replica reports its own numbers. Sum counters across `worker`. For a gauge that all replicas read from the same database, use `max`.

## Logs

With `logging.format: 'json'`, every line a replica prints becomes one JSON object. Lines that are JSON objects already get `context` and `worker` added. Others become `{time, level, msg, context, worker}`. Lines are cut at 16 KiB. The runtime's own events have `component: "monoripper"`.

With the default `text`, replica output passes through unchanged.

There is no access log, and error messages from your code are not logged by the runtime. To receive them, use [`onDiagnostic`](sdk.md#serve).

## Client addresses behind a proxy

By default the gateway removes `Forwarded`, `X-Real-IP` and `X-Forwarded-*`, because any client can send them. If the direct peer is in `http.trustedProxies`, the headers are kept, and the client is the first untrusted address in `X-Forwarded-For` counted from the right. `X-Real-IP` is the fallback.

```ts
import { requestClientAddress } from 'monoripper'

const address = requestClientAddress(request)
```

Without a proxy this is the address of the direct peer.

## Public traffic

The gateway speaks plain HTTP and does not know your users. Put a reverse proxy with TLS in front and add it to `trustedProxies`. Authentication belongs in your contexts.

## Containers

The [container example](../examples/container/README.md) builds a non-root Debian image and runs it with rootless Podman, a read-only root filesystem and a volume for state. Only the HTTP port is published. Admin commands go through `podman exec`, so the control port stays inside.

Give the container engine a stop timeout longer than `lifecycle.shutdownTimeoutMs`, or it will kill replicas while they drain. The example embeds a source app. For [release mode](releases.md#run-from-a-release), set `release` and mount the registry secret.

All replicas share the container's memory and CPU limits.

## Backups

The state directory holds desired counts, releases, policies and the operation history. It does not hold application data. If you lose it, the runtime starts from `initial` and `release` in the config. See [saved state](control.md#saved-state).

---

← [Cluster](cluster.md) · [All documentation](README.md) · [Configuration](configuration.md) →
