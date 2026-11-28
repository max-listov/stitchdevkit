import { z } from 'zod';

const StepSchema = z
  .object({
    name: z.string().optional(),
    uses: z.string().optional(),
    run: z.string().optional(),
    if: z.string().optional(),
  })
  .loose();

const WorkflowSchema = z
  .object({
    name: z.string().optional(),
    on: z.record(z.string(), z.unknown()),
    jobs: z.record(
      z.string(),
      z.object({ 'runs-on': z.string(), steps: z.array(StepSchema) }).loose(),
    ),
  })
  .loose();

export type Workflow = z.infer<typeof WorkflowSchema>;

/** A workflow file as the structure the forge reads, not as the text a person wrote. */
export async function readWorkflow(file: string): Promise<Workflow> {
  return WorkflowSchema.parse(Bun.YAML.parse(await Bun.file(file).text()));
}

export const stepsOf = (workflow: Workflow): Workflow['jobs'][string]['steps'] =>
  Object.values(workflow.jobs).flatMap((job) => job.steps);

/** The shell of every step, as the lines the runner executes. */
export const shellOf = (workflow: Workflow): string =>
  stepsOf(workflow)
    .flatMap((step) => (step.run === undefined ? [] : [step.run]))
    .join('\n');

/** Every string anywhere in a document, whichever key it sits under. */
export function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (value !== null && typeof value === 'object')
    return Object.values(value).flatMap(stringsIn);
  return [];
}

/** The actions a workflow uses by anything but a full commit SHA, which a tag can be moved under. */
export const floatingActions = (workflow: Workflow): string[] =>
  stepsOf(workflow).flatMap((step) =>
    step.uses !== undefined && !/@[0-9a-f]{40}$/.test(step.uses) ? [step.uses] : [],
  );
