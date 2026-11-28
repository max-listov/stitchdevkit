import { canonicalDigest } from '../../../src/index.ts';
import { RUN_PROGRESS_ENVIRONMENT } from '../../../src/run-progress-contract.ts';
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
  const environment = commandEnvironment(input) ?? { ...Bun.env };
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(environment))
    if (value !== undefined) env[name] = value;
  return { ...input, args: [...input.args], env, envPolicy: 'captured' };
}

function executionDigest(input: StageOperatorInput): string {
  /* Observational run-progress lineage never changes what the command checks or produces. */
  const env = input.env ? { ...input.env } : undefined;
  if (env) delete env[RUN_PROGRESS_ENVIRONMENT];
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
