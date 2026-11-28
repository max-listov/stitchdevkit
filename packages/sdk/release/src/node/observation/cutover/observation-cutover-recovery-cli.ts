import path from 'node:path';
import { defineCliCommand } from 'stitchkit/cli';
import { renderAppsEvidence } from '../../../apps/presenters.ts';
import { hostAppsPlatformPaths } from '../../../host-apps/paths.ts';
import { readHostAppsProfile } from '../../../host-apps/profile.ts';
import {
  executeObservationCutoverRecovery,
  previewObservationCutoverRecovery,
} from './observation-cutover-recovery.ts';
import {
  ObservationCutoverRecoveryExecuteRequestSchema,
  ObservationCutoverRecoveryPreviewSchema,
  ObservationCutoverRecoveryRequestSchema,
  ObservationCutoverRecoveryResultSchema,
} from './observation-cutover-recovery-contract.ts';

export function observationCutoverRecoveryCommands(location?: {
  catalogFile: string;
  stateRoot: string;
}) {
  const resolveLocation = async () =>
    location ?? {
      catalogFile: path.join((await readHostAppsProfile({})).stateRoot, 'catalog.json'),
      stateRoot: hostAppsPlatformPaths({}).observationStateRoot,
    };
  return [
    defineCliCommand({
      name: 'observation-cutover-preview',
      description:
        'Verify a committed identity cutover and preview observation recovery.',
      input: ObservationCutoverRecoveryRequestSchema,
      output: ObservationCutoverRecoveryPreviewSchema,
      handler: async ({ input: request }) =>
        previewObservationCutoverRecovery({ ...(await resolveLocation()), request }),
      present: ({ result, options }) =>
        options.json ? `${JSON.stringify(result)}\n` : renderAppsEvidence(result),
      exitCode: (result) => (result.status === 'ready' ? 0 : 1),
    }),
    defineCliCommand({
      name: 'observation-cutover-recover',
      description: 'Atomically recover observation history against an unchanged preview.',
      input: ObservationCutoverRecoveryExecuteRequestSchema,
      output: ObservationCutoverRecoveryResultSchema,
      handler: async ({ input: request }) =>
        executeObservationCutoverRecovery({ ...(await resolveLocation()), request }),
      present: ({ result, options }) =>
        options.json ? `${JSON.stringify(result)}\n` : renderAppsEvidence(result),
      exitCode: (result) =>
        result.status === 'recovered' || result.status === 'unchanged' ? 0 : 1,
    }),
  ];
}
