# CLI

Run commands with `bunx monoripper <command>` in a project that has the package installed. In a clone of this repository, use `bun src/cli.ts <command>`.

| Command | Does |
| --- | --- |
| [`serve`](#serve) | starts the gateway and the contexts |
| [`check`](#check) | finds imports between contexts |
| [`status`](#status) | prints the state of a running controller |
| [`scale`](#scale) | changes a replica count |
| [`autoscale`](#autoscale) | sets or removes an autoscaling policy |
| [`deploy`](#deploy) | moves contexts to a release |
| [`operation`](#operation) | looks up or waits for an earlier change |
| [`pack`](#pack) | builds a release archive |
| [`publish`](#publish) | uploads an archive to a registry |
| [`registry`](#registry) | runs a registry |
| [`node`](#node) | runs a node agent |

Commands print JSON to stdout and exit with a nonzero code on failure. Errors go to stderr, usually starting with an [error code](errors.md).

## serve

```sh
bunx monoripper serve --config monoripper.config.ts [--host <host>] [--port <port>]
```

Prints one `listening` line with the gateway URL, the replicas and the addresses of the optional listeners. SIGTERM and SIGINT stop it cleanly, also while it is still starting. See [configuration](configuration.md#runtime).

## check

```sh
bunx monoripper check --app monoripper.app.ts
```

Prints `Import boundaries: PASS`, or one line per problem and exits with 1. Needs `typescript`. See [the import check](contexts.md#the-import-check).

## Commands that talk to a controller

`status`, `scale`, `autoscale`, `deploy` and `operation` share these flags:

| Flag | Default | Meaning |
| --- | --- | --- |
| `--controller <host:port>` | required | [Control API](control.md) address |
| `--project <name>` | required | `project` from the app manifest |
| `--environment <name>` | `development` | |
| `--token-env <name>` | `MONORIPPER_CONTROL_TOKEN` | Variable with the secret |
| `--ca-file <pem>` | | Private CA of a TLS controller |
| `--server-name <name>` | | Name to verify instead of the host |
| `--tls` | | TLS with the system's CAs |
| `--timeout-ms <ms>` | `30000` | How long `--wait` waits |

Without a TLS flag the address must be `127.0.0.1` or `[::1]`.

### status

```sh
bunx monoripper status --controller 127.0.0.1:50051 --project shop
```

### scale

```sh
bunx monoripper scale --controller 127.0.0.1:50051 --project shop --context user --replicas 3 --wait
```

`--replicas 0` turns the context off. `--request-id` and `--expected-revision` are for [safe retries](control.md#safe-retries).

### autoscale

```sh
bunx monoripper autoscale --controller 127.0.0.1:50051 --project shop --context user --min 1 --max 6 --target-in-flight 8
bunx monoripper autoscale --controller 127.0.0.1:50051 --project shop --context user --disable
```

See [autoscaling](cluster.md#autoscaling).

### deploy

```sh
bunx monoripper deploy --controller 127.0.0.1:50051 --project shop --release release.json --contexts user,billing --wait
```

| Flag | Meaning |
| --- | --- |
| `--release <file or digest>` | A `release.json` from `publish`, or `sha256:<hex>` |
| `--contexts <a,b>` | Contexts to move |
| `--replicas <count>` | New count. Without it the count stays |
| `--request-id <id>` | Makes reruns return the first result |
| `--wait` | Wait until the operations finish |

Each context is its own operation. If one fails and another succeeds, the command exits nonzero. See [deploy](releases.md#deploy).

### operation

```sh
bunx monoripper operation --controller 127.0.0.1:50051 --project shop --id <operationId> --wait
```

Use it when a `--wait` timed out or the connection dropped. The change itself keeps going.

## Release commands

### pack

```sh
bunx monoripper pack --app monoripper.app.ts --out release.tar.gz [--label 1.4.0]
```

Runs `check` first. Needs `typescript`. See [pack](releases.md#pack).

### publish

```sh
bunx monoripper publish release.tar.gz --registry https://registry.internal/ --output release.json
```

| Flag | Default | Meaning |
| --- | --- | --- |
| `--registry <url>` | required | HTTPS, or HTTP on loopback |
| `--token-env <name>` | `MONORIPPER_REGISTRY_TOKEN` | Variable with the write secret |
| `--ca-file <pem>` | | Private CA |
| `--output <file>` | | Writes the record that `deploy` reads |

Publishing the same archive twice is safe.

## Services

### registry

```sh
bunx monoripper registry --config registry.config.ts
```

See [the registry config](configuration.md#registry).

### node

```sh
bunx monoripper node --config node.config.ts
```

See [the node config](configuration.md#node-agent) and [cluster](cluster.md).

---

← [Configuration](configuration.md) · [All documentation](README.md) · [SDK](sdk.md) →
