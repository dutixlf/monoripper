import { type ReleaseServeOptions, type ServeOptions } from './definitions.js';
import type { AutoscalePolicy, ControlStatus, Operation, SetAutoscaleRequest, SetContextRequest, WorkerStatus } from './control-types.js';
export interface Runtime {
    readonly url: URL;
    readonly controlAddress?: string;
    readonly adminUrl?: URL;
    /** HTTPS endpoint node agents connect to, when `cluster` is configured. */
    readonly clusterUrl?: URL;
    status(): WorkerStatus[];
    getStatus(): ControlStatus;
    setContext(input: SetContextRequest): Promise<Operation>;
    /** Enables (policy) or disables (no policy) autoscaling for one context; manual scaling is then rejected. */
    setAutoscale(input: SetAutoscaleRequest): Promise<{
        context: string;
        policy?: AutoscalePolicy;
        revision: number;
    }>;
    getOperation(id: string): Operation;
    waitOperation(id: string, timeoutMs?: number): Promise<Operation>;
    stop(): Promise<void>;
}
export declare function serve(input: ServeOptions | ReleaseServeOptions): Promise<Runtime>;
