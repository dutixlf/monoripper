export interface RegistryConfig {
    /** Persistent storage for published archives. Resolved relative to the config file. */
    dataDir: string;
    http?: {
        host?: string;
        port?: number;
        tls?: {
            certFile: string;
            keyFile: string;
        };
    };
    /** Each project has a separate read (runtime) and write (CI) credential, read from the named environment variables. */
    projects: Record<string, {
        readTokenEnv: string;
        writeTokenEnv: string;
    }>;
    limits?: {
        maxArchiveBytes?: number;
        maxExtractedBytes?: number;
        maxEntries?: number;
    };
}
export interface Registry {
    readonly url: URL;
    stop(): Promise<void>;
}
export declare function validateRegistryConfig(config: RegistryConfig): void;
export declare function loadRegistryConfig(filename: string): Promise<RegistryConfig>;
/**
 * Immutable content-addressed release storage. Uploads stream into a bounded private temp file, must match their digest,
 * must be a valid release of the addressed project, and commit with one atomic directory rename.
 */
export declare function startRegistry(input: RegistryConfig): Promise<Registry>;
