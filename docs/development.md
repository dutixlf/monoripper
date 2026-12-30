# Development

This page is for working on Monoripper itself.

## Set up

```sh
git clone https://github.com/dutixlf/monoripper && cd monoripper
bun install --frozen-lockfile
bun src/cli.ts serve --config examples/local/monoripper.config.ts
```

Open `http://127.0.0.1:3000/api/user/status`. Use Bun 1.3.13, the version in `.bun-version`, and Bun for installing too, not npm. The test suite also passes on 1.4.5 and 1.5.0; the tests of `compile` run only on 1.5. `nix develop` gives you the pinned Bun, bun2nix and Python; the flake refuses to evaluate if its Bun differs from `.bun-version`.

## Where things are

| Path | Contents |
| --- | --- |
| [`src/`](../src) | The package. `cli.ts` is the CLI and `index.ts` the SDK |
| [`tests/`](../tests) | `unit`, `e2e`, `compat`, `contract`, `container`, `autobahn`, `soak` |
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
bun run check:specs
```

`bun test tests` covers contexts, control, releases, registry, cluster and autoscaling. It starts real processes and kills them with SIGKILL. The PostgreSQL test starts a temporary PostgreSQL 18 and needs a non-root user. The registry test for a full disk needs `bash`.

One test needs a second Bun binary with the same major version, and is skipped without it. It checks that a deployed release survives a Bun upgrade:

```sh
MONORIPPER_TEST_OTHER_BUN=/path/to/other/bun bun test tests/e2e/release-bun-version.test.ts
```

`check:specs` checks the structure of `specs/`, and links and anchors in the README, `docs/`, `examples/` and `specs/`.

### Compatibility with 1.0.0

Code, configs, state and releases made for 1.0.0 must keep working until 2.0. Two checks guard that:

- `tests/contract` holds the type declarations and `control.proto` of the published 1.0.0. The type check compares the SDK with them, and a test compares CLI flags, field numbers and accepted configs. It runs with every type check and test run.
- `bun run test:compat` installs 1.0.0 from npm and mixes it with this checkout: state files opened by one version after the other, each CLI with the other's controller, releases, registries and node agents. Run it before a release. `MONORIPPER_BASELINE` can name a local archive of 1.0.0.

Two things follow for new features. The state file cannot get new fields, because 1.0.0 refuses to open one with a field it does not know, and nobody could go back. And 1.0.0 ignores unknown fields in ownership rules, assignments to agents and protobuf messages, so new ones there must be safe to ignore.

### Soak and container tests

The soak test is run on request:

```sh
bun run test:soak --minutes 10
```

It starts the real CLI under HTTP and WebSocket load, kills replicas and the controller, scales contexts, and checks response bodies, recovery, leaked processes and memory. `--concurrency` (24) and `--seed` (1) change the load. With `--compiled` it runs the app as [an executable](executable.md), which needs Bun 1.5. With `--cluster` it runs releases on two node agents as well, deploys under load, and kills and stops agents.

Two suites need rootless Podman and are run on request:

```sh
nix shell nixpkgs#podman -c bun run test:container
nix shell nixpkgs#podman -c bun run test:autobahn
```

They fail when Podman is missing; they do not skip.

[`bun-websocket.test.ts`](../tests/compat/bun-websocket.test.ts) and [`bun-http.test.ts`](../tests/compat/bun-http.test.ts) in `tests/compat` watch the Bun behaviour that Monoripper works around, with the release that changed it. If one of their tests fails after a Bun upgrade, its name tells you which workaround to look at again.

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

It runs the type check, tests, package smoke test, documentation checks, the tests of the landing script itself and a secret scan, then fast-forwards `main` and pushes both branches atomically. It never force-pushes or resets. If the push fails, fix the cause, go back to the feature branch and run it again. It does not publish to npm.

The scan, [`scripts/check-secrets.sh`](../scripts/check-secrets.sh), needs [gitleaks](https://github.com/gitleaks/gitleaks) 8.19 or newer and covers the whole history and commit messages. Without gitleaks nothing is pushed. `MONORIPPER_PRIVATE_PATTERNS` can name a file outside the repository with regular expressions, one per line, for private names that must not appear in new commits.

## Documentation

One topic has one page, and other pages link to it. When you change an option, flag or error code, update [configuration](configuration.md), [CLI](cli.md) or [error codes](errors.md) in the same commit. The [changelog](../CHANGELOG.md) gets an entry for anything users will notice.

---

← [Limitations](limitations.md) · [All documentation](README.md)
