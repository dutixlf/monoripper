/**
 * Settles a promise into its error. `expect(promise).rejects` blocks the event loop until the promise settles; on Bun 1.4.0–1.4.5
 * a node:http2 session whose callback led to that wait reads nothing meanwhile, so control calls run into their deadline.
 */
export const failure = <E = { code: number | string; details: string; message: string }>(promise: Promise<unknown>): Promise<E> =>
  promise.then(() => { throw new Error('Call unexpectedly succeeded') }, (error: unknown) => error as E)
