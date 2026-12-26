# Releases

A release is one archive with the whole app, named by the sha256 of its bytes. You build it once, upload it to a registry and move contexts to it one at a time or together.

To try the full cycle on one machine, follow [examples/releases](../examples/releases/README.md).

```sh
bunx monoripper pack --app monoripper.app.ts --out release.tar.gz --label 1.4.0
bunx monoripper publish release.tar.gz --registry https://registry.internal/ --output release.json
bunx monoripper deploy --controller controller.internal:50051 --ca-file ca.pem --project shop \
  --release release.json --contexts user,billing --wait
```

## Pack

`pack` runs the [import check](contexts.md#the-import-check), then bundles every context and resource with its npm dependencies.

- The same sources give the same digest, wherever the checkout is.
- Files imported with `with { type: 'file' }` go into the archive.
- `elysia` and `monoripper` stay outside and come from the runtime.
- Other unresolved imports and native addons are refused.
- `.env` files and environment values are never included.

The manifest records the Bun version, platform and architecture, and Elysia if the code uses it. A runtime that does not match refuses the release with `RELEASE_INCOMPATIBLE`, so build with the same Bun you run.

## Registry

```sh
bunx monoripper registry --config registry.config.ts
```

Each project has two secrets: a write token for CI and a read token for runtimes. Uploads must match their digest and be a valid release of that project. Repeating an upload is safe. A full disk returns 507. Without `http.tls` the registry binds loopback only.

`GET /healthz` answers without a token. Options are in the [registry config](configuration.md#registry).

## Run from a release

```ts
import { defineConfig } from 'monoripper'

export default defineConfig({
  release: './release.json',
  registry: { url: 'https://registry.internal/', tokenEnv: 'MONORIPPER_REGISTRY_READ_TOKEN' },
  initial: { user: { replicas: 2 }, billing: { replicas: 1 } },
  control: { port: 50051, tokenEnv: 'MONORIPPER_CONTROL_TOKEN' },
})
```

`release` replaces `app`. It is an archive, a `release.json` or `<project>@sha256:<hex>`, and it matters only on the first start. Afterwards the runtime starts what was last deployed.

Releases are verified and unpacked read-only under `<dataDir>/releases`. Once cached they start without the registry. Each context runs in `<dataDir>/work/<context>`.

## Deploy

```sh
bunx monoripper deploy --controller 127.0.0.1:50051 --project shop --release release.json --contexts user --wait
```

For each context the runtime gets the digest from its own registry, checks route ownership against the other contexts, starts new replicas, switches routing in one step and drains the old ones. Requests in progress finish on the old release.

- Anything that fails before the switch leaves the old release serving.
- After a controller crash the operation is replayed.
- Old and new replicas run at the same time. If they do not fit into [`capacity.maxReplicas`](configuration.md#other-options), you get `CAPACITY_EXCEEDED`.
- There is one operation per context, not one transaction for all. Some can succeed while others fail, and the command then exits nonzero.
- With the same `--request-id`, a rerun returns the original operations.
- A release may add a context. Removing one is not supported.

During a deploy, the operation's `step` is `preparing`, `starting`, `switching` or `draining`. In [`status`](control.md#status), `servingRelease` is what takes traffic now and `lastGoodRelease` is the last one that worked.

## Roll back

Deploy the previous digest:

```sh
bunx monoripper deploy --controller 127.0.0.1:50051 --project shop --release sha256:<previous> --contexts user --wait
```

Nothing rolls back by itself when error rates rise. Database migrations are yours to undo.

## CI

[examples/releases/ci.yml](../examples/releases/ci.yml) is a GitHub Actions pipeline that builds once and moves the same `release.json` from staging to production. The controller should be on a private network with [TLS](control.md#turn-it-on).

The archive format is explained in [ADR 0002](../specs/adr/0002-release-format.md).

---

← [Control and state](control.md) · [All documentation](README.md) · [Cluster](cluster.md) →
