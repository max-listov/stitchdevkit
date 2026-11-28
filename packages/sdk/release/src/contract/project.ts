import type { z } from 'zod';
import { ReleaseProjectSchema } from './project-validation.ts';
import { withWireKitProject } from './wire-kit.ts';

export type ReleaseProject = z.infer<typeof ReleaseProjectSchema>;
export type ReleaseProjectInput = z.input<typeof ReleaseProjectSchema>;

export function defineReleaseProject(project: ReleaseProjectInput): ReleaseProject {
  const parsed = ReleaseProjectSchema.parse(project);
  return {
    ...parsed,
    processes: parsed.processes.map((process) =>
      process.wireServices
        ? {
            ...process,
            wireServices: withWireKitProject(process.wireServices, parsed.id),
          }
        : process,
    ),
  };
}

export function getReleaseProcesses(project: ReleaseProject) {
  return project.processes;
}
