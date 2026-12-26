# Configuration

There are three config files, each selected explicitly with `--config`: one for the [runtime](#runtime), one for the [registry](#registry) and one for a [node agent](#node-agent). They are TypeScript or JavaScript modules with a default export. Unknown options are errors.

A config is trusted code. There is no file discovery and no hot reload.

## Runtime

```ts
import { defineConfig } from 'monoripper'

export default defineConfig({
  app: './monoripper.app.ts',
  initial: { user: { replicas: 2 } },
  http: { host: '127.0.0.1', port: 3000 },
  lifecycle: { requestTimeoutMs: 30_000 },
})
```

Set exactly one of `app` and `release`.

| Option | Default | Meaning |
| --- | --- | --- |
| `app` | | Path of the app manifest. [Source mode](concepts.md#source-mode-and-release-mode) |
| `release` | | An archive, a `release.json` or `<project>@sha256:<hex>`. Release mode. Used for new state only |
| `initial` | required | Replica count per context: `{ user: { replicas: 2 } }`. Used for new state only. At most 64 in total |
| `environment` | `development` | Name that control clients must match |
| `dataDir` | see below | State directory |
| `env` | `{}` | Extra environment variables for the replicas |

`dataDir` defaults to `.monoripper/<project>/<environment>` when `control` is set or in release mode. In source mode without either, nothing is saved.

### http

| Option | Default | Meaning |
| --- | --- | --- |
| `http.host` | `127.0.0.1` | Gateway address |
| `http.port` | `3000` | `0` picks a free port |
| `http.maxRequestBodyBytes` | 16 MiB | Limit for HTTP request bodies |
| `http.trustedProxies` | none | IPs or CIDRs whose [forwarding headers](operations.md#client-addresses-behind-a-proxy) are believed. At most 256 |
| `http.websocket.maxMessageBytes` | 1 MiB | Largest message in either direction |
| `http.websocket.maxConnections` | `1024` | Open and pending sockets |
| `http.websocket.idleTimeoutSeconds` | `120` | 1 to 960 |
| `http.websocket.maxBufferedBytes` | 4 × `maxMessageBytes` | Buffer cap, at least `maxMessageBytes`. See [memory](websocket.md#backpressure-and-memory) |

### lifecycle and recovery

| Option | Default | Meaning |
| --- | --- | --- |
| `lifecycle.startupTimeoutMs` | `15000` | Time for a replica to become ready |
| `lifecycle.shutdownTimeoutMs` | `10000` | Time to drain and clean up before the process is killed |
| `lifecycle.requestTimeoutMs` | `30000` | Limit for the whole response, streams included |
| `recovery.maxRestarts` | `3` | Automatic restarts per context, 0 to 100. `0` turns recovery off |
| `recovery.backoffMs` | `100` | Delay before a restart |

### control

| Option | Default | Meaning |
| --- | --- | --- |
| `control.tokenEnv` | required | Name of the variable with the secret, 32 to 512 printable characters without spaces |
| `control.host` | `127.0.0.1` | Only loopback is allowed without TLS |
| `control.port` | `50051` | |
| `control.tls` | none | `{ certFile, keyFile }` |

See [control and state](control.md).

### admin and logging

| Option | Default | Meaning |
| --- | --- | --- |
| `admin.host` | `127.0.0.1` | Health and metrics listener. It has no authentication |
| `admin.port` | a free port | Set it, or read `adminUrl` from the `listening` line |
| `logging.format` | `text` | `json` wraps replica output, see [logs](operations.md#logs) |

The admin listener starts only when `admin` is present.

### Release mode options

| Option | Default | Meaning |
| --- | --- | --- |
| `registry` | none | `{ url, tokenEnv, caFile? }`, where deployed digests come from |
| `cluster.tls` | required | `{ certFile, keyFile }` of the endpoint agents connect to |
| `cluster.caFile` | required | CA that signed the agents' certificates |
| `cluster.tokenEnv` | required | Name of the variable with the cluster secret |
| `cluster.host` | `127.0.0.1` | |
| `cluster.port` | a free port | Set it so agents have a fixed address |
| `cluster.heartbeatTimeoutMs` | `5000` | Silence after which a node is unhealthy |

### Other options

| Option | Default | Meaning |
| --- | --- | --- |
| `capacity.maxReplicas` | `64` | Processes on this machine, including those draining or starting. 64 is the maximum, `0` makes it gateway-only |
| `services.claims` | none | Claim names allowed in [calls between contexts](contexts.md#calls-between-contexts), at most 32 |
| `autoscale.intervalMs` | `1000` | Sampling interval |
| `autoscale.upWindowMs` | `10000` | Window averaged for scaling up |
| `autoscale.downWindowMs` | `60000` | Window whose peak decides scaling down |
| `autoscale.cooldownMs` | `30000` | Pause after a change |
| `autoscale.maxStep` | `2` | Largest change at once |

The `autoscale` timings do nothing until a context has a [policy](cluster.md#autoscaling).

### Paths and priority

Paths in the config are relative to the config file. Entries and resources are relative to the app manifest. With programmatic `serve`, everything is relative to `root`.

Defaults come first, then the config file, then `--host` and `--port`. On an existing state directory, saved replica counts and releases win over `initial` and `release`.

Keep secrets in environment variables. The options ending in `tokenEnv` take the name of a variable, not the secret.

## Registry

```ts
import { defineRegistry } from 'monoripper'

export default defineRegistry({
  dataDir: './registry-data',
  http: { host: '127.0.0.1', port: 4873 },
  projects: { shop: { readTokenEnv: 'SHOP_READ_TOKEN', writeTokenEnv: 'SHOP_WRITE_TOKEN' } },
})
```

| Option | Default | Meaning |
| --- | --- | --- |
| `dataDir` | required | Where archives are stored |
| `projects` | required | Per project, the variables with the read and write secrets. The two must differ |
| `http.host` | `127.0.0.1` | Only loopback is allowed without TLS |
| `http.port` | a free port | |
| `http.tls` | none | `{ certFile, keyFile }` |
| `limits.maxArchiveBytes` | 256 MiB | Compressed size |
| `limits.maxExtractedBytes` | 1 GiB | Unpacked size |
| `limits.maxEntries` | `10000` | Files per archive |

## Node agent

```ts
import { defineNode } from 'monoripper'

export default defineNode({
  id: 'node-b',
  project: 'shop',
  controller: { url: 'https://10.0.0.1:7400/', tokenEnv: 'MONORIPPER_CLUSTER_TOKEN', caFile: './ca.crt' },
  listen: { host: '10.0.0.2', port: 7443, tls: { certFile: './node-b.crt', keyFile: './node-b.key' } },
  advertise: 'https://10.0.0.2:7443/',
  registry: { url: 'https://registry.internal/', tokenEnv: 'MONORIPPER_REGISTRY_READ_TOKEN' },
  dataDir: './node-data',
})
```

| Option | Default | Meaning |
| --- | --- | --- |
| `id` | required | Unique in the cluster. `local` is reserved |
| `project` | required | |
| `environment` | `development` | Must match the controller |
| `controller` | required | `{ url, tokenEnv, caFile }` of the controller's cluster endpoint, HTTPS only |
| `listen` | required | `{ host?, port?, tls }`, the agent's private listener |
| `advertise` | required | HTTPS origin under which the controller reaches `listen` |
| `registry` | none | `{ url, tokenEnv, caFile? }` |
| `dataDir` | required | Release cache |
| `capacity.maxReplicas` | `64` | 0 to 64 |
| `heartbeatMs` | `1000` | 10 to 60000 |
| `http.websocket` | as above | Keep it equal to the controller's |
| `logging`, `env` | as above | |

---

← [Operations](operations.md) · [All documentation](README.md) · [CLI](cli.md) →
