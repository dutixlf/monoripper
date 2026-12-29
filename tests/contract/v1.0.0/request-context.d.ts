import { type Services } from './definitions.js';
export interface RequestContext {
    traceId: string;
    requestId: string;
    /** Local epoch milliseconds by which the gateway expects response headers; a response body may take longer. */
    deadline: number;
    /** Calling context for `services.fetch` requests; absent for public ingress. */
    caller?: string;
    claims: Record<string, string>;
}
export declare const traceRule: RegExp;
export declare const claimName: RegExp;
export declare const newTraceId: () => string;
/** W3C traceparent trace-id when valid and non-zero, otherwise a new random id. */
export declare function traceFrom(headers: Headers): string;
/** JSON escapes keep the internal header ASCII even for non-Latin claim values. */
export declare const claimsHeader: (claims: Record<string, string>) => string;
/** Parses the claim header; anything malformed yields no claims rather than partial trust. */
export declare function parseClaims(value: string | null, allowed?: readonly string[]): Record<string, string>;
/**
 * The gateway's request envelope. The headers are trusted only inside a worker: the gateway removes
 * them from external requests and workers reject requests without the internal credential.
 */
export declare function requestContext(request: Request): RequestContext;
/** Calls other contexts from inside a replica; the runtime supplies the listener URL and credential through the environment. */
export declare const services: Services;
