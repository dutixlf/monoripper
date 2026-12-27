# Changelog

## Unreleased

### Control plane

- Startup rejects malformed desired counts, invalid autoscale policies and missing serving digests instead of leaving a context down without recovery.

- Contexts named like Object properties (for example `constructor`) start and scale without inheriting phantom policies or release entries.

- A failed replay no longer writes conflicting routes and blocks startup when another context has taken the previous release's routes.

- Finished operations have bounded retention (last 1000 operator, last 100 autoscaler operations). Before, every change failed with `CAPACITY_EXCEEDED` after 10000 operations, permanently. Existing state files open and are trimmed.
- **Breaking:** `recovery.maxRestarts` no longer ends recovery. Delays double up to the new `recovery.maxBackoffMs` (30000), exhaustion is reported and attempts continue at that delay, and the count resets after
  `recovery.resetAfterMs` (60000) of stable running. `maxRestarts: 0` still disables recovery.
- Contexts no longer wait for each other: a slow deployment or drain of one does not delay recovery, scaling or deployments of another.
- If storage recovers during a drain, a second deployment can take the old routes without saving two owners in the same snapshot.
- During a state write outage, recovery and startup use the live replica count target. A completed switch only retries its state write, so a later worker failure cannot roll routes back under live replicas.
- A failed state write no longer needs a restart: crash recovery goes on, `status` and `/-/readyz` name the problem, and changes are accepted again once storage works. `Status` has a new `error` field (9) in `control.proto`.
- A replica that dies between readiness and the routing switch fails the deployment instead of leaving the context short of replicas. A replica that dies during an operation is replaced afterwards.
- Recovery keeps the replicas that start when others cannot. A start that cannot fit `capacity.maxReplicas` fails before launching processes.
- A crash during the first deployment of a new context cannot block the next start. An operation the controller never survives is failed with `REPLAY_LIMIT` after three replays.
- The autoscaler checks the current policy after awaiting another context and discards stale samples after a sampling gap.
- The autoscaler waits for `cooldownMs` after a failed change instead of repeating it every interval, and long `downWindowMs` values no longer overflow the stack.
- **Breaking:** `autoscale` windows that could never collect enough samples are rejected, and programmatic `serve()` rejects `registry`/`cluster` in source mode and an app without `project`, as config files already did.
- Status, readiness, metrics and autoscaler reads no longer copy the operation history (27 ms to 0.003 ms at 9999 operations). Rejected state files name the reason.
- The reason why a context does not start is visible after startup: failed recoveries (`recovery_failed`), operations (`operation_failed`) and starts on node agents (`worker_start_failed`) log the error message and pass it to `onDiagnostic`. Before, only a code remained.
- `logging.format: 'text'` prints runtime errors, such as crashed replicas and scheduled restarts, to stderr. Before, they were logged only as JSON.
- The test suite passes on Bun 1.3.13 and 1.4.5.

### Control API

- Control protobuf strings must be valid UTF-8 and keep a leading byte order mark; field number 0 is rejected. Invalid messages fail with `INTERNAL`.
- The control listener checks the credential on the request headers, before it reads a body. It allows 128 connections and 100 concurrent calls per
  connection, closes connections without an authorized call after 10 seconds and idle authorized ones after 5 minutes, and gives a request and its
  response 10 seconds each. At the connection limit, unauthorized connections are closed first.
- The control client opens a new connection after a call got no answer before its deadline, so a dead connection no longer fails every later call.
  It repeats a call once when the server refused it unprocessed, and `close()` lets calls in flight finish on every supported Bun version.

### Cluster

- **Breaking:** the heartbeat format changed. Upgrade the controller and all node agents together; the controller refuses older agents with 400.
- Security: the WebSocket relay checks a node's certificate (CA, name, validity) before it sends the cluster credential. Before, it sent it to any TLS server
  at the advertised address. `NODE_TLS_REJECT_UNAUTHORIZED=0` no longer disables checks between nodes.
- Heartbeats no longer wait for a hung one, no longer queue behind 256 open streams, and follow the controller's `heartbeatTimeoutMs`.
  A paused or overloaded controller no longer withdraws all nodes when it resumes.
- Two agents with one id no longer withdraw each other's replicas on every heartbeat: the second gets `409 NODE_ID_IN_USE`.
- A replica whose node was lost or restarted during its start is no longer routed. A replica whose assignment was cancelled is stopped by its agent.
- A node that is full, stopping or cut off from its registry no longer fails a deployment when another node can take the replica.
- A node that is unreachable or cut off from its registry no longer makes a controller restart fail; its replicas are placed later.
- A stopping agent leaves the cluster before it drains, and a hung registry or a slow remote start no longer blocks shutdown.
- The agent limits the time to response headers only and no longer cuts established streams or requests that are silent for longer than a minute.
- WebSockets of a node that went silent, or of a remote replica that died, no longer keep their `maxConnections` slots while the client is stalled.
- A remote start that takes longer than 60 s, for example because of a slow release download, is no longer cut and reported as `NODE_UNREACHABLE`.
- `services.fetch` across nodes keeps `content-encoding` and the body consistent; compressed responses failed to decode.
- Heartbeats, assignments and stop requests are validated and limited to 1 MiB. A malformed heartbeat could break placement for all contexts.

### Releases, registry and CLI

- Import checks enforce boundaries even for a context named `shared`.

- Repeated uploads check the supplied bytes even for an existing digest, repair mismatched metadata, and no longer race another repair or deletion of that digest.

- Control waits bound each poll by the remaining time and always end with `DEADLINE_EXCEEDED`, also when the time runs out during a poll. The CLI no longer polls again after a timeout and rejects malformed scope and context names before connecting.
- **Breaking:** the CLI exits with 2 for an invalid command, options or configuration and with 3 when `--wait` ends before the operation does; both were 1.
  Options are validated before any connection. A wait that ends early still prints the operation and the command that resumes it.
- **Breaking:** `monoripper check` prints `{"status","diagnostics"}` on stdout; its text output is on stderr.
- **Breaking:** cached releases need an integrity record. The first start after the upgrade needs the registry or the bootstrap archive once.
- The release cache of runtimes and node agents is bounded: unused releases beyond the 5 most recently used are deleted, with leftovers of interrupted extractions.
- A truncated, modified or incomplete cached release is downloaded again instead of failing every start. The integrity record must cover the manifest and all its entry points.
- `monoripper releases` and `monoripper unpublish` list and delete published releases (`GET .../releases`, `DELETE .../releases/{digest}`).
  Publishing a digest again repairs a damaged stored copy.
- Downloads fail with `REGISTRY_TIMEOUT` after 30 s without data, and shutdown cancels them.
- `HTTP_PROXY` no longer receives loopback traffic. With it set, `serve` could not start, and internal credentials went to the proxy. The runtime adds loopback to `NO_PROXY`.
- `pack` no longer writes the builder's absolute paths (`__dirname`, `__filename`, `require.resolve`) or `NODE_ENV` into releases, so digests match across machines.
- The import check follows `module.require`, `import.meta.require`, JavaScript behind `.d.ts` files and nested `tsconfig.json` files, and accepts assets behind aliases and in packages.
- An interrupted `pack` removes its temporary files; `pack()` accepts a `signal`.
- A release runs on the Bun version that built it or a newer one of the same major version. Before, a Bun upgrade stopped a runtime with deployed releases.
- Archives with content after the end marker are rejected.
- Published type declarations work with `moduleResolution: NodeNext`.
- `monoripper --version` and `monoripper <command> --help`.

### Gateway

- `services.fetch` never sends a request twice. On Bun 1.3 a call, POST included, was repeated when its reused connection died, and the caller got both response bodies joined.
- Metric scrapes reject malformed values and labels, and keep quoted label text such as ",context=". They accept `Infinity`, blanks before `{` and no blank after `}`, as Prometheus does.
- The upstream client refuses malformed upload lengths and stops before writing more bytes than declared.
- Conflicting response framing, invalid chunk delimiters and malformed trailer lines fail the exchange instead of ending it normally.
- Completed HTTP requests and streams no longer leave abort listeners on the client signal.
- A traceparent with version ff or an all-zero parent ID starts a fresh trace.
- The gateway removes all X-Forwarded-* headers from untrusted peers, including X-Forwarded-Server and X-Forwarded-SSL.
- services.fetch passes Unicode claim values instead of failing before dispatch. Claims over the 4096 byte header limit fail with `INVALID_ARGUMENT` instead of being dropped.
- Repeated requestContext reads now return the same deadline. Time in the calling handler reduces the budget sent by services.fetch. Open response streams and WebSocket handlers can still call after that deadline.
- HTTP/1.0 without Host and valid zero-padded ports work. Invalid IPv6 hosts and out-of-range ports get 400 instead of 500.
- Response headers keep their original bytes. Some UTF-8 sequences caused 502 or lost their last byte.
- **Breaking:** `lifecycle.requestTimeoutMs` bounds the time to response headers, not the response body. The body is bounded by the new `lifecycle.streamIdleTimeoutMs`
  (300000, 0 disables it): it is cut when neither the replica sent nor the client took a byte for that long. Server-Sent Events and long downloads now work.
- A handler slower than 10 seconds no longer gets 502, and values above 30 seconds and above 5 minutes work. Bun's own timeouts applied before.
- A response body that is cut (replica died, silence, drain) no longer looks complete: the client connection closes without the final chunk. On Bun 1.3 this takes up to 4 seconds.
- **Breaking:** drain ends response bodies that are still open shortly before `shutdownTimeoutMs` and then stops the replica cleanly. Before, one open stream caused SIGKILL and `SHUTDOWN_TIMEOUT`.
  A handler that never returns no longer prevents stop hooks and resource cleanup.
- The gateway never sends a request to a replica twice. On Bun 1.3 a POST was repeated when its pooled connection died.
- More than 256 requests and streams can be open at once.
- `Content-Length` is kept for responses that arrive whole, and HEAD responses without a length no longer claim 0.
- Security: WebSocket connections to node agents verify the certificate before sending the cluster credential. On Bun 1.3 an untrusted certificate was accepted.
- Security: on Bun 1.3 a crafted `Host` header could replace the path the gateway routes. Malformed `Host` headers now get 400 `INVALID_HOST`.
- Chunked uploads above `maxRequestBodyBytes` get 413 on Bun 1.3 too. A client that disconnects before the response counts as status 499 in metrics, not 502.
- A stalled WebSocket client gives its connection slot back when its replica dies, instead of at the idle timeout.
- With `logging.format: 'json'`, a closed output pipe no longer ends the runtime, and a stalled one costs at most 8 MiB; dropped lines are counted. A rejecting async `onDiagnostic` no longer ends the runtime.
- `X-Forwarded-For` and `X-Real-IP` entries with a port resolve to the address.
- New metric `monoripper_http_bodies_cut_total{context,reason}`.

## 0.2.0-prototype

Removes every runtime dependency of the published package. All APIs remain provisional.

- The package has no runtime dependencies. The gRPC control API runs on Bun's `node:http2` with a built-in proto3 codec instead of
  `@grpc/grpc-js` and `@grpc/proto-loader` (which pulled in protobufjs, its install script and eval-based codegen, yargs and 20+ transitive packages).
  The wire protocol and `control.proto` are unchanged; grpc-js remains a development dependency to test interoperability.
- `typescript` is an optional peer dependency, needed only by `check` and `pack`. Without it they fail with `MISSING_DEPENDENCY`.

## 0.1.0-prototype

First prototype of the full release plan (e01–e03). All APIs are provisional. Automated checks pass; user acceptance is pending.

### Bun.serve contexts

- `create({ serve })` runs plain `Bun.serve()` routes, `fetch`, `websocket` and `error` handlers, with Bun's types and the same
  ownership checks, gateway, drain, metrics and WebSocket relay as Elysia contexts ([ADR 0004](specs/adr/0004-bun-serve-contexts.md)).
- `elysia` is an optional peer; a release pins Elysia only when its code imports it.

### Local runtime (e01)

- Selected contexts in separate Bun processes behind one HTTP gateway, with explicit route ownership and an import boundary checker.
- Replicas, resources, background contexts, worker recovery with a restart budget, and drain of response bodies.
- Protobuf gRPC control (status, scale, operations) with idempotent request IDs and durable desired state.
- Health, readiness and Prometheus metrics, trusted-proxy client addresses and JSON logs.
- Rootless, non-root container example with exec-based control.
- WebSocket relay with backpressure, buffer caps, keepalive and lifecycle close codes (Autobahn conformant, compression excluded).

### Releases (e02)

- `monoripper pack`: deterministic, location-independent release archives with shared chunks, bundled dependencies and assets;
  Elysia (when imported) and the SDK are shared with the runtime; boundary violations, unresolved imports and native addons are refused.
- `monoripper registry` and `publish`: content-addressed storage with separate read/write credentials, digest and archive validation,
  safe repeats, size limits and `507` on storage exhaustion.
- Release-mode runtime (`release` instead of `app`): verified read-only cache, offline start from cache, bootstrap for new state only.
- `monoripper deploy`: per-context switch to a digest with candidates ready first, atomic routing switch, drain on the old release,
  rollback by digest, crash replay, capacity for old + new replicas, ownership checks, idempotent CI retries.
- Optional TLS for the control API (`control.tls`, CLI `--ca-file`), so CI can deploy over a private network.
- Example GitHub Actions pipeline that moves one digest from staging to production.

### Cluster (e03)

- `monoripper node`: node agents that run assigned replicas and proxy gateway HTTP and WebSockets over verified TLS with a cluster credential.
- Placement on the node with the fewest replicas among compatible healthy nodes with capacity; heartbeat loss, partition reconnect,
  agent restart and controller restart are reconciled so outdated replicas stop.
- Request envelope (trace id, request id, remaining deadline), `requestContext(request)`, and `services.fetch` for explicit
  cross-context calls with caller identity and allowlisted claims, also across nodes.
- Bounded autoscaling per context (`SetAutoscale`, CLI `autoscale`) on gateway in-flight load with windows, hysteresis, cooldown,
  step limits and capacity admission; manual scaling is rejected while a policy is active.

### Compatibility notes

- State files move to schema 2 on first open. Earlier builds cannot read them.
- `SetAutoscale` now takes a context and policy and returns the policy; it previously returned `UNIMPLEMENTED` only.
- Source-mode types are unchanged; release mode adds `ReleaseRuntimeConfig`, `ReleaseServeOptions` and `loadRuntimeConfig`.
- Monoripper is distributed under the MIT license.
