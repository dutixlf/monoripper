# WebSockets and streaming

Clients connect to the normal public port. The gateway relays each socket to one replica and keeps it there.

## Serve a socket

The upgrade request is a `GET`, so the context needs a `GET` or `*` rule for the path:

```ts
live: { entry: './contexts/live.ts', owns: [{ method: 'GET', path: '/api/live/*' }] },
```

With `Bun.serve()` options:

```ts
import { defineContext } from 'monoripper'

export default defineContext({
  create: ({ serve }) => serve({
    fetch: (request, server) => server.upgrade(request, { data: { joined: Date.now() } })
      ? undefined
      : new Response('Upgrade required', { status: 426 }),
    websocket: {
      data: {} as { joined: number },
      message(ws, message) { ws.send(message) },
    },
  }),
})
```

With Elysia, put `.ws()` in a typed plugin and mount it, so inference keeps working:

```ts
import { Elysia } from 'elysia'
import { defineContext } from 'monoripper'

const live = new Elysia().ws('/api/live/updates', {
  open(ws) { ws.subscribe('servers'); ws.send({ type: 'hello' }) },
  message(ws, message) { ws.send(message) },
})

export default defineContext({ create: ({ app }) => app.use(live) })
```

A version you can run is in [examples/websocket](../examples/websocket/README.md).

## Broadcasting

`ws.publish()` reaches subscribers on the same replica only. With several replicas, get the event to each of them, for example with PostgreSQL `LISTEN/NOTIFY` in a [resource](contexts.md#resources), and publish locally.

## Limits

```ts
http: { websocket: { maxMessageBytes: 1048576, maxConnections: 1024, idleTimeoutSeconds: 120, maxBufferedBytes: 4194304 } }
```

These are the defaults. They replace whatever the context sets.

## Handshake

The gateway connects to the replica before it accepts the client. Path, query, subprotocol, cookies, authorization and other end-to-end headers are passed on. Headers from the replica's 101 response, such as `Set-Cookie`, reach the client. `requestClientAddress()` works on the upgrade request.

The replica picks the subprotocol. If it picks none, the first one offered is used, as with a plain Bun server.

| Case | Client gets |
| --- | --- |
| The replica refuses, for example with 401 | That status, its headers and up to 64 KiB of body |
| Nobody owns the path | 404 |
| Malformed handshake | 400 `INVALID_UPGRADE` |
| An upgrade to something other than WebSocket | 501 `UPGRADE_NOT_SUPPORTED` |
| Too many sockets | 503 `WEBSOCKET_LIMIT` |
| The replica cannot be reached | 502 |
| Slower than `lifecycle.requestTimeoutMs` | 504 |

The request timeout covers the handshake only. An open socket can live as long as it likes.

## Close codes

| Code | Meaning | Reconnect |
| --- | --- | --- |
| 1001 | The replica is draining or the runtime is stopping | yes |
| 1009 | A message was larger than `maxMessageBytes` | no, send less |
| 1011 | Invalid frame from the replica, or an internal relay error | yes |
| 1012 | The replica exited or went silent | yes |
| 1013 | A buffer was full | yes, after a pause |

Codes and reasons sent by your own code pass through in both directions.

A client message over twice `maxMessageBytes` is cut off by Bun itself before the relay sees it, so the client sees 1006 instead of 1009.

## Backpressure and memory

When a client is slow, the relay stops reading from the replica until the client catches up. Each place where data can pile up is capped at `maxBufferedBytes`: the gateway's client buffer, the relay's queues and the replica's send buffer. A socket that goes over is closed with 1013. Messages are not dropped.

The worst case per socket is about three times `maxBufferedBytes` plus kernel buffers. Plan for `maxConnections × maxBufferedBytes × 3`. With the defaults that is 12 GiB, so lower the limits on a small machine.

## Keepalive

The gateway pings idle clients and the relay pings the replica. A peer that says nothing for `idleTimeoutSeconds` is closed. Compression is not negotiated.

## Streaming and SSE

HTTP responses stream through without buffering, Server-Sent Events included. They are still ordinary requests, and `lifecycle.requestTimeoutMs` limits the whole response, 30 seconds by default. For connections that stay open, use a WebSocket.

## Conformance

The relay's replica-side client passes 301 cases of the [Autobahn TestSuite](https://github.com/crossbario/autobahn-testsuite), compression excluded. How to run them is in [development](development.md#test-suites). Metrics for sockets are in [operations](operations.md#metrics).

---

← [Contexts](contexts.md) · [All documentation](README.md) · [Control and state](control.md) →
