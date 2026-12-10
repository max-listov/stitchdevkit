import path from 'node:path';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import type { WireService } from '../../contract/wire-service-contract.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { encodeArgv, encodeEnvironment } from '../../supervisor/systemd-unit-values.ts';

/**
 * What a managed unit carries to serve Wire services: a private runtime directory for their sockets, the
 * path of each socket in the environment variable the application named, and the two commands that publish
 * and take back the service.
 *
 * The directory is systemd's `RuntimeDirectory`, mode 0700 and owned by the unit's user, which is the
 * shape the node's wire agent accepts for a socket; the socket names are digests, because a unix socket
 * path is bounded and a service name is not. `ExecStartPost` declares each service when the process runs
 * and waits for its socket, so a unit whose application never listens fails to start instead of
 * publishing a service nobody serves; `ExecStopPost` withdraws it, whatever ended the unit. Both run with
 * full privilege (`+`), because the node's service files and wire configuration are root's. Both name the
 * unit's socket as their fence: the declaration is replaced or taken back only while it binds that socket,
 * so a unit never overwrites or removes a service another owner has published. The socket alone identifies
 * the unit, because every revision of it listens on the same one while its descriptor changes.
 */
export interface UnitWireServices {
  runtimeDirectoryName: string | null;
  environment: Array<[string, string]>;
  directives: string[];
}

const START_WAIT_MS = 30_000;

const digest = (value: string, length: number) => sha256Hex(value).slice(0, length);

/** Canonical private `RuntimeDirectory` name for a systemd unit serving Wire services. */
export function systemdWireRuntimeDirectoryName(unit: string): string {
  return `gw-${digest(unit, 12)}`;
}

/** Canonical Unix socket path a systemd unit binds for one declared Wire service. */
export function systemdWireServiceSocketPath(input: {
  unit: string;
  service: Pick<WireService, 'id'>;
}): string {
  return `/run/${systemdWireRuntimeDirectoryName(input.unit)}/${digest(input.service.id, 8)}.sock`;
}

export function renderUnitWireServices(input: {
  unit: string;
  releaseRoot: string;
  services: readonly WireService[];
}): UnitWireServices {
  if (input.services.length === 0)
    return { runtimeDirectoryName: null, environment: [], directives: [] };
  const runtimeDirectoryName = systemdWireRuntimeDirectoryName(input.unit);
  const bin = hostAppsPlatformPaths({ platform: 'linux' }).binRoot;
  const declare = path.join(bin, 'node-service-declare');
  const withdraw = path.join(bin, 'node-service-withdraw');
  const environment: Array<[string, string]> = [];
  const starts: string[] = [];
  const stops: string[] = [];
  for (const service of input.services) {
    const socket = systemdWireServiceSocketPath({ unit: input.unit, service });
    environment.push([service.socketEnvironment, socket]);
    starts.push(
      `ExecStartPost=+${[
        declare,
        '--service',
        service.id,
        '--descriptor',
        path.join(input.releaseRoot, service.descriptor),
        '--socket',
        socket,
        '--endpoint-path',
        service.endpointPath,
        '--wait-socket-ms',
        String(START_WAIT_MS),
      ]
        .map(encodeArgv)
        .join(' ')}`,
    );
    stops.push(
      `ExecStopPost=-+${[withdraw, '--service', service.id, '--socket', socket].map(encodeArgv).join(' ')}`,
    );
  }
  return {
    runtimeDirectoryName,
    environment,
    directives: [
      `RuntimeDirectory=${runtimeDirectoryName}`,
      'RuntimeDirectoryMode=0700',
      ...environment.map(
        ([name, value]) => `Environment=${encodeEnvironment(name, value)}`,
      ),
      ...starts,
      ...stops,
    ],
  };
}
