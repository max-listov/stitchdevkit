import path from 'node:path';
import { defineCliCommand } from 'stitchkit/cli';
import { z } from 'zod';
import { Sha256HexSchema } from '../../../../../src/wire-primitives.ts';
import { renderAppsEvidence } from '../../../apps/presenters.ts';
import { ReleaseObservationIdentitySchema } from '../../../contract/observation.ts';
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
import {
  executeRetiredSourceObservationRecovery,
  previewRetiredSourceObservationRecovery,
} from './observation-retired-source-recovery.ts';
import {
  ObservationRetiredSourceRecoveryPreviewSchema,
  type ObservationRetiredSourceRecoveryRequest,
  ObservationRetiredSourceRecoveryResultSchema,
} from './observation-retired-source-recovery-contract.ts';

const RetiredSourceRecoveryPreviewInputSchema = z.strictObject({
  'source-project': ReleaseObservationIdentitySchema.shape.projectId,
  'source-deployment': ReleaseObservationIdentitySchema.shape.deploymentId,
  'source-environment': ReleaseObservationIdentitySchema.shape.environment,
  'target-project': ReleaseObservationIdentitySchema.shape.projectId,
  'target-deployment': ReleaseObservationIdentitySchema.shape.deploymentId,
  'target-environment': ReleaseObservationIdentitySchema.shape.environment,
});

const RetiredSourceRecoveryExecuteInputSchema =
  RetiredSourceRecoveryPreviewInputSchema.extend({
    'request-id': z.uuid(),
    'expected-preview-digest': Sha256HexSchema,
  }).strict();

function retiredSourceRequest(
  input: z.infer<typeof RetiredSourceRecoveryPreviewInputSchema>,
): ObservationRetiredSourceRecoveryRequest {
  return {
    sourceIdentity: {
      schemaVersion: 1,
      projectId: input['source-project'],
      deploymentId: input['source-deployment'],
      environment: input['source-environment'],
    },
    targetIdentity: {
      schemaVersion: 1,
      projectId: input['target-project'],
      deploymentId: input['target-deployment'],
      environment: input['target-environment'],
    },
  };
}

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
    defineCliCommand({
      name: 'observation-retired-source-preview',
      description:
        'Verify a completed deployment retirement and preview prefix observation recovery.',
      input: RetiredSourceRecoveryPreviewInputSchema,
      output: ObservationRetiredSourceRecoveryPreviewSchema,
      handler: async ({ input }) =>
        previewRetiredSourceObservationRecovery({
          ...(await resolveLocation()),
          request: retiredSourceRequest(input),
        }),
      present: ({ result, options }) =>
        options.json ? `${JSON.stringify(result)}\n` : renderAppsEvidence(result),
      exitCode: (result) => (result.status === 'ready' ? 0 : 1),
    }),
    defineCliCommand({
      name: 'observation-retired-source-recover',
      description:
        'Atomically recover a retired source prefix against an unchanged preview.',
      input: RetiredSourceRecoveryExecuteInputSchema,
      output: ObservationRetiredSourceRecoveryResultSchema,
      handler: async ({ input }) =>
        executeRetiredSourceObservationRecovery({
          ...(await resolveLocation()),
          request: {
            ...retiredSourceRequest(input),
            requestId: input['request-id'],
            expectedPreviewDigest: input['expected-preview-digest'],
          },
        }),
      present: ({ result, options }) =>
        options.json ? `${JSON.stringify(result)}\n` : renderAppsEvidence(result),
      exitCode: (result) =>
        result.status === 'recovered' || result.status === 'unchanged' ? 0 : 1,
    }),
  ];
}
