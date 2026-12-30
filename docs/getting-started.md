# Getting started

You will build an app with two contexts, run them as separate processes, scale one, kill one and see the import check fail.

You need Linux and Bun 1.3.13 or newer. Monoripper is tested on 1.3.13, 1.4.5 and 1.5.0; for production [use 1.4.4 or newer](limitations.md#platforms).

## 1. Install

In a new or existing Bun project:

```sh
bun add monoripper
bun add -d typescript@5.9.3
```

`typescript` is used only by [`check`](cli.md#check) and [`pack`](cli.md#pack). If you do not install Elysia, keep `skipLibCheck: true` in `tsconfig.json`, because the SDK types mention it. `bun init` sets that already.

## 2. Write two contexts

```ts
// contexts/user.ts
import { defineContext } from 'monoripper'

export default defineContext({
  create: ({ serve }) => serve({
    routes: { '/api/user/status': { GET: () => Response.json({ context: 'user', pid: process.pid }) } },
  }),
})
```

```ts
// contexts/billing.ts
import { defineContext } from 'monoripper'

export default defineContext({
  create: ({ serve }) => serve({
    routes: { '/api/billing/status': { GET: () => Response.json({ context: 'billing', pid: process.pid }) } },
  }),
})
```

`serve()` takes the same `routes`, `fetch`, `websocket` and `error` you would pass to `Bun.serve()`. Do not call `Bun.serve()` yourself. For Elysia see [Contexts](contexts.md#elysia).

## 3. Declare what each one owns

```ts
// monoripper.app.ts
import { defineApp } from 'monoripper'

export default defineApp({
  project: 'shop',
  contexts: {
    user: { entry: './contexts/user.ts', owns: [{ method: '*', path: '/api/user/*' }] },
    billing: { entry: './contexts/billing.ts', owns: [{ method: '*', path: '/api/billing/*' }] },
  },
})
```

The manifest holds declarations only. Do not import context modules here, or a disabled context would load anyway.

## 4. Configure and start

```ts
// monoripper.config.ts
import { defineConfig } from 'monoripper'

export default defineConfig({
  app: './monoripper.app.ts',
  initial: { user: { replicas: 2 } },
  http: { host: '127.0.0.1', port: 3000 },
  control: { host: '127.0.0.1', port: 50051, tokenEnv: 'MONORIPPER_CONTROL_TOKEN' },
})
```

`control` turns on the API that `scale` and `status` use. It needs a secret of 32 to 512 characters:

```sh
export MONORIPPER_CONTROL_TOKEN="$(bun -e 'console.log(crypto.randomUUID()+crypto.randomUUID())')"
echo "$MONORIPPER_CONTROL_TOKEN"   # you need it in the second terminal
bunx monoripper serve --config monoripper.config.ts
```

With `control` set, state is saved in `.monoripper/`. Add that directory to `.gitignore`.

## 5. Send requests

In a second terminal:

```console
$ curl http://127.0.0.1:3000/api/user/status
{"context":"user","pid":2485895}
$ curl http://127.0.0.1:3000/api/user/status
{"context":"user","pid":2485906}
$ curl http://127.0.0.1:3000/api/billing/status
{"error":"CONTEXT_UNAVAILABLE"}
```

Two PIDs, because `user` has two replicas. `billing` is declared but was not in `initial`, so it has none and returns 503. A path nobody owns returns 404 `NOT_FOUND`.

## 6. Start the second context

Export the same token in this terminal, then:

```sh
bunx monoripper scale --controller 127.0.0.1:50051 --project shop --context billing --replicas 1 --wait
curl http://127.0.0.1:3000/api/billing/status
```

## 7. Kill it

```sh
kill -9 <pid from the last response>
sleep 1
curl http://127.0.0.1:3000/api/billing/status
bunx monoripper status --controller 127.0.0.1:50051 --project shop
```

The PID is different and `status` shows `"restarts":1` for `billing`. The count returns to 0 after a minute without another crash. If a context keeps crashing, the pauses between attempts grow; see [recovery](control.md#recovery).

Stop the runtime with Ctrl+C and start it again. `billing` comes back with one replica, because the count you set with `scale` was saved. From now on `initial` is ignored for this state directory.

## 8. Break the boundary

Add `import './user'` at the top of `contexts/billing.ts` and run the check:

```console
$ bunx monoripper check --app monoripper.app.ts
/home/you/shop/contexts/billing.ts:1:1 IMPORT_BOUNDARY_VIOLATION: billing cannot import user: ./user; move shared logic into a shared module
{"status":"FAIL","diagnostics":[{"code":"IMPORT_BOUNDARY_VIOLATION",...}]}
```

It exits with 1. The readable line goes to stderr and the JSON to stdout. Put the check in your CI, since `serve` does not run it for you. Without the import it prints `Import boundaries: PASS` and `{"status":"PASS","diagnostics":[]}`.

## Next

- [Concepts](concepts.md) if you want to know what just happened
- [Contexts](contexts.md) for resources, background jobs and calls between contexts
- [Releases](releases.md) to deploy one context without touching the other

---

[All documentation](README.md) · [Concepts](concepts.md) →
