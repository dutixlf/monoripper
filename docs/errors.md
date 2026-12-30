# Error codes

- [From the gateway](#from-the-gateway)
- [From the control API](#from-the-control-api)
- [When starting](#when-starting)
- [In the status](#in-the-status)
- [Diagnostics](#diagnostics)
- [From check, pack and compile](#from-check-pack-and-compile)
- [From the registry and release cache](#from-the-registry-and-release-cache)
- [Between controller and node agents](#between-controller-and-node-agents)

## From the gateway

The body is `{"error":"<code>"}`. A context can send the same status codes with its own body.

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `INVALID_PATH` | The path is malformed, or has an encoded slash, backslash, dot or percent sign |
| 400 | `INVALID_HOST` | Malformed `Host` header |
| 400 | `INVALID_REQUEST_BODY` | The upload does not have the length it declared |
| 400 | `INVALID_UPGRADE` | Malformed WebSocket handshake |
| 404 | `NOT_FOUND` | No context owns this method and path. Check [`owns`](contexts.md#route-ownership), including HEAD and OPTIONS |
| 413 | `REQUEST_TOO_LARGE` | The body is larger than `http.maxRequestBodyBytes`. If `Content-Length` already says so, the answer has no body and is not in the metrics |
| 499 | `CLIENT_CLOSED_REQUEST` | Only in metrics: the client left before the response |
| 500 | `INTERNAL_ERROR` | An unhandled exception in a context. See [`onDiagnostic`](sdk.md#serve) |
| 501 | `UPGRADE_NOT_SUPPORTED` | An upgrade other than WebSocket |
| 502 | `UPSTREAM_ERROR` | The replica failed before it sent headers, or its response was malformed |
| 503 | `CONTEXT_UNAVAILABLE` | The context has no ready replica. Look at [`status`](cli.md#status) |
| 503 | `WEBSOCKET_LIMIT` | `http.websocket.maxConnections` is reached |
| 503 | `SHUTTING_DOWN` | The runtime is stopping |
| 504 | `DEADLINE_EXCEEDED` | No response headers within `lifecycle.requestTimeoutMs` or the limit of the [route](contexts.md#route-ownership). A slow upload counts too |

An error after the headers has no code. The [body is cut](websocket.md#streaming-and-sse) and counted in `monoripper_http_bodies_cut_total`.

`401 UNAUTHENTICATED` comes from internal listeners when a credential is missing or wrong. The [admin listener](operations.md#probes) answers 405 `METHOD_NOT_ALLOWED` to anything but GET and HEAD.

## From the control API

Over the network these become gRPC statuses, and the CLI prints the status with the message, for example `10 ABORTED: State revision changed; read status before retrying`. The codes in the first column are what the methods of a [programmatic runtime](sdk.md#serve) throw.

| Code | gRPC status | What to do |
| --- | --- | --- |
| `INVALID_ARGUMENT` | `INVALID_ARGUMENT` | Unknown context, or a count outside 0 to 64 |
| `PERMISSION_DENIED` | `PERMISSION_DENIED` | `--project` or `--environment` does not match |
| `CONFLICT` | `ABORTED` | The state changed since you read it. Read the status and retry |
| `BUSY` | `FAILED_PRECONDITION` | The context has an operation running. Wait for it |
| `AUTOSCALE_ACTIVE` | `FAILED_PRECONDITION` | Remove the [policy](cluster.md#autoscaling) before scaling by hand |
| `RELEASES_DISABLED` | `FAILED_PRECONDITION` | `deploy` needs [release mode](releases.md#run-from-a-release) |
| `ALREADY_EXISTS` | `ALREADY_EXISTS` | The request id was used for a different change |
| `NOT_FOUND` | `NOT_FOUND` | No operation with this id. Only the [last 1000](control.md#safe-retries) finished ones are kept |
| `CAPACITY_EXCEEDED` | `RESOURCE_EXHAUSTED` | More than 64 replicas in total, or the revision reached its [limit](control.md#saved-state) |
| `STATE_UNAVAILABLE`, `STATE_WRITE_FAILED` | `UNAVAILABLE` | Repair the [state disk](control.md#when-the-state-disk-fails). Changes work again within seconds, without a restart |
| `SHUTTING_DOWN` | `UNAVAILABLE` | The controller is stopping |

A wrong secret gives `UNAUTHENTICATED`. A malformed message gives `INTERNAL`.

`UNAVAILABLE: Connection to the control server failed` means that nobody listens at the address or that the certificate was not accepted. `DEADLINE_EXCEEDED` from a call means that it got no answer, for example because TLS flags are missing. While waiting for an operation it means that the wait ended; the operation is still running, and the CLI exits with 3.

## When starting

| Code | What to do |
| --- | --- |
| `INVALID_COMMAND` | Check the flags in the [CLI reference](cli.md). Exit code 2 |
| `INVALID_CONFIG` | The message names the option. Also raised for missing or short secrets. Exit code 2 |
| `OWNERSHIP_CONFLICT` | Two contexts own the same path |
| `RESOURCE_NOT_ALLOWED` | Add the context to the resource's `contexts` list |
| `CONTEXT_START_FAILED` | The context threw or exited while starting. The message has the reason |
| `STARTUP_TIMEOUT` | Raise `lifecycle.startupTimeoutMs`, or stop awaiting a background loop in `create` |
| `STATE_LOCKED` | Another controller uses this state directory |
| `INVALID_STATE` | The snapshot is damaged, belongs to another project or environment, or the manifest has other contexts. The message says which. Nothing was changed |
| `PERSISTENCE_UNSUPPORTED` | Saved state needs Linux |
| `UNSUPPORTED_EXECUTABLE` | Build with [`monoripper compile`](executable.md), not `bun compile`. An executable cannot run releases or a node agent |
| `SHUTTING_DOWN` | The start was cancelled |

## In the status

These appear in the `error` of a context or an operation.

| Code | Meaning |
| --- | --- |
| `WORKER_EXITED` | A replica died and a restart is scheduled |
| `RESTART_BUDGET_EXHAUSTED` | It died too often. Attempts continue at long intervals; `scale` or `deploy` tries at once. With `maxRestarts: 0` nothing happens until you do. See [recovery](control.md#recovery) |
| `CONTEXT_START_FAILED`, `STARTUP_TIMEOUT` | A new replica did not become ready |
| `CAPACITY_EXCEEDED` | No free slot on any node |
| `REPLAY_LIMIT` | The controller stopped every time it applied this operation, so it was [given up](control.md#operations). The message says if the switched release was kept |
| `STATE_WRITE_FAILED` | The operation continues when the [state disk](control.md#when-the-state-disk-fails) works again |
| `OWNERSHIP_CONFLICT` | The release owns a path that another context serves |
| `CONTEXT_STOP_FAILED` | Cleanup threw |
| `SHUTDOWN_TIMEOUT` | A replica did not drain in time and was killed |
| `DRAIN_FAILED` | Several old replicas did not stop cleanly. Only as a `warning` of a deploy that succeeded |
| `APPLY_FAILED` | Another error, for example several replicas that did not stop cleanly |
| `NODE_UNREACHABLE` | The node did not answer. Its processes may still be running |
| `RELEASE_CONTEXT_MISSING` | The release does not contain this context |

A deploy can also fail with a code [from the registry](#from-the-registry-and-release-cache). `NOT_FOUND` there means that the registry does not have the digest.

## Diagnostics

Errors inside a running replica. They go to [`onDiagnostic`](sdk.md#serve) with the message. Without it the runtime logs only the code. `onDiagnostic` also receives failed recoveries and operations, with the codes [above](#in-the-status).

| Code | Meaning |
| --- | --- |
| `UNHANDLED_APPLICATION_ERROR` | A handler threw and the client got 500 |
| `METRICS_FAILED` | [`metrics()`](operations.md#application-metrics) threw |

`services.fetch` throws `SERVICES_UNAVAILABLE` outside a running context, and `INVALID_ARGUMENT` if its first argument is not a path or the [claims](contexts.md#calls-between-contexts) are too large.

## From check, pack and compile

| Code | What to do |
| --- | --- |
| `IMPORT_BOUNDARY_VIOLATION` | Move the shared code out of the context, or use [`services.fetch`](contexts.md#calls-between-contexts) |
| `UNSUPPORTED_DYNAMIC_IMPORT` | Use a literal path |
| `UNRESOLVED_IMPORT` | The file or package was not found |
| `INVALID_TSCONFIG` | Fix `tsconfig.json` |
| `MISSING_DEPENDENCY` | `bun add -d typescript@5.9.3` |
| `PACK_CHECK_FAILED` | `check` found problems; they are in the message |
| `PACK_UNRESOLVED_IMPORT` | An import is neither bundled nor provided by the runtime |
| `PACK_FAILED` | The bundler failed; its output is in the message |
| `PACK_CANCELLED` | A signal stopped it. Temporary files are removed |
| `COMPILE_CHECK_FAILED` | `check` found problems; they are in the message |
| `COMPILE_FAILED` | Bun refused the app, usually for a type error; its output is in the message |
| `UNSUPPORTED_BUN` | [`compile`](executable.md) needs Bun 1.5.0 or newer |
| `ELYSIA_NOT_FOUND` | Install `elysia` next to `monoripper` |

## From the registry and release cache

| Code | Meaning |
| --- | --- |
| `UNAUTHENTICATED` | Wrong token, or a read token used for an upload |
| `DIGEST_MISMATCH` | The bytes do not match the digest |
| `INVALID_RELEASE`, `INVALID_ARCHIVE` | Not a valid release |
| `PROJECT_MISMATCH` | The release belongs to another project |
| `RELEASE_TOO_LARGE` | Over the [size limits](configuration.md#registry) |
| `STORAGE_FULL` | The disk of the registry or of the cache is full |
| `STORAGE_ERROR` | The registry could not store the release |
| `EMPTY_UPLOAD`, `UPLOAD_INTERRUPTED` | The upload was not complete. Publish again |
| `REGISTRY_UNAVAILABLE`, `DOWNLOAD_INTERRUPTED` | Network trouble. Retry |
| `REGISTRY_TIMEOUT` | No data for 30 seconds, or more than 5 minutes in total |
| `REGISTRY_ERROR` | The registry, or something in front of it, answered with an unknown error |
| `NOT_FOUND` | The registry does not have this release |
| `INVALID_ADDRESS`, `METHOD_NOT_ALLOWED` | A request the registry's HTTP API does not know |
| `RELEASE_NOT_FOUND` | The digest is not cached, or its copy is damaged, and no registry is configured |
| `RELEASE_DAMAGED` | A file changed right after it was unpacked. Check the disk |
| `RELEASE_INCOMPATIBLE` | Built for a newer Bun, or for another platform or Elysia version. See [which runtimes accept a release](releases.md#which-runtimes-accept-a-release) |

## Between controller and node agents

The agent prints these as the reason of `controller_unavailable`.

| Code | What to do |
| --- | --- |
| `UNAUTHENTICATED` | The cluster secrets differ |
| `WRONG_SCOPE` | `project` or `environment` does not match the controller |
| `NODE_ID_IN_USE` | Another live agent has this [id](cluster.md#node-ids) |
| `INVALID_HEARTBEAT` | The agent runs another Monoripper version. [Upgrade them together](cluster.md#upgrade-monoripper) |

Instead of a code there can be a connection error, such as a certificate that was not accepted. `INVALID_ASSIGNMENT`, `INVALID_STOP` and `INVALID_LEAVE` are answers to malformed internal requests.

---

← [SDK](sdk.md) · [All documentation](README.md) · [Limitations](limitations.md) →
