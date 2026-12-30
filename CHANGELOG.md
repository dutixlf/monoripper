# Changelog

## 1.2.0

Compatible with 1.0.0 and 1.1.0: SDK, configs, CLI, control protocol, saved state and releases keep working unchanged.
[Upgrade from 1.1](docs/upgrading.md#from-11-to-12) has the details.

- `monoripper compile` builds a source-mode app into one executable with the ahead-of-time compiler of Bun 1.5. It needs no Bun and no `node_modules` where it runs, starts about four times
  faster and uses about a third less memory. [Compile to an executable](docs/executable.md) has the numbers and the differences.
- `serve()` in an executable built with `bun compile` or `bun build --compile` stops with `UNSUPPORTED_EXECUTABLE`. Before, each replica was another copy of the program that started
  replicas of its own, until the machine ran out of processes.
- Tested on Bun 1.5.0 as well.

## 1.1.0

Compatible with 1.0.0: SDK, configs, CLI, control protocol, saved state and releases keep working unchanged. New options are off by default; the choice of replica for a request changed for everyone.
[Upgrade from 1.0](docs/upgrading.md#from-10-to-11) has the details.

### Control plane

- `monoripper restart` and `setContext({ restart: true })` replace all replicas of a context with new ones without a gap in service. In source mode the new ones run the code
  that is on disk, so one context can be updated without restarting the runtime. `SetContextRequest` has a new field `restart` (8) in `control.proto`.
- `recovery.unresponsiveMs` kills and replaces a replica whose event loop stays blocked for that long. Before, a replica in an endless loop stayed until someone killed it. Off by default.
- `lifecycle.startConcurrency` lets several replicas start at the same time. The default stays 1.

### Gateway

- A rule in `owns` can set `requestTimeoutMs`, so one slow upload or report no longer needs a longer limit for every route.
- A request goes to the replica with the fewest unanswered requests, in turn among equals. Before, a replica with a blocked event loop got its full share, and clients queued behind it.
  Recent 5xx answers count against a replica, so one that fails at once does not attract the requests of the busy ones.

### Releases

- The SDK has `listReleases()` and `deleteRelease()`, the functions behind `monoripper releases` and `monoripper unpublish`.

## 1.0.0

First stable release. The SDK, config, CLI, control protocol and release format now follow semantic versioning: a breaking change needs a new major version.
[Upgrade from 0.x](docs/upgrading.md) lists what to change. Runs on Bun 1.3.13 and newer, tested on 1.3.13 and 1.4.5; use 1.4.4 or newer in production ([why](docs/limitations.md#platforms)).

### Breaking changes

- `lifecycle.requestTimeoutMs` bounds the time to response headers, not the response body. The body is bounded by the new `lifecycle.streamIdleTimeoutMs`
  (300000, 0 disables it): it is cut when neither the replica sent nor the client took a byte for that long. Server-Sent Events and long downloads now work.
- Drain ends response bodies that are still open shortly before `shutdownTimeoutMs` and then stops the replica cleanly. Before, one open stream caused SIGKILL and `SHUTDOWN_TIMEOUT`.
- `recovery.maxRestarts` no longer ends recovery. Delays double up to the new `recovery.maxBackoffMs` (30000), exhaustion is reported and attempts continue at that delay, and the count resets after
  `recovery.resetAfterMs` (60000) of stable running. `maxRestarts: 0` still disables recovery.
- `autoscale` windows that could never collect enough samples are rejected, and programmatic `serve()` rejects `registry`/`cluster` in source mode and an app without `project`, as config files already did.
- The CLI exits with 2 for an invalid command, options or configuration and with 3 when `--wait` ends before the operation does; both were 1.
  Options are validated before any connection. A wait that ends early still prints the operation and the command that resumes it.
- `monoripper check` prints `{"status","diagnostics"}` on stdout; its text output is on stderr.
- Cached releases need an integrity record. The first start after the upgrade needs the registry or the bootstrap archive once.
- The heartbeat format of node agents changed. Upgrade the controller and all agents together; the controller refuses older agents with 400.

### Security

- The WebSocket relay checks a node's certificate (CA, name, validity) before it sends the cluster credential. Before, it sent it to any TLS server at the advertised address.
  `NODE_TLS_REJECT_UNAUTHORIZED=0` no longer disables checks between nodes.
- On Bun 1.3 a crafted `Host` header could replace the path the gateway routes. Malformed `Host` headers now get 400 `INVALID_HOST`.
- `HTTP_PROXY` no longer receives loopback traffic. With it set, `serve` could not start, and internal credentials went to the proxy. The runtime adds loopback to `NO_PROXY`.
- The control listener checks the credential on the request headers, before it reads a body. It allows 128 connections and 100 concurrent calls per
  connection, closes connections without an authorized call after 10 seconds and idle authorized ones after 5 minutes, and gives a request and its
  response 10 seconds each. At the connection limit, unauthorized connections are closed first.
- The gateway removes all `X-Forwarded-*` headers from untrusted peers, including `X-Forwarded-Server` and `X-Forwarded-SSL`.
- Import checks enforce boundaries even for a context named `shared`.

### Gateway

- A handler slower than 10 seconds no longer gets 502, and values of `requestTimeoutMs` above 30 seconds and above 5 minutes work. Bun's own timeouts applied before.
- A response body that is cut (replica died, silence, drain) no longer looks complete: the client connection closes without the final chunk. On Bun 1.3 this takes up to 4 seconds.
- The gateway and `services.fetch` never send a request twice. On Bun 1.3 a request, POST included, was repeated when its reused connection died, and a `services.fetch` caller could get both response bodies joined.
- More than 256 requests and streams can be open at once.
- A handler that never returns no longer prevents stop hooks and resource cleanup.
- `Content-Length` is kept for responses that arrive whole, and HEAD responses without a length no longer claim 0. Response headers keep their original bytes; some UTF-8 sequences caused 502 or lost their last byte.
- Chunked uploads above `maxRequestBodyBytes` get 413 on Bun 1.3 too. A client that disconnects before the response counts as status 499 in metrics, not 502.
- Conflicting response framing, invalid chunk delimiters and malformed trailers of a replica fail the request instead of ending it normally.
- HTTP/1.0 without `Host` and valid zero-padded ports work.
- `X-Forwarded-For` and `X-Real-IP` entries with a port resolve to the address.
- A stalled WebSocket client gives its connection slot back when its replica dies, instead of at the idle timeout.
- `services.fetch` passes Unicode claim values. Claims over the 4096 byte header limit fail with `INVALID_ARGUMENT` instead of being dropped.
- Repeated `requestContext` reads return the same deadline, and time spent in the calling handler reduces the budget of `services.fetch`. Open response streams and WebSocket handlers can still call after that deadline.
- A `traceparent` with version `ff` or an all-zero parent ID starts a fresh trace.

### Control plane

- Finished operations have bounded retention (last 1000 operator, last 100 autoscaler operations). Before, every change failed with `CAPACITY_EXCEEDED` after 10000 operations, permanently. Existing state files open and are trimmed.
- Contexts no longer wait for each other: a slow deployment or drain of one does not delay recovery, scaling or deployments of another.
- A failed state write no longer needs a restart: crash recovery goes on, `status` and `/-/readyz` name the problem, and changes are accepted again once storage works. `Status` has a new `error` field (9) in `control.proto`.
- A replica that dies between readiness and the routing switch fails the deployment instead of leaving the context short of replicas. A replica that dies during an operation is replaced afterwards.
- Recovery keeps the replicas that start when others cannot. A start that cannot fit `capacity.maxReplicas` fails before launching processes.
- A crash during the first deployment of a new context cannot block the next start. An operation the controller never survives is failed with `REPLAY_LIMIT` after three replays.
  If another context has taken the previous release's routes meanwhile, the switched release stays.
- Startup rejects damaged state files with the reason, instead of leaving a context down without recovery.
- Contexts named like Object properties (for example `constructor`) start and scale normally.
- The autoscaler checks the current policy before each change, discards stale samples after a sampling gap, and waits for `cooldownMs` after a failed change instead of repeating it every interval.
  Long `downWindowMs` values no longer overflow the stack.
- Status, readiness, metrics and autoscaler reads no longer copy the operation history (27 ms to 0.003 ms at 9999 operations).
- Control protobuf strings must be valid UTF-8 and keep a leading byte order mark; field number 0 is rejected. Invalid messages fail with `INTERNAL`.
- The control client opens a new connection after a call got no answer before its deadline, so a dead connection no longer fails every later call.
  It repeats a call once when the server refused it unprocessed, and `close()` lets calls in flight finish. `waitOperation` always ends with `DEADLINE_EXCEEDED` when its time is over.

### Cluster

- Heartbeats no longer wait for a hung one, no longer queue behind 256 open streams, and follow the controller's `heartbeatTimeoutMs`.
  A paused or overloaded controller no longer withdraws all nodes when it resumes.
- Two agents with one id no longer withdraw each other's replicas on every heartbeat: the second gets `409 NODE_ID_IN_USE`.
- A replica whose node was lost or restarted during its start is no longer routed. A replica whose assignment was cancelled is stopped by its agent.
- A node that is full, stopping or cut off from its registry no longer fails a deployment when another node can take the replica, and no longer makes a controller restart fail.
- A stopping agent leaves the cluster before it drains, and a hung registry or a slow remote start no longer blocks shutdown.
- The agent limits the time to response headers only and no longer cuts established streams or requests that are silent for longer than a minute.
- WebSockets of a node that went silent, or of a remote replica that died, no longer keep their `maxConnections` slots while the client is stalled.
- A remote start that takes longer than 60 s, for example because of a slow release download, is no longer cut and reported as `NODE_UNREACHABLE`.
- `services.fetch` across nodes keeps `content-encoding` and the body consistent; compressed responses failed to decode.
- Heartbeats, assignments and stop requests are validated and limited to 1 MiB. A malformed heartbeat could break placement for all contexts.

### Releases, registry and CLI

- The release cache of runtimes and node agents is bounded: unused releases beyond the 5 most recently used are deleted, with leftovers of interrupted extractions.
- A truncated, modified or incomplete cached release is downloaded again instead of failing every start.
- `monoripper releases` and `monoripper unpublish` list and delete published releases (`GET .../releases`, `DELETE .../releases/{digest}`).
- Publishing a digest again checks the supplied bytes and repairs a damaged stored copy.
- Downloads fail with `REGISTRY_TIMEOUT` after 30 s without data, and shutdown cancels them.
- A release runs on the Bun version that built it or a newer one of the same major version. Before, a Bun upgrade stopped a runtime with deployed releases.
- `pack` no longer writes the builder's absolute paths (`__dirname`, `__filename`, `require.resolve`) or `NODE_ENV` into releases, so digests match across machines.
  An interrupted `pack` removes its temporary files; `pack()` accepts a `signal`.
- The import check follows `module.require`, `import.meta.require`, JavaScript behind `.d.ts` files and nested `tsconfig.json` files, and accepts assets behind aliases and in packages.
- Archives with content after the end marker are rejected.
- Published type declarations work with `moduleResolution: NodeNext`.
- `monoripper --version` and `monoripper <command> --help`. Malformed project, environment and context names are rejected before connecting.

### Logs and metrics

- The reason why a context does not start is visible after startup: failed recoveries (`recovery_failed`), operations (`operation_failed`) and starts on node agents (`worker_start_failed`) log the error message.
  The first two also pass it to `onDiagnostic`. Before, only a code remained.
- `logging.format: 'text'` prints runtime errors, such as crashed replicas and scheduled restarts, to stderr. Before, they were logged only as JSON.
- With `logging.format: 'json'`, a closed output pipe no longer ends the runtime, and a stalled one costs at most 8 MiB; dropped lines are counted. A rejecting async `onDiagnostic` no longer ends the runtime.
- New metric `monoripper_http_bodies_cut_total{context,reason}`.
- Metric scrapes reject malformed values and labels, keep quoted label text such as `",context="`, and accept every value and spacing that Prometheus reads.

### Documentation

- The README is a short introduction; the reference moved to [docs/](docs/README.md).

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
