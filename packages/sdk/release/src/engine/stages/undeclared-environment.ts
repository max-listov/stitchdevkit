import type { PrivateRuntimeEnvironment } from '../../contract/environment.ts';
import type { ProcessActivationEvidence } from '../../process/process-activation.ts';
import { describeFailure } from '../../terminal/failure-text.ts';
import type { ReleaseLogWindow } from '../evidence-schema.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { releaseProcessContextFor } from '../release-process-context.ts';
import { recordEngineEvidence } from '../stage-log.ts';

/**
 * Ask the supervisor which environment names each activated process carries that its generation
 * did not declare. Each one is a warning naming the process and the names, never the values. A
 * project that declares `processActivation.undeclaredEnvironment: 'refuse'` fails the release's
 * own verification on it; a rollback or a recovery verification only warns, because refusing
 * there would turn a recoverable release into an unrecoverable one over names it cannot remove.
 *
 * The names of the private file count as declared: the release delivered them. They come from the
 * snapshot of the operation that verifies, so the check never reads the file a second time.
 */
export async function assertDeclaredProcessEnvironment(
  options: ReleaseOptions,
  privateEnvironment: PrivateRuntimeEnvironment,
  evidence: ProcessActivationEvidence,
  logWindow: ReleaseLogWindow,
): Promise<Record<string, string[]> | undefined> {
  const supervisor = options.project.processSupervisor;
  if (!supervisor.observeUndeclaredEnvironment) return undefined;
  /* Only the release's own verification under a refusing policy may refuse: a rollback or a recovery must not. */
  const refuses =
    options.project.processActivation.undeclaredEnvironment === 'refuse' &&
    ['auto', 'deploy', 'bootstrap'].includes(options.command) &&
    logWindow === 'activation';
  const observed = supervisor.observeUndeclaredEnvironment(
    releaseProcessContextFor(options),
    { evidence, privateEnvironmentNames: Object.keys(privateEnvironment) },
  );
  /* A check that only warns warns about itself too: an observation it cannot make fails nothing. */
  const undeclared = refuses
    ? await observed
    : await observed.catch((error: unknown) => {
        recordEngineEvidence(
          `⚠ the environment of the activated processes could not be compared with their generations: ${describeFailure(error)}`,
        );
        return undefined;
      });
  if (!undeclared) return undefined;
  const entries = Object.entries(undeclared);
  for (const [name, keys] of entries)
    recordEngineEvidence(
      describeUndeclaredEnvironment(name, keys, evidence.actions[name]),
    );
  if (entries.length > 0 && refuses)
    throw new Error(
      `process-environment-undeclared: ${entries.map(([name, keys]) => `${name} (${keys.join(', ')})`).join('; ')}`,
    );
  return undeclared;
}

/**
 * A process this release started afresh got its generation's environment and nothing else, so a
 * name it carries came with the generation's own start. One the release only reloaded or left
 * running keeps what an earlier start merged, and starting it afresh is what removes it.
 */
export function describeUndeclaredEnvironment(
  name: string,
  keys: readonly string[],
  action: string | undefined,
): string {
  const kept =
    action === 'reconcile'
      ? 'it was started by this release with them'
      : `this release ${action === 'reload' ? 'reloaded' : 'did not restart'} it, and it keeps what an earlier start merged until it is started afresh (under PM2: pm2 delete ${name}, then release again)`;
  return `⚠ ${name} carries environment its generation does not declare: ${keys.join(', ')}; ${kept}`;
}
