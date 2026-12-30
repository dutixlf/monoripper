# Upgrade from 0.x

If you run 1.x, only the last sections are for you: [from 1.0 to 1.1](#from-10-to-11) and [from 1.1 to 1.2](#from-11-to-12). The rest of this page is for moving from `0.1.0-prototype` or `0.2.0-prototype` to 1.x. The full list of changes is in the [changelog](../CHANGELOG.md); entries there marked **Breaking** are all covered here.

## Steps

1. Read [what to change](#what-to-change) and adapt your config, scripts and CI.
2. Let running operations finish: `status` shows no context with fewer ready replicas than desired, and `operation --id <id> --wait` returns for the last one.
3. Stop the runtime, and in a cluster all node agents.
4. Back up the state directory.
5. Run `bun add monoripper@1.2.0` everywhere, then start the controller and the agents. In release mode the registry or the bootstrap archive must be reachable for this start.

You can upgrade Bun in the same step or later. Releases built with an older Bun of the same major version keep running.

## What to change

### Timeouts and streams

`lifecycle.requestTimeoutMs` used to limit the whole response. Now it limits the time to the response headers. The body has its own limit, `lifecycle.streamIdleTimeoutMs`: 5 minutes of silence by default, however long the response is in total.

- If you raised `requestTimeoutMs` for long downloads or SSE, set it back to what your slowest handler or upload needs.
- If you relied on it to end long responses, end them in your handler.
- Send an SSE comment line at least every few minutes.

See [streaming](websocket.md#streaming-and-sse).

### Drain

A scale-down, deploy or stop ends response bodies that are still open shortly before `lifecycle.shutdownTimeoutMs`. Before, one open stream made the replica miss the limit, get killed and report `SHUTDOWN_TIMEOUT`. If your downloads take longer than 8 seconds, raise `shutdownTimeoutMs`, and the stop timeout of your container engine with it.

### Recovery

`recovery.maxRestarts` no longer ends recovery. After that many attempts `status` shows `RESTART_BUDGET_EXHAUSTED`, and attempts go on every `recovery.maxBackoffMs`, 30 seconds by default. The count returns to 0 after `recovery.resetAfterMs`, 60 seconds by default, of stable running.

- An alert on `RESTART_BUDGET_EXHAUSTED` still works, but the state can now end by itself.
- To keep a broken context down, scale it to 0. `maxRestarts: 0` turns recovery off for all contexts.

See [recovery](control.md#recovery).

### Config checks

- `autoscale` needs `intervalMs <= upWindowMs <= downWindowMs` and `downWindowMs >= 2 × intervalMs`. Other values could never scale and are now `INVALID_CONFIG`.
- Programmatic `serve()` refuses `registry` and `cluster` together with `app`, and an app without `project`. Config files already did.

### CLI

- An invalid command, option or configuration exits with 2, and `--wait` that ends before the operation with 3. Both were 1. A script that tests for exactly 1 must change. A CI job can treat 3 as "resume with the printed command". See [exit codes](cli.md#output-and-exit-codes).
- `monoripper check` prints JSON on stdout. The readable text, `Import boundaries: PASS` included, is on stderr.

### Release cache

Cached releases now need a record of their file hashes, which 0.x did not write. The first start of 1.0.0 therefore fetches the releases in use again, once, from the registry or from the archive in `release`. Without either it fails with `RELEASE_NOT_FOUND`. Node agents need the registry in the same way.

The cache is also cleaned now: beyond the releases in use, the 5 most recently used are kept.

### Cluster

The format of heartbeats changed. A 1.0.0 controller refuses 0.x agents with 400, so upgrade the controller and all agents together. Their replicas are down in between.

### Also worth knowing

These are not marked as breaking, but you may notice them:

- State keeps the last 1000 finished operations instead of 10,000. That limits how late you can [retry with the same request id](control.md#safe-retries).
- Untrusted peers lose every `X-Forwarded-*` header, `X-Forwarded-Server` and `X-Forwarded-SSL` included.
- A malformed `Host` header gets 400 `INVALID_HOST`.
- `services.fetch` throws `INVALID_ARGUMENT` when the claims take more than 4096 bytes. Before, they were dropped.
- A client that leaves before the response counts as status 499 in the metrics, not 502.

## State files

1.0.0 opens the state directories of both prototypes as they are. The format is still schema version 2. A history of more than 1000 finished operations is trimmed on the first start.

## Go back to 0.2.0

The state file stays readable for `0.2.0-prototype`, with one exception. If the controller was interrupted during an operation and applied it again at a later start, the file has a counter that 0.x does not know, and 0.x refuses it with `INVALID_STATE` until that operation has finished. So let running operations finish before you go back.

Also remember:

- Remove options that 0.x does not know, or it refuses the config: `lifecycle.streamIdleTimeoutMs`, `recovery.maxBackoffMs` and `recovery.resetAfterMs`.
- 0.x runs a release only on exactly the Bun version that built it.
- The controller and all agents go back together.
- Operations that 1.0.0 trimmed from the history do not come back.

## From 1.0 to 1.1

Nothing has to change. Stop the runtime, run `bun add monoripper@1.1.0` and start it again. Configs, state files, releases, tokens and scripts keep working.

One thing behaves differently without a new option: a request goes to the replica with the fewest unanswered requests, not strictly to the next one. Idle replicas still take turns.

In a cluster, 1.0 and 1.1 controllers and agents work together, so you can upgrade the machines one after another. Until an agent runs 1.1 it ignores `recovery.unresponsiveMs`. `monoripper restart` needs a 1.1 controller; a 1.0 controller refuses it with `INVALID_ARGUMENT`.

To go back to 1.0, first remove the options it does not know from the config: `recovery.unresponsiveMs` and `lifecycle.startConcurrency`. The state file and releases need no change. 1.0 ignores `requestTimeoutMs` in ownership rules and applies `lifecycle.requestTimeoutMs` to every route.

## From 1.1 to 1.2

Nothing has to change. Stop the runtime, run `bun add monoripper@1.2.0` and start it again. There are no new config options, so going back to 1.1 needs no change either. In a cluster, 1.0, 1.1 and 1.2 work together.

New is [`monoripper compile`](executable.md), which needs Bun 1.5. The state directory can be used by `monoripper serve` and by an executable in turn, but mind the [working directory](executable.md#what-changes-at-run-time): a relative `dataDir` can point to another place.

If you built an executable from a file that calls `serve()` with `bun compile` or `bun build --compile`, it now stops with `UNSUPPORTED_EXECUTABLE`.

---

← [Executable](executable.md) · [All documentation](README.md) · [Configuration](configuration.md) →
