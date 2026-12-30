# Compile to an executable

`monoripper compile` turns a source-mode app into one file with your contexts, Monoripper and Bun inside. It uses the ahead-of-time compiler of Bun 1.5, `bun compile`, which Bun calls experimental.

```sh
bunx monoripper compile --config monoripper.config.ts --out ./shop
./shop
```

The machine that runs `./shop` needs neither Bun nor `node_modules`. It behaves like `monoripper serve --config monoripper.config.ts`: it prints the same `listening` line, starts each replica as a process of its own, and works with the [control API](control.md), saved state, probes and metrics. `--host` and `--port` override the config.

Do not run `bun compile` or `bun build --compile` on a file that calls `serve()`. A replica would be a second copy of your program. Such an executable stops with `UNSUPPORTED_EXECUTABLE`; built with Monoripper 1.1 or older, it starts copies of itself until the machine runs out of processes.

## Build

You need Bun 1.5.0 or newer, and `typescript` as for [`pack`](cli.md#pack). The build runs [the import check](contexts.md#the-import-check) and Bun's type check first, and an error in either stops it. Warnings go to stderr.

- Build on the platform you deploy to. Bun cannot cross-compile ahead of time.
- The config module runs during the build, because it names the app. It must not fail when secrets are missing there. Only `app` is used; the other options are read when the executable starts.
- Files that your code reads at run time are not included. Bun warns about those it can see; look for `Embed it with --asset`. Add them with `--asset`, once per file or folder:

  ```sh
  bunx monoripper compile --config monoripper.config.ts --out ./shop --asset ./templates --asset ./logo.svg
  ```

  Read them through `import.meta.url` or `import.meta.dir`, not relative to the working directory.

## What changes at run time

| | `monoripper serve` | Executable |
| --- | --- | --- |
| Relative paths in the config, such as `dataDir` | from the config file | from the working directory |
| Working directory of the replicas | the folder of the app manifest | the working directory |
| `.env` and `bunfig.toml` | read by Bun | not read; set real environment variables |
| `process.env.NODE_ENV` in your code | from the environment | always `production` |
| [`restart`](control.md#restart-a-context) | runs the code that is on disk | runs the same code in new processes |
| [Releases](releases.md) and node agents | supported | not supported |

To update, build a new file, move it over the old one with `mv`, and restart the process. Until then the running gateway keeps starting replicas from the version it was started from, also after a crash.

Bun has [its own list of differences](https://bun.com/docs/compiler/compatibility). Built-in objects are read-only, and code from strings is interpreted.

## Is it worth it

Measured with Bun 1.5.0 on Linux x64, one gateway and three replicas (two with `serve()`, one with Elysia):

| | `monoripper serve` | Executable |
| --- | --- | --- |
| Start until all replicas are ready | 255 ms | 65 ms |
| Memory when idle | 74 MiB | 46 MiB |
| Memory after 80,000 requests | 101 MiB | 64 MiB |
| CPU per request, small `GET` | 0.12 ms | 0.13 ms |
| Replica CPU per request, Elysia with a validated body of 200 items | 0.11 ms | 0.15 ms |

Memory is the proportional set size of all four processes. The file has 87 MB.

It pays off when you run many replicas on a small machine, or when restarts must be quick. Elysia generates its validators at run time, and an executable has no JIT for them, so a context that spends its time validating large bodies needs about a third more CPU. Measure your own app both ways.

---

← [Operations](operations.md) · [All documentation](README.md) · [Upgrade from 0.x](upgrading.md) →
