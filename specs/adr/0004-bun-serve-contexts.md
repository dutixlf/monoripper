# ADR 0004: Bun.serve contexts and an optional Elysia peer

Status: accepted on 2026-11-30 at the user's request, before the first npm publication. Amends [ADR 0002](0002-release-format.md).

A context may run plain `Bun.serve()` handlers instead of an Elysia app. `create({ serve })` receives a function with the
`Bun.serve()` option types minus listener settings; the context returns its result. The worker owns the server as it does for
Elysia: loopback host, random port, body and WebSocket limits, the internal credential and drain. `create({ app })` keeps Elysia.

Consequences:

- `elysia` becomes an optional peer dependency. The worker imports it only when installed; reading `app` without it fails startup.
- Release manifests record `compatibility.elysia` only when the bundled code imports `elysia`. Such a release needs a runtime
  with the same Elysia version; a release without the field runs on runtimes with or without Elysia. The release ABI stays 1.
- Ownership is checked per `routes` entry. The `fetch` fallback cannot be enumerated; gateway routing by `owns` still bounds it.
- HTML imports in `routes` are refused: releases do not carry Bun's frontend bundling.
- The SDK declarations still reference Elysia types, so consumers without Elysia need `skipLibCheck`.
