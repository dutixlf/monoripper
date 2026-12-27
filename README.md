# Monoripper

Run selected application contexts — plain `Bun.serve()` handlers or Elysia apps — in separate Bun processes through one HTTP gateway.

**Status: prototype `0.2.0-prototype`, not production-ready. Install with `bun add monoripper@prototype`.**
Selected contexts, background contexts, replicas, resource lifecycles, linting, local config, gRPC scale/status, worker recovery,
persistent desired state, health/readiness, Prometheus metrics, trusted-proxy client addresses, JSON logs, and relayed WebSockets are implemented,
as are immutable releases with a private registry, deploy/rollback of selected contexts, node agents on other machines,
request context with explicit cross-context calls, and bounded autoscaling. See [CHANGELOG.md](CHANGELOG.md).

## Requirements

Verified environment: Linux, Bun **1.3.13** and **1.4.5**, optionally Elysia **1.4.30**.
With Nix, `nix develop` provides the pinned Bun, bun2nix, and Python. The flake pins nixpkgs `nixos-26.05` and fails evaluation if its Bun differs from `.bun-version`.
The package has no runtime dependencies. Both peers are optional:
`elysia` is an exact peer dependency: install it only for Elysia contexts, so the application and the runtime share one Elysia copy.
`typescript` (tested with 5.9.3) is needed only by `check` and `pack`; add it as a devDependency where you build releases.
Without Elysia, keep `skipLibCheck: true` (the `bun init` default); the SDK declarations reference Elysia's types.
Install project dependencies with Bun, not npm.

## Quick start from this repository

```sh
bun install --frozen-lockfile
bun src/cli.ts check --app examples/local/app.ts
bun src/cli.ts serve --config examples/local/monoripper.config.ts
```

Open `http://127.0.0.1:3000/api/user/status`.
The response contains `context: user` and the PID of a separate process.
`/api/billing/status` returns 503 because the context is known but not running.
SIGINT/SIGTERM stops the gateway, contexts, and resources.

## Application API

In an installed local package, import from `monoripper`. The repository example uses paths to `src`.

```ts
import { defineApp, defineContext, monoripper } from 'monoripper'

// monoripper.app.ts contains declarations only, without imports of context modules.
export const app = defineApp({
  project: 'shop',
  contexts: {
    user: {
      entry: './contexts/user.ts',
      owns: [{ method: '*', path: '/api/user/*' }],
    },
  },
})

// contexts/user.ts is a separate file with a default export. `serve` takes what you would pass to Bun.serve().
export default defineContext({
  create: ({ serve }) => serve({
    routes: { '/api/user/status': { GET: () => Response.json({ pid: process.pid }) } },
  }),
})

// CLI alternative: import app from the manifest and start the runtime programmatically.
const runtime = await monoripper.serve({
  app,
  root: import.meta.dir, // Manifest directory, not the context module directory.
  initial: { user: { replicas: 1 } },
  http: { host: '127.0.0.1', port: 3000 },
})
// ...
await runtime.stop()
```

The three snippets belong to separate files. The complete runnable example (Elysia) is in `examples/local/`.

The context factory returns either the result of `serve(options)` or the supplied Elysia `app`:

- **Bun.serve.** `serve()` accepts `routes`, `fetch`, `websocket` and `error` with Bun's own types, so `request.params` and `ws.data` infer as with `Bun.serve()`.
  Monoripper owns the listener: host, port, TLS, `development`, body and WebSocket limits are refused or overridden. Do not call `Bun.serve()` yourself.
  Every route path and method must fit `owns`; a bare handler or static `Response` serves all methods, so it needs a `*` rule. HTML imports are not supported.
  `fetch` handles requests no route matches; the gateway forwards only owned paths, but `fetch` itself is not checked. Without `fetch`, unmatched requests get 404.
  An `error` handler that returns a Response handles the error; otherwise the runtime reports it and answers 500. Use `stop()` for cleanup.
- **Elysia.** Return the supplied `app`; use `app.use(plugin)` for existing routers. Reading `app` needs the `elysia` package.
  Do not call `.listen()` inside a context. The adapter awaits async `onStart`/`onStop` hooks.

Resources close in reverse order after the server stops.
The worker cleans up after startup failure, a stop signal, or loss of its parent IPC connection.
Programmatic `serve` accepts an optional `startupSignal` to cancel initialization. After it resolves, use `Runtime.stop()`.
The CLI handles SIGTERM/SIGINT during worker startup as well as normal service. Cleanup failures remain errors.

## Local configuration

```ts
import { defineConfig } from 'monoripper'

export default defineConfig({
  app: './monoripper.app.ts',
  initial: { user: { replicas: 2 } },
  http: { host: '127.0.0.1', port: 3000, maxRequestBodyBytes: 1048576 },
  lifecycle: { startupTimeoutMs: 15000, shutdownTimeoutMs: 10000, requestTimeoutMs: 30000, streamIdleTimeoutMs: 300000 },
})
```

- Select the file explicitly with `serve --config <file>`. Each installation can have its own file.
- Priority: defaults → selected config → explicit `--host`/`--port` options.
- `app` resolves relative to the config. Entries and resources resolve relative to the application manifest.
- `http`, `lifecycle`, `recovery`, `control`, `admin`, `logging`, and `env` merge by field. `initial` is replaced as a whole.
- Config `dataDir` resolves relative to the config file. With programmatic serve, it resolves relative to root.
- Supply secrets through the environment or a local config file excluded from the release.
- Config is trusted executable TypeScript/JavaScript, not a sandbox. Configuration discovery and hot reload are not supported.
- `admin`, `logging`, and `http.trustedProxies` are described under [Health, metrics, client address, and logs](#health-metrics-client-address-and-logs).
- `http.websocket` is described under [WebSocket and streaming](#websocket-and-streaming).
- Unknown options are rejected rather than silently ignored.
- Release mode replaces `app` with `release`; see [Releases and deployment](#releases-and-deployment).
  `loadConfig` loads source-mode configs; `loadRuntimeConfig` loads either kind.

## gRPC and persistent state

Complete config: `examples/local/monoripper.control.config.ts`.
The server and CLI environments need the same 32–512 printable ASCII secret without whitespace. Do not commit it.

```sh
# Generate a credential in your private environment. The server and CLI must use the same value.
export MONORIPPER_CONTROL_TOKEN="$(bun -e 'console.log(crypto.randomUUID()+crypto.randomUUID())')"
bun src/cli.ts serve --config examples/local/monoripper.control.config.ts

# In another terminal with the same credential:
bun src/cli.ts status --controller 127.0.0.1:50051 --project example
bun src/cli.ts scale --controller 127.0.0.1:50051 --project example --context user --replicas 3 --wait
bun src/cli.ts scale --controller 127.0.0.1:50051 --project example --context user --replicas 0 --wait
```

`--environment` defaults to development. `--token-env` defaults to MONORIPPER_CONTROL_TOKEN.
`scale` reads the revision from status. `--expected-revision` sets it explicitly.
The CLI prints requestId and expectedRevision to stderr before the request. For safe retries, repeat `--request-id` with its original `--expected-revision`.
Repeating the same ID/payload returns the same operation. Changed payloads with the same ID are rejected.
`operation --id <id> --wait` resumes waiting. Client timeouts do not cancel accepted operations.
CLI results are JSON on stdout; diagnostics go to stderr. Exit codes: 0 success, 1 failure (including a failed operation), 2 invalid command, options or configuration,
3 accepted but unfinished: `--wait` timed out or lost the controller, and stderr has the command that resumes waiting. `monoripper <command> --help` lists the options. GetStatus/GetOperation and SetContext are defined in `src/control.proto`, also delivered in dist.
The control API is standard unary gRPC (protobuf over HTTP/2) on Bun's `node:http2`, so any gRPC client can use that file. Messages are limited to 1 MiB; compression is not supported.
The listener reads the credential before the request body, allows 128 connections with 100 concurrent calls each, and closes connections without an authorized call after 10 seconds.
Idle connections close after 5 minutes; standard gRPC clients reconnect on the next call. A request must arrive, and its response must be read, within 10 seconds each.

SDK: `await connectControl({address, token, project, environment})`, then getStatus/setContext/getOperation/waitOperation, and always close.
Programmatic Runtime exposes the same methods without network transport. `status()` still returns workers.
Without `control.tls` the control API permits loopback only (127.0.0.1 or ::1); remote plaintext bind is prohibited.
With `control: { host, port, tokenEnv, tls: { certFile, keyFile } }` it binds any host, and clients pass `--ca-file <pem>` (SDK: `tls: { ca }`).
One credential provides administrative access to one configured project/environment. Separate roles are not implemented yet.
The admin credential is not persisted in state. Workers receive an empty value, not the secret.

`dataDir` enables persistence. With control, the default is `.monoripper/<project>/<environment>` relative to the application root.
Without control/dataDir, the runtime stays ephemeral. User config is not rewritten. Initial applies only to new state.
Each node needs its own directory on a local filesystem, not shared/NFS state. Persistence currently requires Linux/glibc and Bun FFI, verified on NixOS.
Kernel flock permits one writer and releases after a crash. PID/ready flags are not persisted as truth.
Snapshots use fsync + atomic rename + directory fsync. Corrupt state or changed context sets require explicit recovery/migration, not a silent reset.
If a state write fails (full disk, I/O error), the change is rejected and further changes return `STATE_UNAVAILABLE`. Running replicas keep serving and crashed ones are still replaced.
`status` shows `healthy: false` with error `STATE_WRITE_FAILED`, and `/-/readyz` returns 503 with `storage: "unavailable"`. The runtime retries the write every 5 seconds; once it succeeds, changes are accepted again and interrupted operations continue.

State keeps the last 1000 finished operator operations and, separately, the last 100 finished autoscaler operations. Active operations are never dropped. Larger state files from older versions are trimmed when opened.
This is the idempotency window: within it, repeating a request ID returns the original operation. After it, `GetOperation` returns `NOT_FOUND` and the ID counts as new. An old `scale` retry then fails with a revision conflict,
but a `deploy` retry that re-reads the revision deploys again, so do not retry a deployment more than 1000 operations later.
Revisions are uint32. At the limit, changes return `CAPACITY_EXCEEDED` and replicas keep running; continue with a new `dataDir`.

Operations of one context run one at a time. Different contexts deploy, drain, scale and recover independently.
An operation interrupted by a controller crash is applied again at the next start. If the controller stops during three such replays in a row, the next start fails the operation with `REPLAY_LIMIT` and rolls it back like any other failed operation.
If another context has already taken the previous release's routes after a switch, the failed replay keeps the switched release and reports why it could not roll back.

Back up the stopped runtime's data directory before upgrading. Both 0.1.0-prototype and 0.2.0-prototype use state schema 2,
but neither reads the new `replays` field on an interrupted replay. Let operations finish before downgrading. A downgrade does not restore trimmed history.

Crashed replicas are replaced automatically. Defaults: `recovery: { maxRestarts: 3, backoffMs: 100, maxBackoffMs: 30000, resetAfterMs: 60000 }`, counted per context:

- The first attempt starts after `backoffMs`. Each further attempt doubles the delay, up to `maxBackoffMs` (default: 30000, or `backoffMs` if that is larger). One attempt tries every missing replica and keeps those that start.
- After `maxRestarts` attempts the budget is exhausted: status shows `RESTART_BUDGET_EXHAUSTED`, and attempts continue every `maxBackoffMs`. A context whose dependency returns comes back without an operator.
- When all desired replicas are ready for `resetAfterMs` without another exit, the count returns to 0. An operator operation, a newly connected node or a controller restart also resets it.
- `maxRestarts: 0` disables automatic recovery. Missing replicas then stay down, with `RESTART_BUDGET_EXHAUSTED` in status, until an operator operation or a restart.

Desired count does not silently decrease.
Scale-down first removes replicas from routing, lets requests and response bodies finish, and closes resources.
Bodies still open after `shutdownTimeoutMs` minus a reserve (half of it, at most 2 s) are ended by the gateway, so an endless stream costs neither the
replica its cleanup nor the operation its success. A request that has no response headers at the deadline forcibly terminates the process and records an operation error.
Failed growth preserves old replicas and rolls back desired count. Failed disable cleanup does not re-enable the context.
Controller crashes can interrupt ingress. Long jobs/exactly-once are not guaranteed. Workers enforce their own cleanup limit after parent loss.
Cold startup remains fail-fast. If a saved context cannot start, control is not listening yet. Repair the dependency/state first, then restart the runtime.

## Routes and resources

Each method/path has one owner. `owns` supports exact paths and a trailing `/*`.
The `/api/user/*` prefix includes `/api/user` and its descendants, but not `/api/user-old`.
Cover HEAD/OPTIONS explicitly or use method `*`. Context ownership cannot overlap. WebSocket upgrades match as `GET`.
An unknown path returns 404. A known context without a live replica returns 503.

For a resource, declare its entry and allowed contexts in `app.resources`. Then list its name in `context.resources`.
A resource module exports `defineResource({ start, stop })` as its default.
`start({env, context})` returns the resource. `stop(value)` releases it.
The factory provides `resources.get<T>(name)`. Each replica creates its own resource instance, not one instance per cluster.
For a lifecycle example, see `tests/fixtures/local/resource.ts`.

## Boundary checks

`check --app <manifest>` analyzes imports, re-exports, tsconfig aliases, require calls, and literal dynamic imports without executing contexts.
Shared modules do not import contexts. Contexts do not import each other.
For context directories, the entry directory defines the boundary. When entry files share a directory, the default boundary is the entry itself.
For explicit boundaries, set `context.root` and keep each context implementation in a separate directory.
Every module resolves with its nearest `tsconfig.json`, as in Bun, unless `app.tsconfig` names one for all.
Computed dynamic imports are rejected. External npm dependencies are not analyzed as application code.
The check is not a sandbox or a replacement for typecheck. Programmatic `serve` does not run it automatically. Include `check` in CI.

## HTTP and errors

Elysia middleware, validation, status, query, cookies, redirects, and compressed bytes are preserved.
The gateway does not follow redirects or retry requests after upstream errors.
External clients cannot supply internal headers or hop-by-hop headers.
Workers listen on loopback and also require a random internal credential.
Upstream failures before response headers return a safe 502/504. The gateway never sends a request to a replica twice.
If the gateway detects an invalid upload length before a response, it returns 400 INVALID_REQUEST_BODY.

- `lifecycle.requestTimeoutMs` (default 30000) bounds the time from the request to the response headers, then 504. It includes a request body the handler waits for,
  so a client that sends slowly cannot hold a replica longer. Raise it for large uploads over slow links. No other timeout applies before the headers.
- `lifecycle.streamIdleTimeoutMs` (default 300000, 0 disables it) bounds silence of the response body: it is cut when, for that long, the replica sent no byte
  and the client took none. There is no limit on the total length. A slow client that keeps reading is not cut; one that stops reading is.
  Server-Sent Events should send a comment line more often than this and than the idle timeout of any proxy in front.
- A body that ends early (replica died, silence, drain) never ends like a complete one: the client connection closes without the final chunk.
  `monoripper_http_bodies_cut_total{context,reason}` counts them; `reason` is `client`, `upstream_lost`, `idle` or `going_away`.
- A client connection without a request in progress closes after 30 s.
- On Bun 1.3 two things are weaker, because of Bun's HTTP server: a cut connection closes up to 4 s late, and a body is read
  from the replica at full speed whatever the client reads. A slow client then costs the gateway the unread part of the body in memory, and a client that stopped reading is not noticed.

Unhandled exceptions return a safe 500. Application error handlers are preserved.
For detailed errors, supply an `onDiagnostic(event)` callback to programmatic `serve`.
This callback is for operators. Application messages can contain sensitive data. Filter them before storage.

## WebSocket and streaming

A context serves WebSockets with `server.upgrade()` and a `websocket` handler passed to `serve()`, or with plain Elysia `.ws()`. Clients connect to the normal public port; the gateway relays each socket to one replica.

```ts
// monoripper.app.ts: the upgrade request is a GET, so a GET (or *) rule must own the path.
live: { entry: './contexts/live.ts', owns: [{ method: 'GET', path: '/api/live/*' }] },

// contexts/live.ts: a typed Elysia plugin keeps .ws() inference; mount it on the provided app.
const live = new Elysia().ws('/api/live/updates', {
  open(ws) { ws.subscribe('servers'); ws.send({ type: 'hello' }) },
  message(ws, message) { ws.send(message) },
})
export default defineContext({ create: ({ app }) => app.use(live) })
```

```ts
// The same with Bun.serve options.
export default defineContext({
  create: ({ serve }) => serve({
    fetch: (request, server) => server.upgrade(request, { data: { joined: Date.now() } }) ? undefined : new Response('Upgrade required', { status: 426 }),
    websocket: { data: {} as { joined: number }, message(ws, message) { ws.send(message) } },
  }),
})
```

The runnable version is [examples/websocket](examples/websocket/README.md). The worker passes Monoripper's limits to its own Bun server; do not call `.listen()` or `Bun.serve()`.

```ts
// Defaults. maxBufferedBytes defaults to 4 × maxMessageBytes and must be at least maxMessageBytes.
http: { websocket: { maxMessageBytes: 1048576, maxConnections: 1024, idleTimeoutSeconds: 120, maxBufferedBytes: 4194304 } }
```

- Handshake: the gateway chooses a ready replica round-robin like HTTP and opens the replica socket before it accepts the client.
  Path, query, `Sec-WebSocket-Protocol`, cookies, authorization and other end-to-end headers are forwarded.
  Hop-by-hop headers, the client's `Sec-WebSocket-Key`/`-Extensions`, `x-monoripper-*` and untrusted forwarding headers are removed, as for HTTP.
  `requestClientAddress(ws.data.request)` and the internal credential work as for HTTP. Headers from the replica's 101 response, such as `Set-Cookie`, reach the client.
- The replica chooses the subprotocol (Elysia `upgrade` can set `sec-websocket-protocol`). If it sets none, Bun selects the first offered value, as a direct Bun server would.
- A refused handshake (for example `beforeHandle` returning 401) returns the replica's status, headers and a body up to 64 KiB without upgrading.
  Transport failure returns 502 and a handshake slower than `lifecycle.requestTimeoutMs` returns 504. The request timeout covers the handshake only.
- Unowned paths return 404 and non-WebSocket upgrades (such as `h2c`) return 501. Malformed WebSocket handshakes return 400 `INVALID_UPGRADE`; more than `maxConnections` relayed or pending sockets return 503 `WEBSOCKET_LIMIT`.
- Text and binary messages, close codes and close reasons pass both ways. Compression is not negotiated.
  A replica message above `maxMessageBytes` closes the socket with 1009. A client message above it closes with 1009 up to 2 × `maxMessageBytes`;
  beyond that Bun drops the client connection (1006, or 1009 from Bun 1.4.4) before the relay sees the message. Both count as `message_too_big`. `maxRequestBodyBytes` applies to HTTP bodies only.
- Backpressure: when the client is slow, the relay stops reading from the replica until the client socket drains.
  Before Bun 1.4.0 data keeps arriving after that, so a fast replica overflows the relay and the socket closes with 1013; from 1.4.0 the replica waits.
  Every place data can pile up is capped at `maxBufferedBytes`: the gateway's client buffer, the relay's queues in both directions (client data, pings and pongs), and the replica's own send buffer.
  When the gateway closes a socket, it stops honouring client backpressure and keeps reading the replica, so drain and shutdown do not wait on slow clients.
  A socket that exceeds it closes with 1013 (try again later) instead of growing or dropping messages, so the worst case is about 3 × `maxBufferedBytes` per socket plus kernel socket buffers.
  Budget memory as `maxConnections × maxBufferedBytes × 3`.
- Keepalive: the gateway pings idle clients and the relay pings its replica. A peer that stays silent for `idleTimeoutSeconds` (1–960) is closed; a silent replica counts as lost (1012).
- Lifecycle: scale-down/drain and runtime shutdown close the affected sockets with 1001 (going away) and wait for them within `shutdownTimeoutMs`. A replica that exits closes its sockets with 1012 (service restart); an invalid frame from the replica closes with 1011. Clients should reconnect on 1001, 1011, 1012 and 1013.
- Containment: an internal relay error closes only the affected socket with 1011 (`reason="internal_error"`); it never reaches the gateway process or other traffic.
- `ws.publish()` reaches subscribers of the same replica only. With several replicas, deliver change events to each replica (for example a database notification in a resource) and publish locally.

The replica-side client passes the [Autobahn TestSuite](https://github.com/crossbario/autobahn-testsuite) (301 cases, compression excluded): `nix shell nixpkgs#podman -c bun run test:autobahn` (opt-in, needs rootless Podman, pinned image digest).
`tests/compat/bun-websocket.test.ts` and `bun-http.test.ts` hold canaries for the Bun behaviour that Monoripper works around, with the release that changed it; a failing canary after a Bun upgrade names the workaround to revisit.

Streaming HTTP responses, including Server-Sent Events, pass through as they are produced. See [HTTP and errors](#http-and-errors) for their limits. A drain ends streams that stay open, so clients must reconnect.

## Checks and build

```sh
bun run typecheck
bun test tests
bun run build
bun dist/cli.js --help
bun run test:package
bun run test:landing
python3 scripts/check-specs.py
nix shell nixpkgs#podman -c bun run test:container   # opt-in, rootless Podman
bun run test:soak --minutes 10                       # opt-in: load, worker and controller kills, scaling, leak checks
bun run test:soak --minutes 10 --cluster             # the same with node agents, deployments and agent kills
```

Release, registry, deploy, multi-node and autoscaling suites are part of `bun test tests`. The registry full-disk test needs `bash`.

Tests run real processes, protobuf gRPC, SIGKILL/replay, HTTP body drain, and temporary PostgreSQL 18.
The PostgreSQL compatibility test requires a non-root user. The native postinstall for `@embedded-postgres/linux-x64` is explicitly allowed in package.json.
Other platforms are unverified. They can require permission for the corresponding native package.
Control tests exercise real SetContext/GetStatus/GetOperation/SetAutoscale.
After build, create a local npm archive with `bun pm pack --ignore-scripts --destination /tmp/monoripper-package`.
This command publishes nothing. Monoripper is distributed under the MIT license (see `LICENSE`).

### Nix

```sh
nix flake check                     # typecheck, full test suite (sandboxed embedded PostgreSQL), specs, bun.nix freshness, CLI
nix build .#tarball                 # result/monoripper.tgz: the same npm archive as `bun pm pack`
nix run . -- status --controller 127.0.0.1:50051 --project example
```

After changing dependencies, run `bun install` and then `bun run nix:lock` to regenerate `bun.nix`; the check rejects a stale file.
Consumers that build with Nix take this flake as an input and install `packages.<system>.tarball` as a tarball dependency (`"monoripper": "file:<path>/monoripper.tgz"`) until the package is published.

### Land a verified branch on main

Only after user authorization, from a clean feature branch:

```sh
bash scripts/land-branch.sh feat/local-control
```

The workflow runs typecheck, tests, package smoke, specs checks, its own Git regression tests, and a secret scan.
The scan (`scripts/check-secrets.sh`) needs [gitleaks](https://github.com/gitleaks/gitleaks) and covers the whole history and commit messages; without gitleaks nothing is pushed.
It then performs only a fast-forward and a normal atomic push of the verified commit to `main` and the source branch.
The first push without an existing `origin/main` is supported. History and the feature branch are preserved.
No force push, reset, or Git-guard disablement is used. Origin fetch/push URLs must match.
If push fails, the workflow does not roll back history. Resolve the cause, return to the feature branch, and retry.
This transfers source, not npm publication or application deployment. The workflow does not configure CI.

## Releases and deployment

A release is one immutable archive of the whole app, addressed by the `sha256` of its bytes. Contexts update independently.

```sh
monoripper pack --app ./monoripper.app.ts --out release.tar.gz --label 1.4.0      # runs check first
monoripper publish release.tar.gz --registry https://registry.internal/ --output release.json   # MONORIPPER_REGISTRY_TOKEN
monoripper deploy --controller controller.internal:50051 --ca-file ca.pem --project shop --environment staging \
  --release release.json --contexts user,billing --request-id "$CI_RUN" --wait
monoripper operation --controller ... --project shop --id <operationId> --wait   # resume after a lost connection
```

- **pack** bundles every context and resource entry with shared chunks and npm dependencies into a deterministic ustar+gzip archive:
  `manifest.json`, `entries/`, `chunks/`, `assets/` (files imported with `with { type: 'file' }`). `elysia` and `monoripper` stay external
  and resolve to the runtime's copies. Other unresolved imports and native addons are rejected. `.env` files and environment values, `NODE_ENV` included, are never inlined.
  The digest does not depend on where the checkout lives or on the builder's environment. JSX uses the production runtime. `__dirname` and `__filename` name the extracted file.
  Files named only by `new Worker(new URL(...))`, `createRequire()`, `import.meta.require()` or `require.resolve()` are not bundled. The manifest records the Bun version of the build, the release ABI, platform and architecture, plus Elysia when the code imports it.
  Runtimes and node agents accept the same or a newer Bun of the same major version; everything else must match exactly. Upgrade Bun on runtimes before the machine that builds releases.
- **registry** (`monoripper registry --config`, [example](examples/releases/registry.config.ts)) stores releases per project with separate
  read (runtime) and write (CI) credentials. Uploads must match their digest and be a valid release of that project; repeats are safe;
  a full disk returns 507. Without `http.tls` it binds loopback only. Publishing a digest again repairs a damaged stored copy.
  The registry never deletes a release by itself, because it cannot know which environments still use it. `monoripper releases --registry <url> --project shop`
  lists them (read credential); `monoripper unpublish --registry <url> --project shop --release <release.json|sha256:...>` deletes one (write credential).
  First check `release`, `servingRelease` and `lastGoodRelease` in `status` of every environment: a node without a cached copy cannot start a deleted release.
- **Release mode**: `defineConfig({ release, registry, initial, ... })` instead of `app`. `release` is an archive, a `release.json`, or `<project>@sha256:<hex>`,
  and applies to new state only. Releases are verified, extracted read-only under `<dataDir>/releases`, and start offline once cached.
  Every file is checked against its recorded hash when a process first uses a release; a damaged copy is downloaded again.
  After each deployment and at startup the runtime deletes cached releases, except those that are desired, serving, last-good, part of an active operation or used by a worker,
  and the 5 most recently used others. Node agents do the same for their workers. An older release is downloaded again when it is deployed.
  A download fails after 30 s without data or 5 minutes in total.
  Each context runs in `<dataDir>/work/<context>`. Release mode always persists state (default `.monoripper/<project>/<environment>`).
- **deploy** sends `SetContext` with a digest (and optional `replicas`, default: unchanged). The runtime fetches it from its configured registry,
  checks ownership against every other serving context, starts the new replicas, then switches routing and replicas at once.
  Old replicas drain: running requests finish on the old release. Failures before the switch keep the old release; after a crash the durable
  operation replays. Old and new replicas must fit `capacity.maxReplicas` together, otherwise `CAPACITY_EXCEEDED`.
  Status shows `release`, `servingRelease` and `lastGoodRelease` per context; operations show `step` (`preparing`, `starting`, `switching`, `draining`).
- **Rollback** is a deploy of a retained digest. A release may add a context; deleting contexts is not supported.
- One operation per context; partial success exits nonzero. Reusing `--request-id` returns the original operations.

Walkthrough: [examples/releases](examples/releases/README.md). CI example: [examples/releases/ci.yml](examples/releases/ci.yml).

## Multiple nodes

`monoripper node --config` ([example](examples/cluster/node.config.ts)) runs an agent on another machine. The release-mode runtime opens
`cluster: { host, port, tls, caFile, tokenEnv, heartbeatTimeoutMs }` for agents; both sides verify each other's certificate against the private CA
and present the shared cluster credential. Agents report capacity and compatibility in heartbeats, download assigned digests from their registry,
and proxy authenticated gateway traffic (HTTP and WebSockets) to their loopback workers.

- Placement picks the node with the fewest replicas among this process (`capacity.maxReplicas`, 0 for gateway-only) and healthy, compatible agents with a free slot.
  A node that is unreachable, untrusted, full, stopping or cut off from its registry is skipped for one `heartbeatTimeoutMs`, and the next one is tried.
  No suitable node: `CAPACITY_EXCEEDED`. Replicas a previous controller left on a node use its slots until the agent has stopped them.
- Missing heartbeats withdraw a node's replicas and recovery places replacements. A reconnecting agent stops replicas the controller replaced,
  and a restarted controller stops every replica it did not assign. Withdrawal does not prove a process stopped, so during partitions a context can
  briefly run more processes than desired.
  Withdrawal closes the node's WebSockets with 1012, or 1001 if the agent leaves by itself. Responses that already started go on while the connection works.
- An agent sends a heartbeat every `heartbeatMs` (default 1000), but at least four per controller `heartbeatTimeoutMs` (default 5000). A heartbeat
  without an answer does not hold back the next one. Time in which the controller process itself did not run does not count as silence of its nodes.
  While the controller is unreachable, agents keep their replicas running and keep trying.
- Node ids are unique. An agent that restarts at the same `advertise` address takes its id over at once. While an agent is alive, another one with
  the same id and a different address gets `409 NODE_ID_IN_USE` and stops its replicas; it can join after the first one left or timed out.
- SIGTERM: the agent first leaves the cluster, so new requests go to other nodes, then lets running requests finish within `shutdownTimeoutMs`.
  After SIGKILL of an agent its workers notice the lost parent and exit within `shutdownTimeoutMs`, unless their event loop is blocked.
- Certificates are read at startup and checked for CA, name and validity on every connection; `NODE_TLS_REJECT_UNAUTHORIZED=0` does not turn this off.
  To rotate a certificate, replace the files and restart the process. To change the CA, first put the old and the new CA into every `caFile` (a PEM file
  may hold several) and restart, then replace the certificates and restart, then remove the old CA. Restart agents one at a time: replicas move to
  the other nodes if those have room. An expired certificate shows as `controller_unavailable` in the agent's log and as an unhealthy node in `status`.
- `status` lists `nodes`, and workers carry `node`. A node that was silent for 24 hours is dropped from the list. There is still one controller and one ingress.

Walkthrough: [examples/cluster](examples/cluster/README.md).

## Request context and cross-context calls

The gateway adds an envelope to every request: a trace id (from a valid W3C `traceparent`, otherwise new), a request id and the remaining deadline.
Clients cannot supply any `x-monoripper-*` header. A context reads it with `requestContext(request)` → `{ traceId, requestId, deadline, caller?, claims }`.

```ts
import { defineContext, requestContext, services } from 'monoripper'

export default defineContext({
  create: ({ app }) => app.get('/api/orders/:id', async ({ request, params }) => {
    const user = await authenticate(request) // business auth stays in the context
    const invoice = await services.fetch(`/api/billing/invoices/${params.id}`, { request, claims: { sub: user.id } })
    return { order: params.id, invoice: await invoice.json() }
  }),
})
```

`services.fetch` goes through the gateway with the caller's trace and remaining deadline, routes by ownership (unknown paths 404),
sets `caller` to the calling context. The deadline covers the response headers; the body may take longer. Calls from a response stream that is still open after the deadline, and from WebSocket handlers, get the full `requestTimeoutMs`.
It passes only claim names listed in `services: { claims: ['sub', 'tenant'] }`. It works across nodes.
Claims over 4096 bytes as JSON fail with `INVALID_ARGUMENT`; each non-ASCII UTF-16 unit counts as 6 bytes. Claims are only as trustworthy as the calling context's authentication.

## Autoscaling

```sh
monoripper autoscale --controller ... --project shop --context user --min 1 --max 6 --target-in-flight 8
monoripper autoscale --controller ... --project shop --context user --disable
```

The autoscaler samples the gateway's in-flight requests per context every `autoscale.intervalMs`. It scales up to
`ceil(average / targetInFlight)` over `upWindowMs`, and down only when the peak over the longer `downWindowMs` fits fewer replicas.
Changes wait for `cooldownMs` (also after a scaling operation failed), move at most `maxStep`, stay within min/max and the capacity of connected nodes, and hold on stale data or active operations.
Defaults: `{ intervalMs: 1000, upWindowMs: 10000, downWindowMs: 60000, cooldownMs: 30000, maxStep: 2 }`. `intervalMs <= upWindowMs <= downWindowMs` and `downWindowMs >= 2 × intervalMs` are required.
While a policy exists, manual scaling returns `AUTOSCALE_ACTIVE`; deployments keep the count. Policies persist; `min` is at least 1.

## Container example

See [examples/container/README.md](examples/container/README.md) for the pinned non-root Debian/glibc image and rootless Podman commands.
Only HTTP is published. Administrative CLI commands run through `podman exec` and read a mounted secret.
The example supports read-only root, a persistent state volume, bounded resources and graceful SIGTERM, including blocked worker startup.

```sh
bun run test:container
```

This opt-in suite requires real rootless Podman. It checks boundaries, scale/recovery, recreation, hard kill and response drain.
It does not silently skip when the engine is unavailable. The example image runs a source app; a release-mode container takes `release` plus a mounted registry credential instead.

## Elysia examples and embedded PostgreSQL

```sh
bun run test:elysia
bun run test:elysia:postgres
```

Both commands use [self-contained Elysia examples](examples/elysia/README.md). No external checkouts or extra dependency installations are required.
The database-free check runs pagination, validation and error responses in two isolated replicas.

The PostgreSQL check:

1. Starts `embedded-postgres` 18 on a random loopback port with a new database and generated credentials.
2. Applies `examples/elysia/migration.sql` and runs the full example in two processes.
3. Verifies authenticated CRUD, unauthorized writes, cross-replica reads, duplicate 409, validation 422 and soft deletion.
4. Runs tags as a selected context, scales from 1→3 over gRPC, kills a worker, checks recovery, restarts the controller and verifies saved counts.
5. Disables tags to get 503 and proves that the disabled reports context was not imported.
6. Checks stored rows, stops workers/PostgreSQL and removes temporary database and controller state.

**One test PostgreSQL server serves all replicas.** Each worker owns a connection pool, not a database server.
`embedded-postgres` is a dev dependency, not part of the production runtime. `test:package` verifies its absence from the npm consumer.
The fixture does not use an external `DATABASE_URL`, an existing data directory or production services.
The PostgreSQL command requires a non-root user and the native dependency described under Checks and build.

## Background contexts

Declare `owns: []` for work without ingress, such as pollers and scheduled jobs. Registering any route in such a context fails startup.
`create` receives `signal`, which aborts when the replica starts stopping. Start loops in `onStart` without awaiting them, end them on `signal`, and await their completion in `onStop`.
Replicas are independent processes: a job that must run once needs `replicas: 1` and, across several runtimes, an external lock such as a database advisory lock.

## Health, metrics, client address, and logs

```ts
export default defineConfig({
  app: './monoripper.app.ts',
  initial: { api: { replicas: 2 }, jobs: { replicas: 1 } },
  http: { host: '0.0.0.0', port: 3000, trustedProxies: ['10.42.0.0/16'] },
  admin: { host: '0.0.0.0', port: 9090 },
  logging: { format: 'json' },
})
```

`admin` starts a second, unauthenticated listener. Keep it off the public network (bind loopback or restrict it with network policy).
- `GET /-/healthz`: 200 while the runtime runs, 503 during shutdown. Use it for liveness.
- `GET /-/readyz`: 200 when state storage is healthy and every context with desired replicas has at least one ready replica. Otherwise 503 with the waiting context names, and `storage: "unavailable"` if state cannot be written. Shutdown turns it 503 before draining.
- `GET /-/metrics`: Prometheus text. Runtime series use the `monoripper_` prefix: desired/ready replicas, restarts, in-flight bodies, responses by context/method/status, gateway-generated errors by code, and time to upstream headers.
  WebSockets add `monoripper_websocket_connections{context}`, `monoripper_websocket_opened_total{context}` and `monoripper_websocket_closed_total{context,reason}`,
  where `reason` is one of `client`, `upstream`, `going_away`, `upstream_lost`, `protocol_error`, `message_too_big`, `backpressure` or `internal_error`. Accepted handshakes count as status 101 in `monoripper_http_requests_total`.
  Labels never include paths, query strings, client addresses, or identities.
- A context may export `metrics()` returning Prometheus text for its replica. The runtime scrapes ready replicas over the internal credential, adds `context` and `worker` (PID) labels, and merges families.
  Replica exposition cannot use `monoripper_*` names or its own `context`/`worker` labels; invalid exposition is dropped and counted in `monoripper_worker_scrape_errors_total`.
  Each replica reports its own values: sum counters across workers, and use `max` for gauges that every replica computes from shared state.

The gateway removes `Forwarded`, `X-Real-IP`, and `X-Forwarded-*` request headers unless the direct peer matches `http.trustedProxies` (IP or CIDR).
For trusted peers it keeps them and walks `X-Forwarded-For` from the right to the first untrusted hop (falling back to `X-Real-IP`).
Contexts read the result with `requestClientAddress(request)`. Clients cannot supply its internal header.

`logging.format: 'json'` pipes worker stdout/stderr. JSON object lines gain `context` and `worker` fields; other lines become `{time, level, msg, context, worker}`.
Lines are bounded to 16 KiB. If the consumer of the runtime's output stalls, lines beyond 8 MiB of backlog are dropped and counted in a `log_lines_dropped` event. Runtime events (`worker_ready`, `worker_exited`, `diagnostic` codes) are JSON with `component: "monoripper"`.
Monoripper never writes access logs or diagnostic messages to the log stream. The default `text` format inherits worker output unchanged.

## Limitations

Controller and ingress HA, cross-replica WebSocket fan-out, incremental surge rollouts, automatic rollback on error rates and automatic registry cleanup are absent.
Persistence saves desired state, not JS heaps or active requests.
The HTTP port does not provide authentication. Contexts must implement business auth. Public services also need a standard TLS ingress.
Replicas share container or node limits. Exactly-once guarantees, strict singletons during partitions and isolation of untrusted code are not provided.
One cluster credential is shared by the controller and all agents ([ADR 0003](specs/adr/0003-cluster-trust.md)).
All e01–e03 automated checks pass. User UAT is still required. The container image embeds an example app; release-mode images take a bootstrap release instead.
Design and roadmap: [specs/README.md](specs/README.md).
