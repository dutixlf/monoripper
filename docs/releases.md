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

- The same sources, Bun version and `--label` give the same digest, wherever the checkout is and whatever is in the builder's environment.
- Files imported with `with { type: 'file' }` go into the archive.
- `elysia` and `monoripper` stay outside and come from the runtime.
- Other unresolved imports and native addons are refused.
- `.env` files and environment values are never included. `NODE_ENV` is read where the release runs. JSX uses the production runtime.
- `__dirname` and `__filename` name the extracted file.
- Files named only by `new Worker(new URL(...))`, `createRequire()`, `import.meta.require()` or `require.resolve()` are not bundled.

### Which runtimes accept a release

The manifest records the Bun version of the build, the platform, the architecture, a format number of Monoripper, and the Elysia version if the code imports it. Runtimes and node agents accept the same Bun version or a newer one with the same major number. Everything else must match exactly. Otherwise you get `RELEASE_INCOMPATIBLE`.

So upgrade Bun on the runtimes first, and on the machine that builds releases last.

## Registry

```sh
bunx monoripper registry --config registry.config.ts
```

Each project has two secrets: a write token for CI and a read token for runtimes. Uploads must match their digest and be a valid release of that project. Repeating an upload is safe: the bytes are checked every time, and a damaged stored copy is repaired. A full disk returns 507. Without `http.tls` the registry binds loopback only.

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

Releases are verified and unpacked read-only under `<dataDir>/releases`. Once cached they start without the registry. When a process first uses a cached release, it checks every file against its recorded hash; a damaged copy is downloaded again. A download fails after 30 seconds without data, or 5 minutes in total. Each context runs in `<dataDir>/work/<context>`.

Release mode always saves [state](control.md#saved-state).

## Deploy

```sh
bunx monoripper deploy --controller 127.0.0.1:50051 --project shop --release release.json --contexts user --wait
```

For each context the runtime gets the digest from its own registry, checks route ownership against the other contexts, starts new replicas, switches routing in one step and drains the old ones. Requests in progress finish on the old release.

- Anything that fails before the switch leaves the old release serving.
- After a controller crash the operation is [applied again](control.md#operations).
- If an old replica does not drain in time, the operation still succeeds and has a `warning`.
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

## Clean up

The cache on runtimes and node agents cleans itself. After each deploy and at startup the runtime deletes cached releases, except:

- those that are desired, serving, last-good, part of an active operation or used by a replica
- the 5 most recently used others, for a quick rollback

An older release is downloaded again when you deploy it. Node agents do the same for the releases of their replicas.

The registry never deletes anything by itself, because it does not know which environments still use a release. List what is there and delete by digest:

```sh
bunx monoripper releases --registry https://registry.internal/ --project shop
bunx monoripper unpublish --registry https://registry.internal/ --project shop --release sha256:<old>
```

First look at `release`, `servingRelease` and `lastGoodRelease` in the [`status`](control.md#status) of every environment. A machine without a cached copy cannot start a deleted release.

## CI

[examples/releases/ci.yml](../examples/releases/ci.yml) is a GitHub Actions pipeline that builds once and moves the same `release.json` from staging to production. The controller should be on a private network with [TLS](control.md#turn-it-on).

The archive format is explained in [ADR 0002](../specs/adr/0002-release-format.md).

---

← [Control and state](control.md) · [All documentation](README.md) · [Cluster](cluster.md) →
