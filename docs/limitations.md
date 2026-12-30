# Limitations

What Monoripper 1.2.0 does not do, and what that means for you.

## Availability

- There is one controller and one gateway. If that machine is down, the app is down.
- Restarting the controller interrupts traffic.
- A context that cannot start when the runtime starts stops the whole start. After a start, a broken context does not affect the others.
- Upgrading Monoripper or Bun means restarting the controller, and in a cluster [all agents with it](cluster.md#upgrade-monoripper).

## Work and state

- Nothing is exactly-once. During a [partition](cluster.md#partitions) a context can run more copies than desired.
- Long jobs are cut off when a replica stops and misses the shutdown limit.
- A replica whose event loop is blocked does not notice that its controller is gone, and keeps running.
- A retry with an old request id is recognised only among the [last 1000 operations](control.md#safe-retries).
- Saved state covers desired counts and releases, not memory or requests in progress.
- At most 64 replicas in total.

## HTTP and WebSockets

- Every scale-down, deploy and stop ends the HTTP streams and WebSockets of the replicas it stops. Clients must reconnect.
- The response headers, a slow upload included, must arrive within `lifecycle.requestTimeoutMs`, or within the limit of [the route](contexts.md#route-ownership). There is no limit for an upload alone.
- A response body of more than about 64 KB usually reaches the client chunked, without `Content-Length`, so downloads show no total size.
- `ws.publish()` does not cross replicas.
- The gateway has no TLS and no authentication. [Put a proxy in front](operations.md#public-traffic).

## Deploys

- No automatic rollback when error rates rise.
- No gradual rollout. All new replicas start before the switch, so a deploy needs free slots for old and new ones together.
- The registry never deletes old releases by itself. [Clean up](releases.md#clean-up) is a command.
- A context cannot be removed by a deploy.

## Security

- Contexts are trusted code. They are separate processes, not sandboxes.
- One token controls a project environment. There are no roles.
- The admin port has no authentication.
- One credential is shared by the controller and [all agents](../specs/adr/0003-cluster-trust.md).

The [security review](../specs/security/REVIEW.md) has the details.

## Platforms

- Linux only. Saved state needs glibc, so it does not work on Alpine.
- Elysia 1.4.30 is the only accepted version.
- Bun 1.3.13 or newer. Tested on 1.3.13, 1.4.5 and 1.5.0.
- [Executables](executable.md) need Bun 1.5 and cannot run releases or node agents.

Use Bun 1.4.4 or newer in production. On Bun 1.3 the built-in HTTP server has two weaknesses that Monoripper cannot hide. A slow client costs the gateway the unread part of a response body in memory, so slow downloads of large files can use up its memory. And a response that is cut, for example because its replica died, closes the connection up to 4 seconds late. [Streaming](websocket.md#streaming-and-sse) and [WebSockets](websocket.md#backpressure-and-memory) have the details.

Plans are in the [roadmap](../specs/ROADMAP.md).

---

← [Error codes](errors.md) · [All documentation](README.md) · [Development](development.md) →
