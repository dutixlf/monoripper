import { type BlockList } from 'node:net';
export declare function isTrustedPeer(list: BlockList | undefined, peer: string | undefined): boolean;
/** Walks X-Forwarded-For from the right and returns the first hop that is not a trusted proxy. */
export declare function clientAddress(list: BlockList | undefined, peer: string | undefined, headers: Headers): string | undefined;
export declare function stripForwarding(headers: Headers): void;
/** Client address as resolved by the gateway; the header cannot be supplied by external clients. */
export declare function requestClientAddress(request: Request): string | undefined;
