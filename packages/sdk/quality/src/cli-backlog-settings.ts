import type { inspectBacklogContract } from './backlog-contract.ts';
import { type CliContext, listOption, refuse, resolvePath } from './cli-context.ts';

/** What `inspectBacklogContract` is told besides the root; only what the command line named. */
type BacklogSettings = Omit<Parameters<typeof inspectBacklogContract>[0], 'root'>;

export interface BacklogInvocation {
  root: string;
  settings: BacklogSettings;
  backlogRoots: string[] | undefined;
  writeStages: string[] | undefined;
}

/**
 * The backlog command's options as the settings of one check.
 *
 * Which frontmatter fields carry references is the writing repository's convention, not
 * this package's, so it is declared at the surface a consumer actually uses rather than only
 * in the API behind it. A registry is only checked when one is handed over, and an empty one
 * is a real answer rather than an absent one: `--keys ""` says nothing is registered, which
 * is why the empty string is not folded into "not given". Where the backlog lives is the
 * repository's layout, and the canon carries more than one — `docs/backlog` where the code
 * owns the root, and `data/docs/backlog` where content does — so the command line can name
 * either. `--require participants:2026-09-01` is the field and the date the repository began
 * requiring it; both halves are the repository's statement, because this package decides
 * neither which fields are owed nor from when.
 */
export function backlogInvocation(context: CliContext): BacklogInvocation {
  const root = resolvePath(context, context.paths[0] ?? '.');
  const fields = context.options.get('--fields');
  const referenceFields = fields?.split(',').map((field) => field.trim());
  const registry = context.options.get('--keys');
  const registeredKeys =
    registry === undefined
      ? undefined
      : registry
          .split(',')
          .map((key) => key.trim())
          .filter((key) => key !== '');
  const backlogRoots = listOption(context, '--backlog-roots');
  const documentationRoots = listOption(context, '--documentation-roots');
  const repositoryKey = context.options.get('--repository-key');
  const rawArtifactRegistry = context.options.get('--raw-artifact-registry');
  const source = context.options.get('--source');
  const requiredFields = listOption(context, '--require')?.map((entry) => {
    const [field, since] = entry.split(':');
    if (!field || !since)
      return refuse(context, '--require takes <field>:<YYYY-MM-DD>', 2);
    return { field, since };
  });
  return {
    root,
    backlogRoots,
    writeStages: listOption(context, '--write-stages'),
    settings: {
      ...(referenceFields ? { referenceFields } : {}),
      ...(registeredKeys ? { registeredKeys } : {}),
      ...(backlogRoots?.length ? { backlogRoots } : {}),
      ...(documentationRoots?.length ? { documentationRoots } : {}),
      ...(repositoryKey ? { repositoryKey } : {}),
      ...(rawArtifactRegistry === undefined ? {} : { rawArtifactRegistry }),
      ...(source === undefined ? {} : { sourceCheckout: resolvePath(context, source) }),
      ...(requiredFields?.length ? { requiredFields } : {}),
    },
  };
}
