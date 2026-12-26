# Development

This page is for working on Monoripper itself.

## Set up

```sh
git clone https://github.com/dutixlf/monoripper && cd monoripper
bun install --frozen-lockfile
bun src/cli.ts serve --config examples/local/monoripper.config.ts
```

Open `http://127.0.0.1:3000/api/user/status`. Use Bun 1.3.13, and Bun for installing too, not npm. `nix develop` gives you the pinned Bun, bun2nix and Python; the flake refuses to evaluate if its Bun differs from `.bun-version`.

## Where things are

| Path | Contents |
| --- | --- |
| [`src/`](../src) | The package. `cli.ts` is the CLI and `index.ts` the SDK |
| [`tests/`](../tests) | `unit`, `e2e`, `compat`, `container`, `autobahn` |
| [`examples/`](../examples) | Apps you can run, also used by tests |
| [`docs/`](README.md) | This documentation |
| [`specs/`](../specs/README.md) | Design, decisions, plans and verification records |

## Test suites

```sh
bun run typecheck
bun test tests
bun run build
bun run test:package
bun run test:landing
python3 scripts/check-specs.py
```

`bun test tests` covers contexts, control, releases, registry, cluster and autoscaling. It starts real processes and kills them with SIGKILL. The PostgreSQL test starts a temporary PostgreSQL 18 and needs a non-root user. The registry test for a full disk needs `bash`.

Two suites need rootless Podman and are run on request:

```sh
nix shell nixpkgs#podman -c bun run test:container
nix shell nixpkgs#podman -c bun run test:autobahn
```

They fail when Podman is missing; they do not skip.

[`tests/compat/bun-websocket.test.ts`](../tests/compat/bun-websocket.test.ts) watches the Bun 1.3.13 quirks that the WebSocket relay works around. If one of its tests fails after a Bun upgrade, its name tells you which workaround to look at again.

## Elysia and PostgreSQL

```sh
bun run test:elysia
bun run test:elysia:postgres
```

The first runs pagination, validation and errors on two replicas without a database. The second runs a CRUD app against a temporary PostgreSQL 18, scales it from 1 to 3, kills a replica, restarts the controller and checks the rows. Neither touches an external `DATABASE_URL`. More in [examples/elysia](../examples/elysia/README.md).

`embedded-postgres` is a dev dependency, and `test:package` checks that it does not reach the npm package. Its native postinstall for `@embedded-postgres/linux-x64` is allowed in `package.json`. Other platforms may need their own entry.

## Build a package

```sh
bun run build
bun pm pack --ignore-scripts --destination /tmp/monoripper-package
```

This makes a local archive and publishes nothing.

## Nix

```sh
nix flake check          # types, tests, specs, bun.nix freshness, CLI
nix build .#tarball      # result/monoripper.tgz, the npm archive
nix run . -- status --controller 127.0.0.1:50051 --project example
```

After changing dependencies, run `bun install` and `bun run nix:lock`. The check refuses a stale `bun.nix`.

A project that builds with Nix can take this flake as an input and install `packages.<system>.tarball` as `"monoripper": "file:<path>/monoripper.tgz"`.

## Land a branch

Only with the maintainer's approval, from a clean feature branch:

```sh
bash scripts/land-branch.sh feat/my-change
```

It runs the type check, tests, package smoke test, spec checks and a secret scan, then fast-forwards `main` and pushes both branches atomically. It never force-pushes or resets. If the push fails, fix the cause, go back to the feature branch and run it again. It does not publish to npm.

The scan, [`scripts/check-secrets.sh`](../scripts/check-secrets.sh), needs [gitleaks](https://github.com/gitleaks/gitleaks) 8.19 or newer and covers the whole history and commit messages. Without gitleaks nothing is pushed.

## Documentation

One topic has one page, and other pages link to it. When you change an option, flag or error code, update [configuration](configuration.md), [CLI](cli.md) or [error codes](errors.md) in the same commit. The [changelog](../CHANGELOG.md) gets an entry for anything users will notice.

---

← [Limitations](limitations.md) · [All documentation](README.md)
