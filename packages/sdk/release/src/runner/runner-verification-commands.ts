import { readFile } from 'node:fs/promises';
import { ReleaseInvocationIdSchema } from '../contract/observation.ts';
import {
  verifyCurrentRelease,
  verifyCurrentReleaseEvidence,
} from '../engine/current-verification.ts';
import { ReleaseOptionsSchema } from '../engine/options-schema.ts';
import { ComponentReleasePlanSchema } from '../plan/component-plan-contract.ts';
import type { RunnerCommand } from './runner-command.ts';
import {
  readReleaseNodeContext,
  readReleaseNodeContextArguments,
  readRunnerProcessMode,
} from './runner-node-context.ts';

/** The two verifications of the release a node serves: the one it runs by hand and the one that reads evidence. */
export const VERIFICATION_COMMANDS: Readonly<Record<string, RunnerCommand>> = {
  verify: async ({ project, args, capabilities }) => {
    const planIndex = args.indexOf('--plan');
    const planValue = planIndex < 0 ? undefined : args[planIndex + 1];
    if (planIndex >= 0 && !planValue) {
      throw new Error('verify --plan requires a JSON value');
    }
    const plan = planValue
      ? ComponentReleasePlanSchema.parse(JSON.parse(planValue))
      : undefined;
    const invocationIndex = args.indexOf('--invocation-id');
    const invocationValue = invocationIndex < 0 ? undefined : args[invocationIndex + 1];
    if (invocationIndex >= 0 && !invocationValue) {
      throw new Error('verify --invocation-id requires a value');
    }
    const invocationId = invocationValue
      ? ReleaseInvocationIdSchema.parse(invocationValue)
      : undefined;
    await verifyCurrentRelease(
      project,
      readRunnerProcessMode(args),
      plan,
      await readReleaseNodeContext(
        readReleaseNodeContextArguments(args),
        project,
        capabilities.targetRoot,
      ),
      undefined,
      invocationId,
    );
  },
  'verify-evidence': async ({ project, args, capabilities }) => {
    const shaIndex = args.indexOf('--sha');
    const sha = shaIndex < 0 ? undefined : args[shaIndex + 1];
    const planFileIndex = args.indexOf('--plan-file');
    const planFile = planFileIndex < 0 ? undefined : args[planFileIndex + 1];
    const parsed = ReleaseOptionsSchema.parse({
      command: 'verify',
      sha,
      project,
      plan: planFile ? JSON.parse(await readFile(planFile, 'utf8')) : undefined,
    });
    await verifyCurrentReleaseEvidence(
      project,
      parsed.sha,
      readRunnerProcessMode(args),
      parsed.plan,
      'activation',
      await readReleaseNodeContext(
        readReleaseNodeContextArguments(args),
        project,
        capabilities.targetRoot,
      ),
    );
  },
};
