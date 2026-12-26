# Limitations

Monoripper is a prototype. The automated checks for everything in this documentation pass, but user acceptance testing is not finished, and the APIs will change. Do not put production traffic on it.

## Availability

- There is one controller and one gateway. If that machine is down, the app is down.
- Restarting the controller interrupts traffic.
- A context that cannot start when the runtime starts stops the whole start.

## Work and state

- Nothing is exactly-once. During a [partition](cluster.md#partitions) a context can run more copies than desired.
- Long jobs are cut off when a replica stops and misses the shutdown limit.
- Saved state covers desired counts and releases, not memory or requests in progress.
- At most 64 replicas in total.

## HTTP and WebSockets

- `lifecycle.requestTimeoutMs` ends every HTTP response, SSE included. Use [WebSockets](websocket.md) for long connections.
- `ws.publish()` does not cross replicas.
- The gateway has no TLS and no authentication. [Put a proxy in front](operations.md#public-traffic).

## Deploys

- No automatic rollback when error rates rise.
- No gradual rollout. All new replicas start before the switch.
- Old releases are not deleted from the registry or the cache.
- A context cannot be removed by a deploy.

## Security

- Contexts are trusted code. They are separate processes, not sandboxes.
- One token controls a project environment. There are no roles.
- One credential is shared by the controller and [all agents](../specs/adr/0003-cluster-trust.md).

The [security review](../specs/security/REVIEW.md) has the details.

## Platforms

- Linux only. Saved state needs glibc.
- Bun 1.3.13 is the only tested version, and Elysia 1.4.30 the only one accepted.

Plans are in the [roadmap](../specs/ROADMAP.md).

---

← [Error codes](errors.md) · [All documentation](README.md) · [Development](development.md) →
