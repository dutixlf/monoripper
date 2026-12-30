# Cluster and autoscaling

One controller can run replicas on other machines through node agents. The gateway stays on the controller, and all public traffic goes through it.

[examples/cluster](../examples/cluster/README.md) runs the whole setup on one machine.

## Add a node

You need [release mode](releases.md#run-from-a-release), a registry both machines can reach, a private CA with a certificate for the controller and for each agent, and one shared secret of 32 to 512 characters.

On the controller:

```ts
  cluster: {
    host: '10.0.0.1', port: 7400, tokenEnv: 'MONORIPPER_CLUSTER_TOKEN',
    tls: { certFile: './controller.crt', keyFile: './controller.key' },
    caFile: './ca.crt',
  },
```

On the other machine, write a [node config](configuration.md#node-agent) and start the agent:

```sh
bunx monoripper node --config node.config.ts
```

`status` now lists it under `nodes`, and replicas show which `node` they run on.

An agent needs a Bun version that [accepts your releases](releases.md#which-runtimes-accept-a-release), and the same Monoripper version as the controller. Replicas listen on the agent's loopback; the gateway reaches them through the agent.

Both sides check the other's [certificate](#certificates) and the shared secret. Anyone holding that secret is fully trusted, so keep the cluster port on a private network. The reasons are in [ADR 0003](../specs/adr/0003-cluster-trust.md).

## Placement

A new replica goes to the machine with the fewest replicas among those that are healthy, compatible with the release and have a free slot. The controller's own machine counts too; set `capacity.maxReplicas: 0` there to make it gateway-only. If nothing fits, you get `CAPACITY_EXCEEDED`.

A node that is unreachable, full, stopping or cut off from its registry is skipped for one `cluster.heartbeatTimeoutMs`, and the next one is tried. Replicas that a previous controller left on a node use its slots until the agent has stopped them.

## Node ids

Each agent needs its own `id`. An agent that restarts at the same `advertise` address takes its id over at once. While an agent is alive, a second one with the same id and another address is refused with `NODE_ID_IN_USE` and stops its replicas. It can join once the first one has left or timed out.

A node that has been silent for 24 hours disappears from `status`.

## Heartbeats

An agent sends a heartbeat every second by default, and at least four per `heartbeatTimeoutMs` of the controller. One that gets no answer does not hold back the next. Time in which the controller process itself did not run does not count as silence of its nodes.

While the controller is unreachable, agents keep their replicas running and keep trying. The agent reports `controller_connected` and `controller_unavailable` with a reason in its output.

## Partitions

When a node's heartbeats stop for `cluster.heartbeatTimeoutMs`, its replicas leave routing and replacements start elsewhere. Their WebSockets close with 1012. Responses that have already started go on as long as the connection works. When the node comes back, it stops the replicas that were replaced. A restarted controller stops every replica it did not assign.

A silent node is not necessarily dead. Until it reconnects, its processes may still run, so a context can briefly have more copies than you asked for. A job that must never run twice needs a lock outside Monoripper.

## Stop a node

On SIGTERM the agent first leaves the cluster, so new requests go to other nodes and WebSockets close with 1001. Then it lets running requests finish within the controller's `lifecycle.shutdownTimeoutMs`. Replacements start where there is room; without room, `status` shows `CAPACITY_EXCEEDED` until a node has a free slot.

If the agent is killed with SIGKILL, its replicas notice and exit within the same limit, unless their event loop is blocked.

## Certificates

Certificates are read at startup. Every connection checks the CA, the validity and the name: the controller's certificate must cover the host in `controller.url`, and an agent's the host in `advertise`. IP addresses need an IP entry in `subjectAltName`. `NODE_TLS_REJECT_UNAUTHORIZED=0` does not turn these checks off.

To replace a certificate, replace the files and restart the process. To change the CA:

1. Put the old and the new CA into every `caFile`, one PEM file with both, and restart.
2. Replace the certificates and restart.
3. Remove the old CA and restart.

Restart agents one at a time, so that their replicas can move to the other nodes. Restarting the controller interrupts traffic.

An expired certificate shows as `controller_unavailable` in the agent's output or as an unhealthy node in `status`.

## Upgrade Monoripper

Upgrade the controller and all agents together. The heartbeat format can change between versions, and a controller refuses heartbeats it does not understand. It did change between 0.2.0 and 1.0.0. Between 1.0, 1.1 and 1.2 it did not, see [upgrading](upgrading.md#from-10-to-11).

## Autoscaling

```sh
bunx monoripper autoscale --controller 127.0.0.1:50051 --project shop --context user --min 1 --max 6 --target-in-flight 8
```

The measure is requests in flight at the gateway, not CPU. The autoscaler aims for `--target-in-flight` requests per replica.

It scales up when the average over 10 seconds needs more replicas, to `ceil(average / target)`. It scales down only when the peak over the last 60 seconds would fit into fewer. After a change, or one that failed, it waits 30 seconds, and one change adds or removes at most 2 replicas. It stays between `--min` and `--max` and within the free slots, and it does nothing on stale data or while another operation is active. The timings are [configurable](configuration.md#other-options).

The policy is saved and survives restarts. `--min` is at least 1, so it never turns a context off. While it is active, `scale` returns `AUTOSCALE_ACTIVE`; deploys work and keep the current count. To take over by hand:

```sh
bunx monoripper autoscale --controller 127.0.0.1:50051 --project shop --context user --disable
```

Autoscaling does not need a cluster. On one machine it is limited by `capacity.maxReplicas`.

---

← [Releases](releases.md) · [All documentation](README.md) · [Operations](operations.md) →
