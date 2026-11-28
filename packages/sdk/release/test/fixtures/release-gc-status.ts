import { readReleaseGcStatusAt } from '../../src/engine/gc-status.ts';
import { createReleaseLayout } from '../../src/engine/layout.ts';
import type { ReleaseOptions } from '../../src/engine/options-schema.ts';

/** The retention status of the release trees of one set of release options. */
export function readReleaseGcStatus(options: ReleaseOptions) {
  return readReleaseGcStatusAt(createReleaseLayout(options).gcIntentsRoot);
}
