import {
  checkWorkMembership,
  readWorkOrigin,
  type WorkBoundary,
  type WorkMembership,
  type WorkOwner,
  WorkOwnerSchema,
} from 'stitchkit/service-host/work';
import { ownCgroup } from '../system/cgroup-memory.ts';

const SESSION_SCOPE_PATTERN =
  /^([a-z][a-z0-9-]{0,31})-session-([A-Za-z0-9][A-Za-z0-9_.:-]{0,95})\.scope$/;

function nonEmptyTrimmed(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 120) : null;
}

function sessionLabelForLauncher(
  launcher: string,
  env: Record<string, string | undefined>,
): string | null {
  const prefix = launcher.toUpperCase().replaceAll('-', '_');
  return (
    nonEmptyTrimmed(env[`${prefix}_ADDRESS`]) ??
    nonEmptyTrimmed(env[`${prefix}_SESSION`]) ??
    nonEmptyTrimmed(env.STITCHMUX_ADDRESS) ??
    nonEmptyTrimmed(env.STITCHMUX_SESSION)
  );
}

function validProject(project: string | null | undefined): string | null {
  if (typeof project !== 'string') return null;
  const trimmed = project.trim();
  if (trimmed.length === 0 || trimmed.length > 128 || /\s/.test(trimmed)) return null;
  return trimmed;
}

function leafUnitOfCgroup(cgroup: string | null): string | null {
  if (!cgroup) return null;
  const trimmed = cgroup.trim().replace(/\/+$/u, '');
  if (trimmed.length === 0) return null;
  const lastSlash = trimmed.lastIndexOf('/');
  return lastSlash === -1 ? trimmed : trimmed.slice(lastSlash + 1);
}

/**
 * Resolve who launched this run under the rule "the variable names, the boundary proves".
 *
 * First checks StitchKit's `STITCHKIT_WORK_ORIGIN` and verifies kernel membership against its
 * declared boundary (`checkWorkMembership`). When absent, accepts a session multiplexer's
 * environment (`<LAUNCHER>_ADDRESS` or `<LAUNCHER>_SESSION`, such as `STITCHMUX_*`) only if
 * the process actually resides inside a matching `<launcher>-session-<id>.scope` cgroup.
 * Unproven, outside-boundary or malformed claims return `null` so an unverified variable is
 * never written into `run-admissions/v2`.
 */
export async function resolveVerifiedRunLauncher(
  input: {
    pid?: number;
    env?: Record<string, string | undefined>;
    project?: string | null;
    readCgroup?: () => string | null;
    checkMembership?: (args: {
      pid: number;
      boundary: WorkBoundary;
    }) => Promise<WorkMembership>;
  } = {},
): Promise<WorkOwner | null> {
  const pid = input.pid ?? process.pid;
  const env = input.env ?? Bun.env;
  const project = validProject(input.project);

  let origin: ReturnType<typeof readWorkOrigin> = null;
  try {
    origin = readWorkOrigin(env);
  } catch {
    // tolerates: malformed work-origin env proves no launcher and must not block admission
    origin = null;
  }

  if (origin !== null) {
    let membership: WorkMembership;
    try {
      membership = await (input.checkMembership ?? checkWorkMembership)({
        pid,
        boundary: origin.boundary,
      });
    } catch {
      // tolerates: failed boundary probe yields no proven launcher
      return null;
    }
    if (membership.state !== 'member') return null;
    const envLabel = sessionLabelForLauncher(origin.work.launcher, env);
    const candidate = WorkOwnerSchema.safeParse({
      launcher: origin.work.launcher,
      id: origin.work.id,
      label: envLabel ?? origin.work.id,
      project,
      agent: null,
      parent: null,
    });
    return candidate.success ? candidate.data : null;
  }

  const leaf = leafUnitOfCgroup((input.readCgroup ?? ownCgroup)());
  const match = leaf ? SESSION_SCOPE_PATTERN.exec(leaf) : null;
  if (!match) return null;
  const [, launcher, id] = match;
  if (!launcher || !id) return null;
  const envLabel = sessionLabelForLauncher(launcher, env);
  if (envLabel === null) return null;
  const candidate = WorkOwnerSchema.safeParse({
    launcher,
    id,
    label: envLabel,
    project,
    agent: null,
    parent: null,
  });
  return candidate.success ? candidate.data : null;
}
