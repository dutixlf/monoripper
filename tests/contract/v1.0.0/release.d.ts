import { type AppDefinition, type Ownership } from './definitions.js';
import { type ArchiveFile, type ArchiveLimits } from './archive.js';
/** Bumped when the worker/SDK contract a release relies on changes incompatibly. */
export declare const RELEASE_ABI = 1;
/** `elysia` is present only when release code imports it; the runtime must then supply the same version. */
export interface ReleaseCompatibility {
    bun: string;
    monoripper: number;
    elysia?: string;
    platform: string;
    arch: string;
}
export interface ReleaseManifest {
    schemaVersion: 1;
    project: string;
    label?: string;
    compatibility: ReleaseCompatibility;
    contexts: Record<string, {
        entry: string;
        owns: Ownership[];
        resources?: string[];
    }>;
    resources?: Record<string, {
        entry: string;
        contexts: string[];
    }>;
}
export interface PackResult {
    project: string;
    digest: string;
    label?: string;
    bytes: number;
    file: string;
}
export declare const packageRoot: string;
export declare function runtimeVersion(): string;
/** Directory of the Elysia copy this runtime loads, if installed; releases share it instead of bundling their own. */
export declare function elysiaDirectory(): string | undefined;
export declare function runtimeCompatibility(): ReleaseCompatibility;
/**
 * Why a release cannot run on a runtime, or undefined if it can. Bun may be newer within the same major version, so
 * upgrading it does not strand deployed releases; everything else must match exactly.
 */
export declare function incompatibility(release: ReleaseCompatibility, runtime: Partial<ReleaseCompatibility> | undefined): string | undefined;
export declare function assertCompatible(manifest: ReleaseManifest): void;
export declare function validateReleaseManifest(manifest: unknown, files?: Set<string>): asserts manifest is ReleaseManifest;
/** Validates a complete archive in memory; nothing is written. */
export declare function inspectRelease(bytes: Uint8Array, limits?: ArchiveLimits): {
    digest: string;
    manifest: ReleaseManifest;
    files: Map<string, ArchiveFile>;
};
/** Runtime app definition for an extracted release. Entries become absolute paths inside the read-only release directory. */
export declare function releaseApp(manifest: ReleaseManifest, directory: string): AppDefinition;
/**
 * Bundles every context and resource entry with shared chunks into a deterministic archive. Elysia, when imported, and the
 * Monoripper SDK stay external and are supplied by the runtime; any other import must be bundled or be a Bun/Node builtin.
 */
export declare function pack(options: {
    app: string;
    out: string;
    label?: string; /** Stops the bundler and removes temporary files. */
    signal?: AbortSignal;
}): Promise<PackResult>;
