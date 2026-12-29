import type { AutoscalePolicy, ControlStatus, Operation, SetContextRequest } from './control-types.js';
export interface ControlClientOptions {
    address: string;
    token: string;
    project: string;
    environment?: string;
    timeoutMs?: number;
    /** Required for non-loopback controllers. `ca` is a PEM bundle for a private CA; `serverName` overrides the verified name. */
    tls?: {
        ca?: string;
        serverName?: string;
    };
}
export interface ControlClient {
    getStatus(): Promise<ControlStatus>;
    setContext(input: Omit<SetContextRequest, 'project' | 'environment'>): Promise<Operation>;
    getOperation(id: string): Promise<Operation>;
    waitOperation(id: string, timeoutMs?: number): Promise<Operation>;
    /** Enables (policy) or disables (undefined) bounded autoscaling for one context. */
    setAutoscale(context: string, policy?: AutoscalePolicy): Promise<{
        context: string;
        policy?: AutoscalePolicy;
        revision: number;
    }>;
    close(): void;
}
export declare function createControlClient(options: ControlClientOptions): ControlClient;
