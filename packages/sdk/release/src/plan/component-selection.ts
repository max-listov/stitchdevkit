import { z } from 'zod';
import { KebabIdentifierSchema } from '../contract/primitives.ts';
import type { ComponentGraph } from './component-plan.ts';
import { matchesReleasePath } from './release-path-pattern.ts';

export const RequestedComponentsSchema = z
  .array(KebabIdentifierSchema)
  .min(1)
  .refine(
    (ids) => ids.every((id, index) => index === 0 || id > (ids[index - 1] ?? '')),
    'requested components must be distinct and sorted',
  );

export const ComponentPublicationSchema = z
  .strictObject({
    kind: z.enum(['application', 'check-only']),
    enabled: z.boolean(),
    readiness: z.enum(['ready', 'unavailable']),
    reason: z.string().trim().min(1).optional(),
  })
  .superRefine((value, context) => {
    if ((!value.enabled || value.readiness === 'unavailable') && !value.reason)
      context.addIssue({
        code: 'custom',
        path: ['reason'],
        message: 'a disabled or unavailable target requires a reason',
      });
  });

export const ComponentSelectionSchema = z
  .strictObject({
    mode: z.enum(['auto', 'explicit', 'all-enabled']),
    requested: z.array(KebabIdentifierSchema),
    affected: z.array(KebabIdentifierSchema),
    checks: z.array(KebabIdentifierSchema),
    published: z.array(KebabIdentifierSchema),
    retained: z.array(KebabIdentifierSchema),
    disabled: z.record(KebabIdentifierSchema, z.string().min(1)),
    liveMutations: z.strictObject({
      processes: z.array(z.string().min(1)),
      database: z.boolean(),
      content: z.array(KebabIdentifierSchema),
      channels: z.array(KebabIdentifierSchema),
    }),
  })
  .superRefine((value, context) => {
    for (const field of ['requested', 'affected', 'checks', 'published', 'retained']) {
      const values = Reflect.get(value, field);
      const parsed = z.array(KebabIdentifierSchema).safeParse(values);
      if (
        parsed.success &&
        parsed.data.some((id, index) => index > 0 && id <= (parsed.data[index - 1] ?? ''))
      )
        context.addIssue({
          code: 'custom',
          path: [field],
          message: 'component selection sets must be distinct and sorted',
        });
    }
    if (
      value.published.some(
        (id) =>
          value.retained.includes(id) ||
          value.disabled[id] !== undefined ||
          !value.checks.includes(id),
      )
    )
      context.addIssue({
        code: 'custom',
        path: ['published'],
        message:
          'published applications must be checked, enabled, and disjoint from retained applications',
      });
  });

/**
 * Why a component selection refuses, and the command that resolves each: the operator meets these at
 * `devkit deploy`, and a refusal that ends in `devkit deploy --help` names the fault without the way out.
 */
export const ComponentSelectionRefusalReasonSchema = z.enum([
  'conflicting-intent',
  'unknown-target',
  'target-not-publishable',
  'unclassified-runtime-input',
  'unclassified-database-ownership',
  'execution-unavailable',
  'unknown-dependency',
  'retained-dependency-unverified',
  'disabled-dependency',
  'serving-root-mismatch',
  'serving-composition-unavailable',
]);
type ComponentSelectionRefusalReason = z.infer<
  typeof ComponentSelectionRefusalReasonSchema
>;

export const COMPONENT_SELECTION_NEXT_COMMANDS: Readonly<
  Record<ComponentSelectionRefusalReason, string>
> = {
  'conflicting-intent': 'devkit deploy --component <component>',
  'unknown-target': 'devkit explain',
  'target-not-publishable': 'devkit explain',
  'unclassified-runtime-input': 'devkit deploy --force-full',
  'unclassified-database-ownership': 'devkit explain',
  'execution-unavailable': 'devkit explain',
  'unknown-dependency': 'devkit explain',
  'retained-dependency-unverified': 'devkit deploy --force-full',
  'disabled-dependency': 'devkit explain',
  'serving-root-mismatch': 'devkit releases',
  'serving-composition-unavailable': 'devkit deploy --force-full',
};

/** The command that resolves a `component-selection-refused: <reason>: …` message, if it names one. */
export function componentSelectionNextCommand(message: string): string | undefined {
  const reason = ComponentSelectionRefusalReasonSchema.safeParse(
    /^component-selection-refused: ([a-z-]+):/u.exec(message.trim())?.[1],
  );
  return reason.success ? COMPONENT_SELECTION_NEXT_COMMANDS[reason.data] : undefined;
}

export class ComponentSelectionRefusal extends Error {
  constructor(
    readonly reason: ComponentSelectionRefusalReason,
    readonly components: string[],
    detail: string,
  ) {
    super(`component-selection-refused: ${reason}: ${detail}`);
    this.name = 'ComponentSelectionRefusal';
  }
}

export function publicationOf(
  component: ComponentGraph['components'][number],
): z.infer<typeof ComponentPublicationSchema> {
  return (
    component.publication ?? {
      kind:
        component.outputs.length === 0 && component.processes.length === 0
          ? 'check-only'
          : 'application',
      enabled: true,
      readiness: 'ready',
    }
  );
}

export function selectReleaseComponents(input: {
  graph: ComponentGraph;
  runtimePaths: string[];
  /** Inputs compared against this component's own serving revision. */
  componentRuntimePaths?: Record<string, string[]>;
  requestedComponents?: string[];
  forceFull?: boolean;
  /**
   * Components to publish although none of their inputs changed: their outputs were built with
   * an environment file the node no longer holds. Ignored by an explicit or forced-full selection.
   */
  rebuild?: string[];
}) {
  const requested =
    input.requestedComponents === undefined
      ? undefined
      : RequestedComponentsSchema.parse(input.requestedComponents);
  if (requested && input.forceFull)
    throw new ComponentSelectionRefusal(
      'conflicting-intent',
      requested,
      'an explicit set cannot be expanded with --force-full',
    );
  const byId = new Map(input.graph.components.map((one) => [one.id, one]));
  const disabled: Record<string, string> = {};
  for (const one of input.graph.components) {
    const policy = publicationOf(one);
    if (!policy.enabled) disabled[one.id] = policy.reason ?? 'disabled';
  }
  for (const id of requested ?? []) {
    const component = byId.get(id);
    if (!component)
      throw new ComponentSelectionRefusal(
        'unknown-target',
        [id],
        `unknown component ${id}`,
      );
    const policy = publicationOf(component);
    if (!policy.enabled || policy.kind === 'check-only')
      throw new ComponentSelectionRefusal(
        'target-not-publishable',
        [id],
        policy.reason ?? `${id} is a check-only node`,
      );
  }
  const affected = new Set<string>();
  for (const [id, paths] of Object.entries(input.componentRuntimePaths ?? {}))
    if (paths.length > 0) affected.add(id);
  let unknown = false;
  for (const pathname of input.runtimePaths) {
    const owners = input.graph.components.filter((one) =>
      matchesReleasePath(pathname, one.inputs),
    );
    if (owners.length === 0) unknown = true;
    for (const owner of owners)
      if (input.componentRuntimePaths?.[owner.id] === undefined) affected.add(owner.id);
  }
  if (unknown && requested)
    throw new ComponentSelectionRefusal(
      'unclassified-runtime-input',
      requested,
      'unclassified inputs require a reviewed graph or an all-enabled release',
    );
  if (
    unknown &&
    input.graph.databaseInputs.length > 0 &&
    Object.keys(disabled).length > 0
  )
    throw new ComponentSelectionRefusal(
      'unclassified-database-ownership',
      Object.keys(disabled).sort(),
      'unclassified inputs cannot grant database mutation authority while publishers are disabled',
    );
  let grew = true;
  while (grew) {
    grew = false;
    for (const component of input.graph.components) {
      if (
        !affected.has(component.id) &&
        input.componentRuntimePaths?.[component.id] === undefined &&
        component.dependencies.some((id) => affected.has(id))
      ) {
        affected.add(component.id);
        grew = true;
      }
    }
  }
  if (!requested && !input.forceFull)
    for (const id of input.rebuild ?? []) {
      if (!byId.has(id))
        throw new ComponentSelectionRefusal(
          'unknown-target',
          [id],
          `unknown component ${id}`,
        );
      affected.add(id);
    }
  const enabled = input.graph.components.filter(
    (one) => publicationOf(one).enabled && publicationOf(one).kind === 'application',
  );
  const published = new Set(
    requested ??
      (input.forceFull || unknown
        ? enabled.map((one) => one.id)
        : enabled.filter((one) => affected.has(one.id)).map((one) => one.id)),
  );
  for (const id of published) {
    const component = byId.get(id);
    if (!component) throw new ComponentSelectionRefusal('unknown-target', [id], id);
    const policy = publicationOf(component);
    if (policy.readiness === 'unavailable')
      throw new ComponentSelectionRefusal(
        'execution-unavailable',
        [id],
        policy.reason ?? 'execution is unavailable',
      );
  }
  if (requested) {
    const required = new Set<string>();
    const seen = new Set<string>();
    const dependencyInputs = (id: string, visited = new Set<string>()): string[] => {
      if (visited.has(id)) return [];
      visited.add(id);
      const one = byId.get(id);
      return one
        ? [
            ...one.inputs,
            ...one.dependencies.flatMap((dep) => dependencyInputs(dep, visited)),
          ]
        : [];
    };
    const visit = (id: string, consumer: string): void => {
      const key = `${consumer}:${id}`;
      if (seen.has(key)) return;
      seen.add(key);
      const component = byId.get(id);
      if (!component) throw new ComponentSelectionRefusal('unknown-dependency', [id], id);
      for (const dependency of component.dependencies) {
        const qualified = input.componentRuntimePaths?.[consumer];
        const changed = qualified
          ? qualified.some((file) =>
              matchesReleasePath(file, dependencyInputs(dependency)),
            )
          : affected.has(dependency);
        if (!changed) continue;
        const provider = byId.get(dependency);
        if (!provider) continue;
        if (publicationOf(provider).kind === 'application' && !published.has(dependency))
          required.add(dependency);
        if (publicationOf(provider).kind === 'check-only') {
          for (const consumer of enabled)
            if (
              affected.has(consumer.id) &&
              !published.has(consumer.id) &&
              consumer.dependencies.includes(dependency)
            )
              required.add(consumer.id);
        }
        visit(dependency, consumer);
      }
    };
    for (const id of published) visit(id, id);
    for (const provider of published) {
      if (!affected.has(provider)) continue;
      for (const consumer of enabled)
        if (
          !published.has(consumer.id) &&
          affected.has(consumer.id) &&
          consumer.dependencies.includes(provider)
        )
          required.add(consumer.id);
    }
    if (required.size > 0)
      throw new ComponentSelectionRefusal(
        'retained-dependency-unverified',
        [...required].sort(),
        `include ${[...required].sort().join(', ')}; no compatibility proof permits this dependency change against retained applications`,
      );
  }
  const checks = new Set(
    [...published, ...affected].filter((id) => {
      const component = byId.get(id);
      return component !== undefined && publicationOf(component).enabled;
    }),
  );
  const visited = new Set<string>();
  const dependencies = (id: string): void => {
    if (visited.has(id)) return;
    visited.add(id);
    for (const dependency of byId.get(id)?.dependencies ?? []) {
      const provider = byId.get(dependency);
      if (provider && !publicationOf(provider).enabled)
        throw new ComponentSelectionRefusal(
          'disabled-dependency',
          [id, dependency].sort(),
          `enabled ${id} depends on disabled ${dependency}`,
        );
      checks.add(dependency);
      dependencies(dependency);
    }
  };
  for (const id of [...checks]) dependencies(id);
  return {
    mode: requested ? 'explicit' : input.forceFull ? 'all-enabled' : 'auto',
    requested: requested ?? [],
    affected: [...affected].sort(),
    checks: [...checks].sort(),
    published: [...published].sort(),
    retained: enabled
      .filter((one) => !published.has(one.id))
      .map((one) => one.id)
      .sort(),
    disabled,
    unknown,
  };
}

export type ComponentPublication = z.infer<typeof ComponentPublicationSchema>;

export type ComponentSelection = z.infer<typeof ComponentSelectionSchema>;

export type RequestedComponents = z.infer<typeof RequestedComponentsSchema>;
