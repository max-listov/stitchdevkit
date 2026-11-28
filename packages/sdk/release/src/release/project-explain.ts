import type { ReleaseProject } from '../contract/project.ts';
import type { ExecutionCapability } from '../system/execution-capability.ts';

/**
 * The project as the engine will run it, printable.
 *
 * A declaration that leaves fields to defaults is shorter to write and harder to
 * read: what the release will actually do is no longer on the page. This puts it
 * back on one — every field, with the defaults filled in. Adapters and probes are
 * code, so they print as the name of what they are rather than disappearing.
 *
 * Given what the host can carry, the same document also says so under
 * `executionCapability`, beside the project and not inside it, so a reader of the
 * project's own keys reads what they always read.
 */
export function explainReleaseProject(
  project: ReleaseProject,
  capability?: ExecutionCapability,
): string {
  return JSON.stringify(
    capability ? { ...project, executionCapability: capability } : project,
    (_key, value) =>
      typeof value === 'function' ? `[function ${value.name || 'anonymous'}]` : value,
    2,
  );
}
