export interface RegistryEndpoint {
    url: string;
    token: string; /** PEM bundle for a private CA. */
    ca?: string;
}
/** HTTPS, or plain HTTP to loopback only. No embedded credentials, query or fragment. */
export declare function registryBase(url: string): URL;
export declare function validToken(token: unknown): token is string;
export declare function publishRelease(endpoint: RegistryEndpoint, archive: Uint8Array): Promise<{
    created: boolean;
    bytes: number;
    label?: string | undefined;
    project: string;
    digest: string;
}>;
export interface PublishedRelease {
    digest: string;
    label: string | null;
    bytes: number;
    publishedAt: string;
    damaged?: boolean;
}
/** Published releases of a project, newest first. */
export declare function listReleases(endpoint: RegistryEndpoint, project: string): Promise<{
    project: string;
    releases: PublishedRelease[];
}>;
/** Deletes one published release; needs the write credential. `deleted` is false when it was already absent. */
export declare function deleteRelease(endpoint: RegistryEndpoint, project: string, digest: string): Promise<{
    project: string;
    digest: string;
    deleted: boolean;
}>;
/**
 * Downloads into memory up to `maxBytes`, then verifies the digest. An interrupted download leaves nothing behind, and a
 * registry that stops sending data for `stallTimeoutMs` ends it, so a hung registry cannot block deployments for long.
 */
export declare function downloadRelease(endpoint: RegistryEndpoint, project: string, digest: string, maxBytes: number, options?: {
    signal?: AbortSignal;
    stallTimeoutMs?: number;
}): Promise<Uint8Array>;
