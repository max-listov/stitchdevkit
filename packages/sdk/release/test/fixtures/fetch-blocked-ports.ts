/**
 * The highest port the Fetch standard blocks. Next refuses to listen on a blocked port
 * (`Bad port: "1723" is reserved for pptp`) and Chromium refuses to open one
 * (`net::ERR_UNSAFE_PORT at http://localhost:1719/`), and on a host whose ephemeral range starts at
 * 1024 the OS issues them: seventeen of the blocked ports lie between 1024 and this one, and a run
 * that drew one ended as a PM2 restart loop of the web process or a red browser probe.
 */
export const HIGHEST_BLOCKED_PORT = 10_080;

/** A listener on a port the OS issued (`start` binds port 0), drawn again while a browser would refuse it. */
export function aboveBlockedPorts<
  Listener extends { port: number | undefined; stop(force?: boolean): unknown },
>(start: () => Listener): Listener {
  for (let draw = 0; draw < 64; draw += 1) {
    const listener = start();
    if ((listener.port ?? 0) > HIGHEST_BLOCKED_PORT) return listener;
    listener.stop(true);
  }
  throw new Error('No port above the blocked ports was issued in 64 draws');
}
