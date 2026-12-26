# Error codes

- [From the gateway](#from-the-gateway)
- [From the control API](#from-the-control-api)
- [When starting](#when-starting)
- [In the status](#in-the-status)
- [From check and pack](#from-check-and-pack)
- [From the registry and release cache](#from-the-registry-and-release-cache)

## From the gateway

The body is `{"error":"<code>"}`. A context can send the same status codes with its own body.

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `INVALID_PATH` | The path is malformed |
| 400 | `INVALID_UPGRADE` | Malformed WebSocket handshake |
| 404 | `NOT_FOUND` | No context owns this method and path. Check [`owns`](contexts.md#route-ownership), including HEAD and OPTIONS |
| 500 | `INTERNAL_ERROR` | An unhandled exception in a context. See [`onDiagnostic`](sdk.md#serve) |
| 501 | `UPGRADE_NOT_SUPPORTED` | An upgrade other than WebSocket |
| 502 | `UPSTREAM_ERROR` | The replica failed before it sent headers |
| 503 | `CONTEXT_UNAVAILABLE` | The context has no ready replica. Look at [`status`](cli.md#status) |
| 503 | `WEBSOCKET_LIMIT` | `http.websocket.maxConnections` is reached |
| 503 | `SHUTTING_DOWN` | The runtime is stopping |
| 504 | `DEADLINE_EXCEEDED` | No answer within `lifecycle.requestTimeoutMs` |

`401 UNAUTHENTICATED` comes from internal listeners when a credential is missing or wrong.

## From the control API

Over the network these become gRPC statuses, and the CLI prints the status with the message. The codes below appear in the programmatic API.

| Code | gRPC status | What to do |
| --- | --- | --- |
| `INVALID_ARGUMENT` | `INVALID_ARGUMENT` | Unknown context, or a count outside 0 to 64 |
| `PERMISSION_DENIED` | `PERMISSION_DENIED` | `--project` or `--environment` does not match |
| `CONFLICT` | `ABORTED` | The state changed since you read it. Read the status and retry |
| `BUSY` | `FAILED_PRECONDITION` | The context has an operation running. Wait for it |
| `AUTOSCALE_ACTIVE` | `FAILED_PRECONDITION` | Remove the [policy](cluster.md#autoscaling) before scaling by hand |
| `RELEASES_DISABLED` | `FAILED_PRECONDITION` | `deploy` needs [release mode](releases.md#run-from-a-release) |
| `ALREADY_EXISTS` | `ALREADY_EXISTS` | The request id was used for a different change |
| `NOT_FOUND` | `NOT_FOUND` | No operation with this id |
| `CAPACITY_EXCEEDED` | `RESOURCE_EXHAUSTED` | No free slot, more than 64 replicas, or the [operation history](control.md#saved-state) is full |
| `STATE_UNAVAILABLE`, `STATE_WRITE_FAILED` | `UNAVAILABLE` | Repair the state disk, then restart |
| `SHUTTING_DOWN` | `UNAVAILABLE` | The controller is stopping |

A wrong secret gives `UNAUTHENTICATED`. `DEADLINE_EXCEEDED` while waiting means the wait ended; the operation is still running.

## When starting

| Code | What to do |
| --- | --- |
| `INVALID_COMMAND` | Check the flags in the [CLI reference](cli.md) |
| `INVALID_CONFIG` | The message names the option. Also raised for missing or short secrets |
| `OWNERSHIP_CONFLICT` | Two contexts own the same path |
| `RESOURCE_NOT_ALLOWED` | Add the context to the resource's `contexts` list |
| `CONTEXT_START_FAILED` | The context threw or exited while starting. The message has the reason |
| `STARTUP_TIMEOUT` | Raise `lifecycle.startupTimeoutMs`, or stop awaiting a background loop in `create` |
| `STATE_LOCKED` | Another controller uses this state directory |
| `INVALID_STATE` | The snapshot is damaged or does not match the manifest. Stop the runtime before you repair it |
| `PERSISTENCE_UNSUPPORTED` | Saved state needs Linux |

## In the status

These appear in the `error` of a context or an operation.

| Code | Meaning |
| --- | --- |
| `WORKER_EXITED` | A replica died and a restart is scheduled |
| `RESTART_BUDGET_EXHAUSTED` | It died too often. Fix the cause, then `scale` or `deploy` to try again. See [recovery](control.md#recovery) |
| `CONTEXT_START_FAILED` | A new replica did not become ready |
| `CONTEXT_STOP_FAILED` | Cleanup threw |
| `SHUTDOWN_TIMEOUT` | A replica did not drain in time and was killed |
| `NODE_UNREACHABLE` | The node did not answer. Its processes may still be running |
| `RELEASE_CONTEXT_MISSING` | The release does not contain this context |

## From check and pack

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
| `ELYSIA_NOT_FOUND` | Install `elysia` next to `monoripper` |

## From the registry and release cache

| Code | Meaning |
| --- | --- |
| `UNAUTHENTICATED` | Wrong token, or a read token used for an upload |
| `DIGEST_MISMATCH` | The bytes do not match the digest |
| `INVALID_RELEASE`, `INVALID_ARCHIVE` | Not a valid release |
| `PROJECT_MISMATCH` | The release belongs to another project |
| `RELEASE_TOO_LARGE` | Over the [size limits](configuration.md#registry) |
| `STORAGE_FULL` | The registry's disk is full |
| `REGISTRY_UNAVAILABLE`, `DOWNLOAD_INTERRUPTED` | Network trouble. Retry |
| `RELEASE_NOT_FOUND` | The digest is not cached and no registry is configured |
| `RELEASE_INCOMPATIBLE` | Built for another Bun, platform or Elysia version. See [pack](releases.md#pack) |

---

← [SDK](sdk.md) · [All documentation](README.md) · [Limitations](limitations.md) →
