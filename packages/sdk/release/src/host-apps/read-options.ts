export interface HostAppsReadOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * A pause that ends early, with the caller's reason, when its signal aborts.
 * Production waits with `waitForHostAppsRead`; a test injects one whole function
 * of this shape, so every pause in a host-apps read runs the same code path.
 */
export type HostAppsSleep = (milliseconds: number, signal?: AbortSignal) => Promise<void>;

export function waitForHostAppsRead(
  milliseconds: number,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve();
    };
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(signal?.reason ?? new Error('Host apps read cancelled'));
    };
    const timer = setTimeout(finish, milliseconds);
    signal?.addEventListener('abort', abort, { once: true });
  });
}
