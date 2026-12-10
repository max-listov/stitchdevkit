import path from 'node:path';
import { z } from 'zod';
import { PassportSchema } from '../quality/src/passport-schema.ts';
import { inspectWorkspaceVersions } from '../quality/src/workspace-versions.ts';
import { readBoundedRegularFileOrNull } from './bounded-file.ts';
import type { DoctorCheck } from './doctor-schema.ts';
import { parseJsonOrNull } from './json-text.ts';
import {
  NextjsRuntimeProcessSubjectSchema,
  nextjsRuntimeDoctorCheck,
} from './nextjs-runtime-policy.ts';
import type { TargetBindingStrategy } from './release-availability.ts';
import { inspectAvailabilityMeasurementPolicy } from './release-availability-policy.ts';

/** A declared component build command extracted from the release project. */
export interface OperationalBuildCommandSubject {
  readonly id: string;
  readonly executable?: string | undefined;
  readonly args: readonly string[];
  readonly cwd?: string | undefined;
}

/** Parsed operational policy fields read from a consumer release project module. */
export interface OperationalPolicySubject {
  readonly supervisorId?: string | undefined;
  readonly processes?: readonly unknown[] | undefined;
  readonly buildCommands?: readonly OperationalBuildCommandSubject[] | undefined;
  readonly hasAvailabilityMeasurement?: boolean | undefined;
  readonly availabilityMeasurementNotApplicable?: string | undefined;
  readonly targetBindingStrategy?: TargetBindingStrategy | undefined;
  readonly hasHttpSurface?: boolean | undefined;
  readonly productUnit?:
    | {
        readonly kind?: string | undefined;
        readonly versionStrategyKind?: string | null | undefined;
      }
    | undefined;
}

const PackageScriptsSchema = z
  .object({
    scripts: z.record(z.string(), z.string()).optional(),
  })
  .loose();

/**
 * Verifies every `bun run <script>` component build command in the exact `package.json` where it
 * executes (`cwd`), so per-role builds are checked inside each role's package rather than the root.
 */
async function releaseBuildScriptsCheck(
  root: string,
  buildCommands: readonly OperationalBuildCommandSubject[],
): Promise<DoctorCheck | null> {
  const packageBuilds = buildCommands.flatMap((command) => {
    const script = command.args[1];
    if (
      command.executable !== 'bun' ||
      command.args[0] !== 'run' ||
      script === undefined ||
      script.length === 0
    ) {
      return [];
    }
    const packageDir =
      command.cwd !== undefined && command.cwd !== '.' ? command.cwd : '.';
    return [{ id: command.id, packageDir, script }];
  });
  if (packageBuilds.length === 0) return null;
  const manifestCache = new Map<string, Record<string, string> | null>();
  const failures: string[] = [];
  const verified: string[] = [];
  for (const build of packageBuilds) {
    const manifestRelative =
      build.packageDir === '.' ? 'package.json' : `${build.packageDir}/package.json`;
    let scripts = manifestCache.get(manifestRelative);
    if (scripts === undefined) {
      const raw = await readBoundedRegularFileOrNull(path.join(root, manifestRelative));
      const parsed =
        raw === null ? null : PackageScriptsSchema.safeParse(parseJsonOrNull(raw));
      scripts = parsed?.success ? (parsed.data.scripts ?? {}) : null;
      manifestCache.set(manifestRelative, scripts);
    }
    if (scripts === null) {
      failures.push(
        `${build.id}: ${manifestRelative} is missing or unreadable (required for "${build.script}")`,
      );
      continue;
    }
    if (!scripts[build.script]) {
      failures.push(`${build.id}: ${manifestRelative} has no "${build.script}" script`);
      continue;
    }
    verified.push(`${build.id} -> ${manifestRelative}#${build.script}`);
  }
  if (failures.length > 0) {
    return {
      id: 'release-build-scripts',
      status: 'failed',
      blocking: true,
      detail: failures.join('; '),
    };
  }
  return {
    id: 'release-build-scripts',
    status: 'passed',
    blocking: false,
    detail: `declared build scripts exist in the package where they run (${verified.join(', ')})`,
  };
}

/**
 * Checks single-version CalVer compliance for `kind: "application"` release units: private
 * workspace sub-packages must not carry duplicate `"version"` fields, and applications without
 * `versionStrategy: { kind: "calendar" }` surface an explicit advisory warning.
 */
async function applicationVersioningCheck(input: {
  root: string;
  versionStrategyKind: string | null;
}): Promise<DoctorCheck> {
  const rawPassport = await readBoundedRegularFileOrNull(
    path.join(input.root, '.passport.json'),
  );
  const parsedPassport =
    rawPassport === null ? null : PassportSchema.safeParse(parseJsonOrNull(rawPassport));
  const passport = parsedPassport?.success ? parsedPassport.data : null;
  let workspaceFindings: string[];
  try {
    const report = await inspectWorkspaceVersions({ root: input.root, passport });
    workspaceFindings = report.findings.map((finding) => finding.detail);
  } catch (error) {
    return {
      id: 'application-versioning',
      status: 'failed',
      blocking: false,
      detail: `cannot inspect workspace package versions for application unit: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const calendarWarning =
    input.versionStrategyKind === 'calendar'
      ? null
      : 'application release unit does not declare versionStrategy: { kind: "calendar", timeZone: "UTC" }';
  if (workspaceFindings.length > 0) {
    const parts = [
      ...workspaceFindings,
      ...(calendarWarning === null ? [] : [calendarWarning]),
    ];
    return {
      id: 'application-versioning',
      status: 'failed',
      blocking: false,
      detail: parts.join('; '),
    };
  }
  if (calendarWarning !== null) {
    return {
      id: 'application-versioning',
      status: 'warning',
      blocking: false,
      detail: calendarWarning,
    };
  }
  return {
    id: 'application-versioning',
    status: 'passed',
    blocking: false,
    detail:
      'application uses calendar versioning with a single root version across workspace packages',
  };
}

/**
 * Evaluates availability-measurement policy, Next.js runtime policy, and application CalVer
 * workspace versioning checks for a loaded consumer release project declaration.
 */
export async function operationalPolicyChecks(
  root: string,
  subject: OperationalPolicySubject,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const verdict = inspectAvailabilityMeasurementPolicy({
    targetBindingStrategy: subject.targetBindingStrategy ?? 'disruptive',
    hasAvailabilityMeasurement: subject.hasAvailabilityMeasurement === true,
    ...(subject.availabilityMeasurementNotApplicable === undefined
      ? {}
      : {
          availabilityMeasurementNotApplicable:
            subject.availabilityMeasurementNotApplicable,
        }),
    hasHttpSurface: subject.hasHttpSurface === true,
  });
  checks.push({
    id: 'availability-measurement',
    status: verdict.status,
    blocking: verdict.status === 'failed',
    detail: verdict.detail,
  });
  const parsedProcesses = z
    .array(NextjsRuntimeProcessSubjectSchema)
    .safeParse(subject.processes ?? []);
  const nextjsCheck = parsedProcesses.success
    ? nextjsRuntimeDoctorCheck({
        ...(subject.supervisorId === undefined
          ? {}
          : { supervisorId: subject.supervisorId }),
        processes: parsedProcesses.data,
      })
    : null;
  if (nextjsCheck) checks.push(nextjsCheck);
  if (subject.buildCommands !== undefined && subject.buildCommands.length > 0) {
    const buildCheck = await releaseBuildScriptsCheck(root, subject.buildCommands);
    if (buildCheck) checks.push(buildCheck);
  }
  if (subject.productUnit?.kind === 'application') {
    checks.push(
      await applicationVersioningCheck({
        root,
        versionStrategyKind: subject.productUnit.versionStrategyKind ?? null,
      }),
    );
  }
  return checks;
}
