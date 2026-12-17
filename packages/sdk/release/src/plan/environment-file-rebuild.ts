import { z } from 'zod';
import type {
  EnvironmentFileState,
  OutputEnvironmentFileMap,
} from '../build/environment-file-state.ts';
import { KebabIdentifierSchema } from '../contract/primitives.ts';
import type { ComponentReleasePlan } from './component-plan-contract.ts';
import type { ServingComposition } from './serving-composition.ts';

/**
 * A component the plan would reuse whose outputs were built with another environment file than
 * the node holds now. `changed`: the recorded digest differs. `unrecorded`: the serving release
 * says nothing of what its build saw, because an engine before the record prepared it, and the
 * project builds in place, where the build had the file. `rebuilt` is false only when an explicit
 * selection keeps the component serving as it is.
 */
export const EnvironmentFileRebuildSchema = z.strictObject({
  component: KebabIdentifierSchema,
  cause: z.enum(['changed', 'unrecorded']),
  rebuilt: z.boolean(),
});
export type EnvironmentFileRebuild = z.infer<typeof EnvironmentFileRebuildSchema>;

/**
 * The retained components whose reused outputs were built with an environment file other than
 * the current one, in id order.
 *
 * `next build` and builds like it write what they read from the environment file into their
 * bytes, so the bytes of a reused output keep the values of the file as it was when they were
 * built. A component is stale when any of its outputs was built with a different file, and also
 * when nothing records what one of them was built with while the project builds in place: what
 * cannot be said to be unchanged is rebuilt, once, and recorded from then on. An output built
 * without the link (`not-linked`) is never stale, whatever the file holds.
 */
function environmentFileStaleComponents(input: {
  components: readonly { id: string; outputs: readonly string[] }[];
  retained: readonly string[];
  recorded: OutputEnvironmentFileMap | undefined;
  current: EnvironmentFileState;
  buildsInPlace: boolean;
}): Omit<EnvironmentFileRebuild, 'rebuilt'>[] {
  const retained = new Set(input.retained);
  const stale: Omit<EnvironmentFileRebuild, 'rebuilt'>[] = [];
  for (const component of [...input.components].sort((left, right) =>
    left.id.localeCompare(right.id),
  )) {
    if (!retained.has(component.id)) continue;
    const states = component.outputs.map((output) => input.recorded?.[output]);
    if (
      states.some(
        (state) =>
          state !== undefined && state !== 'not-linked' && state !== input.current,
      )
    )
      stale.push({ component: component.id, cause: 'changed' });
    else if (input.buildsInPlace && states.some((state) => state === undefined))
      stale.push({ component: component.id, cause: 'unrecorded' });
  }
  return stale;
}

/** The plain line a plan says for one stale component; the file by its path, never a value. */
function describeEnvironmentFileRebuild(
  rebuild: EnvironmentFileRebuild,
  environmentFile: string,
): string {
  const seen =
    rebuild.cause === 'changed'
      ? `environment file ${environmentFile} changed since the build of ${rebuild.component}`
      : `no record of the environment file ${environmentFile} the build of ${rebuild.component} saw`;
  return rebuild.rebuilt
    ? `${seen} that would be reused: rebuilding it`
    : `${seen}, which the explicit selection keeps serving: add --component ${rebuild.component} to rebuild it`;
}

/**
 * The plan with its stale retained components selected again, and what it says about them.
 *
 * Nothing is decided without both halves: the serving release's record of what its outputs were
 * built with, and the state of the node's file now. A plan made without a serving composition or
 * without the file's state reuses as before. An automatic selection rebuilds every stale
 * component; an explicit one is the operator's strict set, so it keeps them serving and says how
 * to rebuild them.
 */
export function applyEnvironmentFileRebuilds(input: {
  plan: ComponentReleasePlan;
  components: readonly { id: string; outputs: readonly string[] }[];
  servingComposition: ServingComposition | undefined;
  current: EnvironmentFileState | undefined;
  buildsInPlace: boolean;
  environmentFile: string;
  replan: (rebuild: string[]) => ComponentReleasePlan;
}): { plan: ComponentReleasePlan; rebuilds: EnvironmentFileRebuild[] } {
  const selection = input.plan.selection;
  if (!input.servingComposition || input.current === undefined || !selection)
    return { plan: input.plan, rebuilds: [] };
  const rebuilt = selection.mode === 'auto';
  const rebuilds = environmentFileStaleComponents({
    components: input.components,
    retained: selection.retained,
    recorded: input.servingComposition.outputEnvironmentFiles,
    current: input.current,
    buildsInPlace: input.buildsInPlace,
  }).map((stale) => ({ ...stale, rebuilt }));
  for (const rebuild of rebuilds)
    console.error(`→ ${describeEnvironmentFileRebuild(rebuild, input.environmentFile)}`);
  return {
    plan:
      rebuilt && rebuilds.length > 0
        ? input.replan(rebuilds.map((rebuild) => rebuild.component))
        : input.plan,
    rebuilds,
  };
}
