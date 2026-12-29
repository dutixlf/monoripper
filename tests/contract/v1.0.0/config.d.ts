import { BlockList } from 'node:net';
import { type AppDefinition, type ReleaseRuntimeConfig, type ReleaseServeOptions, type RuntimeSettings, type ServeOptions } from './definitions.js';
type Settings = RuntimeSettings & {
    app?: unknown;
    release?: unknown;
    registry?: ReleaseRuntimeConfig['registry'];
};
export declare function assertKeys(value: unknown, allowed: readonly string[], label: string): asserts value is Record<string, unknown>;
export declare function validateRuntimeConfig(config: Settings): void;
/** Parses IP and CIDR entries; IPv4-mapped IPv6 peers are normalized before lookup. */
export declare function trustedProxyList(entries: unknown): BlockList;
export declare function loadApp(filename: string): Promise<{
    app: AppDefinition;
    root: string;
}>;
/** Trusted TypeScript/JavaScript source-mode config. No automatic file discovery or config-file watch. */
export declare function loadConfig(filename: string, overrides?: Partial<RuntimeSettings>): Promise<ServeOptions>;
/** Loads a source-mode (`app`) or release-mode (`release`) config. */
export declare function loadRuntimeConfig(filename: string, overrides?: Partial<RuntimeSettings>): Promise<ServeOptions | ReleaseServeOptions>;
export {};
