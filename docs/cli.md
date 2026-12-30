# CLI

Run commands with `bunx monoripper <command>` in a project that has the package installed. In a clone of this repository, use `bun src/cli.ts <command>`.

| Command | Does |
| --- | --- |
| [`serve`](#serve) | starts the gateway and the contexts |
| [`check`](#check) | finds imports between contexts |
| [`compile`](#compile) | builds one executable from an app |
| [`status`](#status) | prints the state of a running controller |
| [`scale`](#scale) | changes a replica count |
| [`autoscale`](#autoscale) | sets or removes an autoscaling policy |
| [`deploy`](#deploy) | moves contexts to a release |
| [`operation`](#operation) | looks up or waits for an earlier change |
| [`pack`](#pack) | builds a release archive |
| [`publish`](#publish) | uploads an archive to a registry |
| [`releases`](#releases) | lists the releases in a registry |
| [`unpublish`](#unpublish) | deletes one from a registry |
| [`registry`](#registry) | runs a registry |
| [`node`](#node) | runs a node agent |

`monoripper --help` lists the commands, `monoripper <command> --help` the options of one, and `monoripper --version` prints the version.

## Output and exit codes

Results are JSON on stdout. Everything else goes to stderr: errors, which usually start with an [error code](errors.md), and the ids you need for a retry.

| Exit code | Meaning |
| --- | --- |
| 0 | Success. Without `--wait`: the change was accepted |
| 1 | Failure, including an operation that failed and anything the controller or registry refused |
| 2 | Invalid command, option or configuration. Options, names included, are checked before any connection is made |
| 3 | Accepted, but not finished: `--wait` ran out of time or lost the controller. The operation goes on, and stderr has the command that resumes waiting |

`pack` or `compile` stopped by a signal exits with 130 (SIGINT) or 143 (SIGTERM).

## serve

```sh
bunx monoripper serve --config monoripper.config.ts [--host <host>] [--port <port>]
```

Prints one `listening` line with the gateway URL, the replicas and the addresses of the optional listeners. SIGTERM and SIGINT stop it cleanly with exit code 0, also while it is still starting. See [configuration](configuration.md#runtime).

## check

```sh
bunx monoripper check --app monoripper.app.ts
```

Prints `{"status":"PASS","diagnostics":[]}` on stdout, or `FAIL` with the list of problems, and exits with 1 on problems. A readable version goes to stderr. Needs `typescript`. See [the import check](contexts.md#the-import-check).

## compile

```sh
bunx monoripper compile --config monoripper.config.ts --out <file> [--asset <path>]...
```

Builds [an executable](executable.md) from a source-mode config and prints `project`, `bun`, `bytes` and `file`. Needs Bun 1.5.0 and `typescript`. `--asset` embeds a file or folder and can be repeated. The output file is replaced in one step, and a failed build leaves the old one.

The executable takes `--host`, `--port` and `--help`.

## Commands that talk to a controller

`status`, `scale`, `restart`, `autoscale`, `deploy` and `operation` share these flags:

| Flag | Default | Meaning |
| --- | --- | --- |
| `--controller <host:port>` | required | [Control API](control.md) address |
| `--project <name>` | required | `project` from the app manifest |
| `--environment <name>` | `development` | |
| `--token-env <name>` | `MONORIPPER_CONTROL_TOKEN` | Variable with the secret |
| `--ca-file <pem>` | | Private CA of a TLS controller |
| `--server-name <name>` | | Name to verify instead of the host |
| `--tls` | | TLS with the system's CAs |

Without a TLS flag the address must be `127.0.0.1` or `[::1]`. A single call to the controller may take 5 seconds. If you leave out the TLS flags for a controller that uses TLS, you get `DEADLINE_EXCEEDED`.

`scale`, `restart`, `deploy` and `operation` also take `--wait`, and `--timeout-ms <ms>` for how long it waits, 30000 by default.

### status

```sh
bunx monoripper status --controller 127.0.0.1:50051 --project shop
```

### scale

```sh
bunx monoripper scale --controller 127.0.0.1:50051 --project shop --context user --replicas 3 --wait
```

`--replicas` is 0 to 64, and `0` turns the context off. `--request-id` and `--expected-revision` are for [safe retries](control.md#safe-retries).

### restart

```sh
bunx monoripper restart --controller 127.0.0.1:50051 --project shop --contexts user,billing --wait
```

| Flag | Meaning |
| --- | --- |
| `--contexts <a,b>` | Contexts to restart |
| `--request-id <id>` | Makes reruns return the first result. Each operation gets the id `<id>:<context>` |

New since 1.1. The output is `{"operations"}`, one operation per context. A 1.0 controller refuses it with `INVALID_ARGUMENT`. See [restart](control.md#restart-a-context).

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
| `--replicas <count>` | New count. Without it the count stays, and a context new to the environment gets 1 |
| `--request-id <id>` | Makes reruns return the first result. Each operation gets the id `<id>:<context>` |

The output is `{"release", "operations"}`. Each context is its own operation. If one fails and another succeeds, the command exits with 1. See [deploy](releases.md#deploy).

### operation

```sh
bunx monoripper operation --controller 127.0.0.1:50051 --project shop --id <operationId> --wait
```

Use it when a `--wait` ended with exit code 3. The change itself keeps going. Without `--wait` it prints the current state.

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

Publishing the same archive twice is safe; the second time prints `"created":false`. If the stored copy was damaged, publishing repairs it.

### releases

```sh
bunx monoripper releases --registry https://registry.internal/ --project shop
```

Prints digest, label, size and time of every published release, newest first. The read secret is enough: `--token-env MONORIPPER_REGISTRY_READ_TOKEN`.

### unpublish

```sh
bunx monoripper unpublish --registry https://registry.internal/ --project shop --release sha256:<hex>
```

Deletes one release and needs the write secret. `--release` also takes a `release.json`. Read [Clean up](releases.md#clean-up) before you use it. `releases` and `unpublish` share `--token-env` and `--ca-file` with `publish`.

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
