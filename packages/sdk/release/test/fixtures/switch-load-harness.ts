import { HandoffSystemdDriver, seedStandbyUnits } from './systemd-handoff-fixture.ts';

const SWITCH_LOAD_CLIENTS = 16;
/** How long a role is down between the previous release stopping and the next one listening. */
export const SWITCH_RESTART_GAP_MS = 400;
export const SWITCH_LOAD_HOST = 'api.example.invalid';

/** Takes a port and drops every connection to it: for a client the role behind it is down. */
function holdPort(port: number) {
  return Bun.listen({
    hostname: '127.0.0.1',
    port,
    socket: {
      open(socket) {
        socket.terminate();
      },
      data() {},
    },
  });
}

/**
 * The roles' listeners by unit, each answering `GET /ready` with its configured readiness status
 * and `POST /` with its configured body while counting every `x-id`.
 *
 * The ports stay with this process for the whole test: held before a role starts, between its stop
 * and its next start, and after it. On a host whose ephemeral range covers every port, one let go
 * is taken by any outgoing connection, and the role then fails to listen.
 */
export class SwitchListeners {
  readonly seen = new Map<string, number>();
  private readonly servers = new Map<string, ReturnType<typeof Bun.serve>>();
  private readonly held = new Map<number, ReturnType<typeof holdPort>>();

  /** A port of this test, held until a unit listens on it. */
  issue(): number {
    const holder = holdPort(0);
    this.held.set(holder.port, holder);
    return holder.port;
  }

  open(
    unit: string,
    port: number,
    options: {
      readyStatus?: number;
      responseBody?: string;
      fetch?: (request: Request) => Promise<Response> | Response;
    } = {},
  ): void {
    if (this.servers.has(unit)) throw new Error(`${unit} already listens`);
    const readyStatus = options.readyStatus ?? 200;
    const responseBody = options.responseBody ?? 'A';
    const customFetch = options.fetch;
    this.held.get(port)?.stop(true);
    this.held.delete(port);
    this.servers.set(
      unit,
      Bun.serve({
        hostname: '127.0.0.1',
        port,
        idleTimeout: 0,
        fetch: (request) => {
          if (customFetch) return customFetch(request);
          const url = new URL(request.url);
          if (url.pathname === '/ready') {
            return new Response(readyStatus === 200 ? 'ok' : 'unhealthy', {
              status: readyStatus,
            });
          }
          const id = request.headers.get('x-id');
          if (id !== null) this.seen.set(id, (this.seen.get(id) ?? 0) + 1);
          return new Response(responseBody);
        },
      }),
    );
  }

  close(unit: string): void {
    const server = this.servers.get(unit);
    if (server === undefined) return;
    const { port } = server;
    server.stop(true);
    this.servers.delete(unit);
    if (port !== undefined) this.held.set(port, holdPort(port));
  }

  closeAll(): void {
    for (const server of this.servers.values()) server.stop(true);
    this.servers.clear();
    for (const holder of this.held.values()) holder.stop(true);
    this.held.clear();
  }
}

/** Fake systemd driver whose units open and close real HTTP listeners on start and stop. */
export class SwitchListeningDriver extends HandoffSystemdDriver {
  standbyContext: { releaseRoot: string; stateRoot: string } | null = null;
  failStopFor: string | null = null;
  readyStatusFor: ((unit: string, sha: string) => number) | null = null;
  bodyFor: ((unit: string, sha: string) => string) | null = null;
  fetchFor:
    | ((
        unit: string,
        sha: string,
      ) => ((request: Request) => Promise<Response>) | undefined)
    | null = null;

  constructor(
    readonly listeners: SwitchListeners,
    readonly canonical: { API_PORT: string; WEB_PORT: string },
    readonly standby: { API_PORT: string; WEB_PORT: string },
  ) {
    super();
  }

  private portOf(unit: string): number | null {
    const [name, kind] = unit.replace(/\.service$/, '').split('-');
    const ports = kind === 'standby' ? this.standby : this.canonical;
    if (name === 'api') return Number(ports.API_PORT);
    if (name === 'web') return Number(ports.WEB_PORT);
    return null;
  }

  override async start(unit: string): Promise<void> {
    const name = ['api', 'web'].find((one) => unit === `${one}-standby.service`);
    if (name && this.standbyContext) {
      this.calls.push(`start:${unit}`);
      seedStandbyUnits({
        driver: this,
        ...this.standbyContext,
        standbyPorts: this.standby,
        targets: [name === 'api' ? ['api', 'API_PORT', 8101] : ['web', 'WEB_PORT', 8102]],
        startedAt: 500_000,
      });
    } else {
      await super.start(unit);
      // sleeps: the restart gap a role without a switch leaves its clients in; the direct load must meet it.
      if (this.portOf(unit) !== null) await Bun.sleep(SWITCH_RESTART_GAP_MS);
    }
    const port = this.portOf(unit);
    if (port !== null) {
      const sha = this.units.get(unit)?.env.DEVKIT_RELEASE_SHA ?? '';
      const customFetch = this.fetchFor?.(unit, sha);
      this.listeners.open(unit, port, {
        readyStatus: this.readyStatusFor?.(unit, sha) ?? 200,
        responseBody: this.bodyFor?.(unit, sha) ?? 'A',
        ...(customFetch ? { fetch: customFetch } : {}),
      });
    }
  }

  override async stop(unit: string): Promise<void> {
    if (this.failStopFor === unit) {
      this.calls.push(`stop-failed:${unit}`);
      throw new Error(`injected standby stop failure for ${unit}`);
    }
    await super.stop(unit);
    this.listeners.close(unit);
  }
}

/** Concurrent POST load generator measuring failures, bodies, and max per-request latency. */
export function runSwitchLoad(
  url: string,
  host: string,
  prefix: string,
  options: { clients?: number; acceptedBodies?: readonly string[] } = {},
) {
  let running = true;
  let next = 0;
  const ids: string[] = [];
  const errors: Record<string, number> = {};
  const bodies: Record<string, number> = {};
  const accepted = new Set(options.acceptedBodies ?? ['A']);
  let bad = 0;
  let maxLatencyMs = 0;
  const loops = Array.from(
    { length: options.clients ?? SWITCH_LOAD_CLIENTS },
    async () => {
      while (running) {
        const id = `${prefix}-${next++}`;
        const startedAt = Date.now();
        try {
          const response = await fetch(url, {
            method: 'POST',
            body: 'order',
            headers: { host, 'x-id': id },
          });
          const body = await response.text();
          const elapsed = Date.now() - startedAt;
          if (elapsed > maxLatencyMs) maxLatencyMs = elapsed;
          if (response.status === 200 && accepted.has(body)) {
            ids.push(id);
            bodies[body] = (bodies[body] ?? 0) + 1;
          } else {
            bad++;
            const key = `${response.status} ${response.headers.get('x-switch-reason')}`;
            errors[key] = (errors[key] ?? 0) + 1;
          }
        } catch (error) {
          const elapsed = Date.now() - startedAt;
          if (elapsed > maxLatencyMs) maxLatencyMs = elapsed;
          bad++;
          const key = error instanceof Error ? error.name : String(error);
          errors[key] = (errors[key] ?? 0) + 1;
        }
      }
    },
  );
  return {
    ok: () => ids.length,
    async stop() {
      running = false;
      await Promise.all(loops);
      return { ids, bad, errors, maxLatencyMs, bodies };
    },
  };
}
