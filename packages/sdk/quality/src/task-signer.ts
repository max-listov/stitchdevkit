import { resolveActorAsync } from '../../release/src/actor/resolve.ts';
import type { ProcessEnvironment } from './cli-context.ts';
import { parseParticipantArgument, sessionNameOf } from './participant-identity.ts';

/** Who runs a command on a task: the fields of a journal row without its role. */
export type TaskSigner = Readonly<Record<string, string>>;

/**
 * The signer from the session the command runs in. A model the session does not tell is the empty string,
 * which the journal reads as unknown; a repository that requires the model refuses the row and names it.
 * `stated` adds what the session does not tell or corrects it, in the form of `stamp --participant`.
 */
export async function taskSigner(
  environment: ProcessEnvironment,
  stated: string | undefined,
): Promise<TaskSigner> {
  const said = stated === undefined ? {} : parseParticipantArgument(stated);
  if (said.role !== undefined)
    throw new Error('task-signer-role: the role comes from the command, not from --as');
  if (said.name !== undefined) return said;
  const actor = await resolveActorAsync({ env: environment });
  if (actor.kind === 'human' && stated === undefined) return { name: actor.name };
  const known: Record<string, string> = {};
  if (actor.kind === 'agent') {
    if (actor.harness !== 'unknown') known.harness = actor.harness;
    known.model = actor.model ?? '';
    if (actor.address !== null) known.address = actor.address;
    /* A named session is written once, by its address. */
    if (actor.title !== null && sessionNameOf(actor.address ?? '') === null)
      known.title = actor.title;
  }
  const signer = { ...known, ...said };
  if (signer.harness === undefined)
    throw new Error(
      "task-signer-unknown: this session does not say who it is; add --as 'harness=<harness>,model=<runtime-model>,address=<machine>:<session>', or --as 'name=<name>' for a person",
    );
  return { model: '', ...signer };
}
