import { canonicalDigest } from '../../../src/canonical-json.ts';
import {
  RUN_PROGRESS_ACTOR_ENVIRONMENT,
  RUN_PROGRESS_ENVIRONMENT,
} from '../../../src/run-progress-contract.ts';
import {
  RETIRED_DEPLOYMENT_HANDOFF_ENV,
  RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV,
} from '../deployment/retired-handoff.ts';
import {
  commandEnvironment,
  runStageCommand,
  type StageOperatorInput,
} from './command.ts';

/** In-memory successful execution, confined to one candidate invocation. */
export interface ExecutedCommandWitness {
  readonly digest: string;
}

const issued = new WeakSet<ExecutedCommandWitness>();

function capturedInput(input: StageOperatorInput): StageOperatorInput {
  const environment = commandEnvironment(input);
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(environment))
    if (value !== undefined) env[name] = value;
  return { ...input, args: [...input.args], env, envPolicy: 'captured' };
}

function executionDigest(input: StageOperatorInput): string {
  /* Observational run-progress lineage and relocation handoff env never change what generate builds. */
  const env = input.env ? { ...input.env } : undefined;
  if (env) {
    delete env[RUN_PROGRESS_ENVIRONMENT];
    delete env[RUN_PROGRESS_ACTOR_ENVIRONMENT];
    delete env[RETIRED_DEPLOYMENT_HANDOFF_ENV];
    delete env[RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV];
  }
  return canonicalDigest({
    command: input.command,
    args: input.args,
    cwd: input.cwd,
    env,
    stdin: input.stdin,
    buildResourceClass: input.buildResourceClass,
    buildResourceLimits: input.buildResourceLimits,
    disableBunAutoInstall: input.disableBunAutoInstall === true,
  });
}

export async function runCommandWithWitness(
  input: StageOperatorInput,
): Promise<ExecutedCommandWitness> {
  const captured = capturedInput(input);
  const digest = executionDigest(captured);
  await runStageCommand(captured);
  const witness = Object.freeze({ digest });
  issued.add(witness);
  return witness;
}

export function commandWasExecuted(
  input: StageOperatorInput,
  witnesses: readonly ExecutedCommandWitness[],
): boolean {
  const digest = executionDigest(capturedInput(input));
  return witnesses.some((witness) => issued.has(witness) && witness.digest === digest);
}
