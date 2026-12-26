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

Both sides check the other's certificate and the shared secret. Anyone holding that secret is fully trusted, so keep the cluster port on a private network. The reasons are in [ADR 0003](../specs/adr/0003-cluster-trust.md).

## Placement

A new replica goes to the machine with the fewest replicas among those that are healthy, compatible with the release and have a free slot. The controller's own machine counts too; set `capacity.maxReplicas: 0` there to make it gateway-only. If nothing fits, you get `CAPACITY_EXCEEDED`.

## Partitions

When a node's heartbeats stop for `cluster.heartbeatTimeoutMs`, its replicas leave routing and replacements start elsewhere. When the node comes back, it stops the replicas that were replaced. A restarted controller stops every replica it did not assign.

A silent node is not necessarily dead. Until it reconnects, its processes may still run, so a context can briefly have more copies than you asked for. A job that must never run twice needs a lock outside Monoripper.

## Autoscaling

```sh
bunx monoripper autoscale --controller 127.0.0.1:50051 --project shop --context user --min 1 --max 6 --target-in-flight 8
```

The measure is requests in flight at the gateway, not CPU. The autoscaler aims for `--target-in-flight` requests per replica.

It scales up when the average over 10 seconds needs more replicas, to `ceil(average / target)`. It scales down only when the peak over the last 60 seconds would fit into fewer. After a change it waits 30 seconds, and one change adds or removes at most 2 replicas. It stays between `--min` and `--max` and within the free slots, and it does nothing on stale data or while another operation is active. The timings are [configurable](configuration.md#other-options).

The policy is saved and survives restarts. `--min` is at least 1, so it never turns a context off. While it is active, `scale` returns `AUTOSCALE_ACTIVE`; deploys work and keep the current count. To take over by hand:

```sh
bunx monoripper autoscale --controller 127.0.0.1:50051 --project shop --context user --disable
```

Autoscaling does not need a cluster. On one machine it is limited by `capacity.maxReplicas`.

---

← [Releases](releases.md) · [All documentation](README.md) · [Operations](operations.md) →
