import {
  type DeploymentReader,
  DeploymentReaderSchema,
} from '../../contract/deployment-readers.ts';
import type { NodeSettings } from './contract.ts';
import { readNodeSettings } from './node-settings.ts';

/**
 * What a node says about where the applications it runs live, from its settings.
 *
 * Only facts nothing else holds: the identity and environment of the node are in its profile, its Bun
 * is in `stand-defaults`, the budget of heavy runs is in `run-budget`.
 */
export interface NodeProfile {
  /** The base under which the node issues a deployment's runtime root. */
  readonly appsRoot: string;
  /** The base of a deployment's environment file, `<envRoot>/<id>/<env>.env`. */
  readonly envRoot: string;
  /** The account an application's service runs as, or `dynamic` for one the supervisor allocates. */
  readonly service?: NonNullable<NodeSettings['app-account']>;
  /** The resource budget of an application that declares none. */
  readonly defaults?: NonNullable<NodeSettings['app-budget']>;
  /** The range the node issues a role's port from; absent means the range its registry already holds. */
  readonly ports?: NonNullable<NodeSettings['app-ports']>;
  /** The account or group of the web server that reads a deployment's files from its release tree. */
  readonly webServer?: DeploymentReader;
}

export function readNodeProfile(settingsDirectory: string): NodeProfile {
  return readNodeSettings(settingsDirectory, (settings) => ({
    appsRoot: settings['apps-root'],
    envRoot: settings['env-root'],
    ...(settings['app-account'] === undefined
      ? {}
      : { service: settings['app-account'] }),
    ...(settings['app-budget'] === undefined ? {} : { defaults: settings['app-budget'] }),
    ...(settings['app-ports'] === undefined ? {} : { ports: settings['app-ports'] }),
    ...(settings['web-server'] === undefined
      ? {}
      : { webServer: DeploymentReaderSchema.parse(settings['web-server']) }),
  }));
}
