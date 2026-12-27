import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { encodeEnvironmentFile } from './systemd-unit-values.ts';

/** The ending of such a file in the folder of its unit. */
export const SERVICE_ENVIRONMENT_SUFFIX = '.environment';

/**
 * The values DevKit itself gives a unit, loaded after the files of the project.
 *
 * systemd lets every `EnvironmentFile=` win over `Environment=`, whatever their order, and the last
 * file win over the ones before it; launchd lets the declaration win. A value named for the process has
 * to win on both over the one a `.env` holds. The file is named after its content, so another value is
 * another unit and shows as drift.
 */
export interface ServiceEnvironmentFile {
  path: string;
  contents: string;
}

/** The file of these values in `place`; `null` when there are none. */
export function serviceEnvironmentFile(
  place: string,
  environment: Readonly<Record<string, string>>,
): ServiceEnvironmentFile | null {
  if (Object.keys(environment).length === 0) return null;
  const contents = encodeEnvironmentFile(environment);
  const name = `${sha256Hex(contents).slice(0, 16)}${SERVICE_ENVIRONMENT_SUFFIX}`;
  return { path: path.posix.join(place, name), contents };
}
