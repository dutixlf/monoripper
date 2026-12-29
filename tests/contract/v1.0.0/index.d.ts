export * from './definitions.js';
export { serve, type Runtime } from './runtime.js';
export { checkApp, type ImportDiagnostic } from './check.js';
export { loadConfig, loadRuntimeConfig } from './config.js';
export { requestClientAddress } from './client-ip.js';
export { requestContext, services, type RequestContext } from './request-context.js';
import { serve } from './runtime.js';
import type { RegistryConfig } from './registry.js';
export type { AutoscalePolicy, ControlStatus, NodeStatus, Operation, OperationStep, SetContextRequest, WorkerStatus } from './control-types.js';
export type { ControlClient, ControlClientOptions } from './control-client.js';
export type { PackResult, ReleaseManifest } from './release.js';
export type { Registry, RegistryConfig } from './registry.js';
export type { RegistryEndpoint } from './registry-client.js';
export declare function connectControl(options: import('./control-client.js').ControlClientOptions): Promise<import("./control-client").ControlClient>;
/** Builds a deterministic release archive from an app manifest. */
export declare function pack(options: {
    app: string;
    out: string;
    label?: string;
    signal?: AbortSignal;
}): Promise<import("./release").PackResult>;
/** Uploads a release archive; repeating identical bytes is safe. */
export declare function publishRelease(endpoint: import('./registry-client.js').RegistryEndpoint, archive: Uint8Array): Promise<{
    created: boolean;
    bytes: number;
    label?: string | undefined;
    project: string;
    digest: string;
}>;
export declare function startRegistry(config: RegistryConfig): Promise<import("./registry").Registry>;
export declare const defineRegistry: (config: RegistryConfig) => RegistryConfig;
export type { NodeAgent, NodeConfig } from './node-agent.js';
export declare const defineNode: (config: import("./node-agent").NodeConfig) => import("./node-agent").NodeConfig;
/** Runs a node agent in this process; `monoripper node --config` is the CLI equivalent. */
export declare function startNode(config: import('./node-agent.js').NodeConfig): Promise<import("./node-agent").NodeAgent>;
export declare const monoripper: {
    serve: typeof serve;
};
