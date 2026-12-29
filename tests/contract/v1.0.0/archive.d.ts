export interface ArchiveFile {
    path: string;
    data: Uint8Array;
    executable?: boolean;
}
export interface ArchiveLimits {
    maxArchiveBytes: number;
    maxExtractedBytes: number;
    maxEntries: number;
    maxPathLength: number;
}
export declare const defaultArchiveLimits: ArchiveLimits;
/** Relative POSIX path without empty, `.` or `..` segments, control characters or backslashes. */
export declare function safeArchivePath(path: string, maxLength?: number): boolean;
/** Deterministic ustar + gzip: sorted regular files, zero mtime/uid/gid, fixed modes, no owner names. */
export declare function createArchive(files: ArchiveFile[]): Uint8Array<ArrayBuffer>;
/**
 * Reads only regular files and directories. Links, devices, FIFOs, pax/GNU extensions, unsafe or duplicate paths,
 * and anything beyond the limits are rejected before any byte reaches the filesystem.
 */
export declare function readArchive(compressed: Uint8Array, limits?: ArchiveLimits): Map<string, ArchiveFile>;
export declare function sha256Digest(bytes: Uint8Array): string;
export declare const validDigest: (digest: unknown) => digest is string;
