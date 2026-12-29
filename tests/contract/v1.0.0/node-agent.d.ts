import { type RuntimeOptions } from './definitions.js';
export interface NodeConfig {
    /** Stable node name, unique in the cluster. */
    id: string;
    project: string;
    environment?: string;
    /** The controller's cluster endpoint (HTTPS) and the shared cluster credential. */
    controller: {
        url: string;
        tokenEnv: string;
        caFile: string;
    };
    /** This agent's private HTTPS listener; worker ports stay on loopback. */
    listen: {
        host?: string;
        port?: number;
        tls: {
            certFile: string;
            keyFile: string;
        };
    };
    /** HTTPS URL the controller and gateway use to reach `listen`. */
    advertise: string;
    /** Release origin; the agent downloads only digests the controller assigns. */
    registry?: {
        url: string;
        tokenEnv: string;
        caFile?: string;
    };
    dataDir: string;
    capacity?: {
        maxReplicas?: number;
    };
    /** Pause between heartbeats. Default 1000; shortened to a quarter of the controller's `heartbeatTimeoutMs` if longer. */
    heartbeatMs?: number;
    /** Keep equal to the controller's limits; the agent relays WebSockets with them. */
    http?: {
        websocket?: NonNullable<RuntimeOptions['http']>['websocket'];
    };
    logging?: RuntimeOptions['logging'];
    env?: Record<string, string>;
}
export interface NodeAgent {
    readonly url: URL;
    stop(): Promise<void>;
}
export declare function validateNodeConfig(config: NodeConfig): void;
export declare function loadNodeConfig(filename: string): Promise<NodeConfig>;
/**
 * A node agent: starts assigned replicas from verified releases, proxies authenticated gateway traffic to their loopback
 * ports, relays their services calls to the controller, and reports liveness. It never decides placement itself.
 */
export declare function startNode(input: NodeConfig): Promise<NodeAgent>;
