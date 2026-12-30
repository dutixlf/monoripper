# Monoripper documentation

These pages describe `1.2.0`. If you run a 0.x version, read [Upgrade from 0.x](upgrading.md) first. What changed in each version is in the [changelog](../CHANGELOG.md).

## Start here

1. [Getting started](getting-started.md): an app with two contexts, from install to recovery after a crash
2. [Concepts](concepts.md): the parts, the path of a request, what happens on failure
3. [Limitations](limitations.md): read this before you plan anything around Monoripper

## Guides

- [Contexts](contexts.md): routes, resources, background jobs, calls between contexts, the import check
- [WebSockets and streaming](websocket.md)
- [Control and state](control.md): scaling, retries, persistence, recovery
- [Releases](releases.md): pack, publish, deploy, roll back
- [Cluster and autoscaling](cluster.md)
- [Operations](operations.md): probes, metrics, logs, proxies, containers
- [Compile to an executable](executable.md): one file without Bun or `node_modules`, needs Bun 1.5
- [Upgrade](upgrading.md): from 1.0 or 1.1, and from 0.x with its breaking changes, state files and going back

## Reference

- [Configuration](configuration.md): every option of the runtime, registry and node configs
- [CLI](cli.md): every command and flag
- [SDK](sdk.md): everything exported from `monoripper`
- [Error codes](errors.md)

## I want to

| Task | Page |
| --- | --- |
| move an existing Elysia router into a context | [Contexts](contexts.md#elysia) |
| share a database pool inside a context | [Resources](contexts.md#resources) |
| run a cron job once | [Background contexts](contexts.md#background-contexts) |
| keep an SSE stream open | [Streaming](websocket.md#streaming-and-sse) |
| call one context from another | [Calls between contexts](contexts.md#calls-between-contexts) |
| get the real client IP behind a proxy | [Client addresses](operations.md#client-addresses-behind-a-proxy) |
| change the replica count without a restart | [Scaling](control.md#scale-a-context) |
| update the code of one context in source mode | [Restart a context](control.md#restart-a-context) |
| retry a CI deploy safely | [Safe retries](control.md#safe-retries) |
| ship one context and leave the rest alone | [Deploy](releases.md#deploy) |
| undo a deploy | [Roll back](releases.md#roll-back) |
| delete old releases | [Clean up](releases.md#clean-up) |
| add a machine | [Cluster](cluster.md#add-a-node) |
| replace a cluster certificate | [Certificates](cluster.md#certificates) |
| scale with load | [Autoscaling](cluster.md#autoscaling) |
| ship the app as one file | [Executable](executable.md) |
| set up liveness and readiness probes | [Probes](operations.md#probes) |
| find out why a replica keeps dying | [Recovery](control.md#recovery) |
| find out what an error means | [Error codes](errors.md) |

## Project

[Development](development.md) · [Design and decisions](../specs/README.md) · [Roadmap](../specs/ROADMAP.md) · [Security review](../specs/security/REVIEW.md) · [Issues](https://github.com/dutixlf/monoripper/issues)
