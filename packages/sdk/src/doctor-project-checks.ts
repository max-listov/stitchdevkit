import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { UNDECLARED_POLICY } from '../quality/src/cli-check-policy.ts';
import { readPassport } from '../quality/src/passport.ts';
import { validatePassportDependencyPins } from '../quality/src/passport-dependencies.ts';
import { validatePassportDependencyTarballs } from '../quality/src/passport-dependency-tarballs.ts';
import {
  type DependenciesPolicy,
  DependenciesPolicySchema,
} from '../quality/src/passport-rules-schema.ts';
import { PassportSchema } from '../quality/src/passport-schema.ts';
import type { LoadedReleaseContext } from './accountability/inspect.ts';
import { readBoundedRegularFileOrNull } from './bounded-file.ts';
import { resolveConsumerInstallRoots } from './consumer-install-roots.ts';
import { inspectConsumerSdkDependencies } from './consumer-sdk-dependencies.ts';
import { environmentExampleCheck } from './doctor-env-example-check.ts';
import { type DoctorCheck, fileState } from './doctor-schema.ts';
import { readGateAttestation } from './gate-attestation.ts';
import { parseJsonOrNull } from './json-text.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import {
  RELEASE_RUNNER_PATH,
  resolveReleaseProjectModule,
} from './release-project-modules.ts';
import {
  describeStitchkitInstallations,
  findStitchkitInstallations,
} from './stitchkit-installations.ts';

const ScriptsSchema = z.object({ scripts: z.record(z.string(), z.string()) });

/**
 * Pure `.passport.json` classification shared by `quality-passport`, `quality-gate`, and
 * `candidateGateProof` so doctor and release naming never disagree on whether a minimal
 * identity/presentation passport requires local quality scanning. A minimal identity/presentation
 * passport (no `layout` or `source`, no local quality rules — either no `rules` or only
 * `rules.dependencies` — valid against `PassportSchema`, and not `own-private` or forbidden
 * `client-source`) passes because quality rules live in the paired private workspace.
 */
function hasNoLocalQualityRules(rules: unknown): boolean {
  if (rules === undefined) return true;
  if (typeof rules !== 'object' || rules === null || Array.isArray(rules)) return false;
  const keys = Object.keys(rules);
  return keys.length === 1 && keys[0] === 'dependencies';
}

export function classifyQualityPassportText(text: string | null): {
  check: DoctorCheck | null;
  minimalIdentityPassport: boolean;
} {
  if (text === null) return { check: null, minimalIdentityPassport: false };
  const parsedJson = parseJsonOrNull(text);
  const minimalCandidate = MinimalPassportCandidateSchema.safeParse(parsedJson);
  if (
    minimalCandidate.success &&
    hasNoLocalQualityRules(minimalCandidate.data.rules) &&
    minimalCandidate.data.layout === undefined &&
    minimalCandidate.data.source === undefined &&
    minimalCandidate.data.identity !== undefined
  ) {
    const validated = PassportSchema.safeParse(parsedJson);
    if (!validated.success) {
      const issue = validated.error.issues[0];
      const field = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
      return {
        minimalIdentityPassport: false,
        check: {
          id: 'quality-passport',
          status: 'failed',
          blocking: true,
          detail: `.passport.json is not a valid passport: ${field}${issue?.message ?? 'schema check failed'}`,
        },
      };
    }
    const policy = validated.data.identity.policy;
    if (policy === undefined || policy === 'public-source') {
      return {
        minimalIdentityPassport: true,
        check: {
          id: 'quality-passport',
          status: 'passed',
          blocking: true,
          detail:
            '.passport.json is a minimal identity/presentation passport (no local quality rules declared)',
        },
      };
    }
  }
  const written = PassportShapeSchema.safeParse(parsedJson);
  const rules = written.success ? written.data.rules : undefined;
  const actions = [
    ...(rules?.scan?.roots === undefined
      ? ['declare rules.scan.roots in .passport.json, the directories with source']
      : []),
  ];
  if (rules?.dependencies !== undefined) {
    const validatedDependencies = DependenciesPolicySchema.safeParse(rules.dependencies);
    if (!validatedDependencies.success) {
      for (const issue of validatedDependencies.error.issues) {
        const location = ['rules', 'dependencies', ...issue.path].join('.');
        actions.push(`${location}: ${issue.message}`);
      }
    }
  }
  return {
    minimalIdentityPassport: false,
    check:
      actions.length === 0
        ? {
            id: 'quality-passport',
            status: 'passed',
            blocking: true,
            detail: '.passport.json declares what to scan and defers rules by reason',
          }
        : {
            id: 'quality-passport',
            status: 'failed',
            blocking: true,
            detail: `.passport.json is not in the shape \`devkit quality check\` reads: ${actions.join('; ')}`,
          },
  };
}

function extractValidatedDependenciesPolicy(
  text: string | null,
): DependenciesPolicy | undefined {
  if (text === null) return undefined;
  const shaped = PassportShapeSchema.safeParse(parseJsonOrNull(text));
  if (!shaped.success || shaped.data.rules?.dependencies === undefined) return undefined;
  const parsed = DependenciesPolicySchema.safeParse(shaped.data.rules.dependencies);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Classifies `.passport.json` at `root` once for both `quality-passport` and `quality-gate`,
 * and validates any declared `rules.dependencies.pin` entries against workspace manifests on disk.
 */
export async function inspectQualityPassport(root: string): Promise<{
  check: DoctorCheck | null;
  minimalIdentityPassport: boolean;
}> {
  const text = await readBoundedRegularFileOrNull(path.join(root, '.passport.json'));
  const classified = classifyQualityPassportText(text);
  if (classified.check?.status !== 'passed') return classified;
  const dependencies = extractValidatedDependenciesPolicy(text);
  if (dependencies === undefined) return classified;
  const violations = await validatePassportDependencyPins(root, { dependencies });
  if (violations.length > 0) {
    return {
      minimalIdentityPassport: classified.minimalIdentityPassport,
      check: {
        id: 'quality-passport',
        status: 'failed',
        blocking: true,
        detail: `.passport.json rules.dependencies.pin validation failed: ${violations
          .map((violation) => violation.message)
          .join('; ')}`,
      },
    };
  }
  const tarballViolations = await validatePassportDependencyTarballs(root, {
    dependencies,
  });
  if (tarballViolations.length === 0) return classified;
  return {
    minimalIdentityPassport: classified.minimalIdentityPassport,
    check: {
      id: 'quality-passport',
      status: 'failed',
      blocking: true,
      detail: `.passport.json rules.dependencies.tarballs validation failed: ${tarballViolations
        .map((violation) => violation.message)
        .join('; ')}`,
    },
  };
}

const MinimalPassportCandidateSchema = z.looseObject({
  identity: z.unknown().optional(),
  rules: z.unknown().optional(),
  layout: z.unknown().optional(),
  source: z.unknown().optional(),
});

const PassportShapeSchema = z.looseObject({
  rules: z
    .looseObject({
      scan: z.looseObject({ roots: z.array(z.string()).optional() }).optional(),
      dependencies: z.unknown().optional(),
    })
    .optional(),
});

/**
 * Whether the last complete gate run on this machine ran `devkit-quality check` to exit 0 at the
 * consumer root. The answer is the run's own witness, written by Quality into the gate attestation;
 * nothing of the gate's commands is read, so the shape of the gate (a script, a task runner, a nested
 * shell) does not matter. Which tree that run proved is the dependency state's word, not this check's.
 */
export async function qualityGateCheck(
  attestationPath: string,
  options: { minimalIdentityPassport?: boolean } = {},
): Promise<DoctorCheck> {
  const attestation = await readGateAttestation(attestationPath);
  if (attestation === null)
    return {
      id: 'quality-gate',
      status: 'failed',
      blocking: false,
      detail:
        'quality gate cannot be established: the gate has no attestation of the current schema (never run, or written by an older DevKit); run the gate again with `devkit verify`, which records whether `devkit quality check` ran at the consumer root',
    };
  const { quality } = attestation;
  if (quality.witnessed)
    return {
      id: 'quality-gate',
      status: 'passed',
      blocking: false,
      detail: `Quality gate: devkit quality check ${quality.version} passed at the consumer root in the gate run finished ${attestation.finishedAt}`,
    };
  if (options.minimalIdentityPassport === true)
    return {
      id: 'quality-gate',
      status: 'passed',
      blocking: false,
      detail: `Quality gate: not required at the consumer root for a minimal identity/presentation passport (gate run finished ${attestation.finishedAt})`,
    };
  return {
    id: 'quality-gate',
    status: 'failed',
    blocking: false,
    detail: `quality gate is not witnessed: no \`devkit quality check\` finished with exit 0 at the consumer root during the gate run finished ${attestation.finishedAt}; add it to the gate at the root (a check in a workspace package does not count), then run \`devkit verify\` again`,
  };
}

/**
 * Whether the lint rules of the suite read this repository's code: by the profile it declares, or by
 * the reason it gives for having none. A passport that cannot be read is `quality-passport`'s word.
 */
async function codeRulesCheck(root: string): Promise<DoctorCheck | null> {
  // tolerates: an unreadable passport is refused by name in the check beside this one.
  const passport = await readPassport(root).catch(() => null);
  const { scan, biomeProfile, noBiomeProfile } = passport?.rules ?? {};
  /* A repository of documents declares no source to scan, and there is no code to ask about. */
  if (scan === undefined && biomeProfile === undefined && noBiomeProfile === undefined)
    return null;
  if (biomeProfile !== undefined)
    return {
      id: 'code-rules',
      status: 'passed',
      blocking: false,
      detail: `code rules: the ${biomeProfile} profile is declared`,
    };
  return noBiomeProfile === undefined
    ? {
        id: 'code-rules',
        status: 'failed',
        blocking: false,
        detail: `code rules: ${UNDECLARED_POLICY}`,
      }
    : {
        id: 'code-rules',
        status: 'passed',
        blocking: false,
        detail: `code rules: declined by rules.noBiomeProfile — ${noBiomeProfile}`,
      };
}

/** Node-only host programs that must not be shadowed by stale copies in `node_modules/.bin`. */
const NODE_PROGRAMS = [
  'apps',
  'node-epoch',
  'node-maintenance-receipt-read',
  'node-release-log-follow',
  'node-workload-run',
  'node-workload-guard',
];

/**
 * A script that calls a node program while the project's own `.bin` still holds a copy of it. `bun run`
 * puts `node_modules/.bin` first, so the script meets the copy an earlier package left and not the
 * program the node installed, and the controller refuses the copy. Two ways out, both named.
 */
export async function shadowedNodeCommandsCheck(root: string): Promise<DoctorCheck> {
  const scripts = ScriptsSchema.safeParse(
    parseJsonOrNull(await readFile(path.join(root, 'package.json'), 'utf8')),
  );
  const commands = Object.entries(scripts.success ? scripts.data.scripts : {});
  const shadowed: string[] = [];
  for (const name of NODE_PROGRAMS) {
    if ((await fileState(path.join(root, 'node_modules/.bin', name))).status === 'absent')
      continue;
    const callers = commands
      .filter(([, command]) => new RegExp(`(^|[\\s;&|(])${name}(\\s|$)`).test(command))
      .map(([script]) => script);
    if (callers.length > 0) shadowed.push(`${name} (scripts: ${callers.join(', ')})`);
  }
  return shadowed.length === 0
    ? {
        id: 'shadowed-node-commands',
        status: 'passed',
        blocking: false,
        detail: 'no script meets a copy of a node program in node_modules/.bin',
      }
    : {
        id: 'shadowed-node-commands',
        status: 'failed',
        blocking: false,
        detail: `node_modules/.bin holds a copy of ${shadowed.join('; ')}, which \`bun run\` runs instead of the program the node installed: install the current stitchdevkit (\`bun install\`), which ships none, or call the program by the node's own path`,
      };
}

/**
 * That the program the release builds reaches one installation of StitchKit after canonical
 * bare-import binding. Explicit foreign installations cannot share its native loader; this names
 * the first import to each. The program starts at `scripts/release/runner.ts`, or, for a project
 * that keeps only its declaration, at the declaration the generated runner imports.
 */
export async function stitchkitInstallationsCheck(
  root: string,
): Promise<DoctorCheck | null> {
  const entrypoint = await releaseProgramEntry(root);
  if (entrypoint === null) return null;
  let directory = path.dirname(entrypoint);
  let devkitRoot: string | undefined;
  for (;;) {
    const candidate = path.join(directory, 'node_modules', DEVKIT_PACKAGE_NAME);
    if ((await fileState(candidate)).status === 'ok') {
      devkitRoot = candidate;
      break;
    }
    const parent = path.dirname(directory);
    if (parent === directory || directory === root) break;
    directory = parent;
  }
  const installations = findStitchkitInstallations({
    entrypoint,
    ...(devkitRoot === undefined ? {} : { devkitRoot }),
  });
  const second = describeStitchkitInstallations(installations);
  return second === null
    ? {
        id: 'stitchkit-installations',
        status: 'passed',
        blocking: false,
        detail:
          installations.length === 0
            ? 'the release program imports no StitchKit of its own'
            : 'the release program reaches a single installation of StitchKit',
      }
    : {
        id: 'stitchkit-installations',
        status: 'failed',
        blocking: false,
        detail: second,
      };
}

/** Where the release program's own import graph starts on disk, or `null` for a project the engine does not release. */
async function releaseProgramEntry(root: string): Promise<string | null> {
  const resolved = await resolveReleaseProjectModule(root);
  if (resolved.status === 'found' && resolved.source === 'configured') {
    const besideRunner = path.join(root, path.dirname(resolved.module), 'runner.ts');
    if ((await fileState(besideRunner)).status === 'ok') return besideRunner;
    const configuredFile = path.join(root, resolved.module);
    return (await fileState(configuredFile)).status === 'ok' ? configuredFile : null;
  }
  for (const candidate of [
    RELEASE_RUNNER_PATH,
    'scripts/releases/runner.ts',
    'scripts/releases/run.ts',
  ]) {
    const file = path.join(root, candidate);
    if ((await fileState(file)).status === 'ok') return file;
  }
  if (resolved.status !== 'found') return null;
  const file = path.join(root, resolved.module);
  return (await fileState(file)).status === 'ok' ? file : null;
}

/** What the project declares of its own checks: the SDK dependencies, the Quality gate and passport, the node programs. */
export async function projectChecks(
  root: string,
  loaded: LoadedReleaseContext & { attestationPath: string | null },
): Promise<{ checks: DoctorCheck[]; nextStep: string | undefined }> {
  const checks: DoctorCheck[] = [];
  const { nextStep, ...dependencies } = await inspectConsumerSdkDependencies(loaded);
  checks.push({ id: 'sdk-dependencies', ...dependencies });

  const passport = await inspectQualityPassport(root);
  if (loaded.attestationPath !== null) {
    checks.push(
      await qualityGateCheck(loaded.attestationPath, {
        minimalIdentityPassport: passport.minimalIdentityPassport,
      }),
    );
  }
  if (passport.check) checks.push(passport.check);
  const policy = await codeRulesCheck(root);
  if (policy) checks.push(policy);
  checks.push(await shadowedNodeCommandsCheck(root));
  const stitchkit = await stitchkitInstallationsCheck(root);
  if (stitchkit) checks.push(stitchkit);
  const environmentExample = await environmentExampleCheck(root);
  if (environmentExample) checks.push(environmentExample);
  return { checks, nextStep };
}

/** The package boundaries have lockfiles and the project has a command that verifies it. */
export async function workspaceChecks(
  root: string,
  loaded: LoadedReleaseContext,
): Promise<{
  checks: DoctorCheck[];
  installRoots: readonly string[];
  rootScripts: Record<string, string>;
  verifyScript: string | undefined;
}> {
  const checks: DoctorCheck[] = [];
  const { roots: installRoots } = await resolveConsumerInstallRoots(
    root,
    loaded.dependencies.flatMap((entry) => entry.packageFiles),
  );
  const missingLocks: string[] = [];
  const unreadableLocks: string[] = [];
  for (const installRoot of installRoots) {
    const lock = await fileState(path.join(installRoot, 'bun.lock'));
    const where = path.relative(root, installRoot) || '.';
    if (lock.status === 'absent') missingLocks.push(where);
    if (lock.status === 'unavailable') unreadableLocks.push(where);
  }
  checks.push({
    id: 'lockfiles',
    status: missingLocks.length + unreadableLocks.length === 0 ? 'passed' : 'failed',
    blocking: true,
    detail:
      missingLocks.length + unreadableLocks.length === 0
        ? 'every package boundary has bun.lock'
        : [
            ...(missingLocks.length > 0
              ? [`missing bun.lock in: ${missingLocks.join(', ')}`]
              : []),
            ...(unreadableLocks.length > 0
              ? [`bun.lock cannot be read in: ${unreadableLocks.join(', ')}`]
              : []),
          ].join('; '),
  });

  const rootPackage = z
    .object({ scripts: z.record(z.string(), z.string()).optional() })
    .parse(JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')));
  /* The command that verifies is the package's own `devkit verify`, or a script of the project that calls `verifySelf`. */
  const canonicalVerifyScript = Object.entries(rootPackage.scripts ?? {}).find(
    ([, command]) =>
      command.includes('verifySelf') ||
      command.includes('devkit-verify') ||
      /\bdevkit\s+verify\b/u.test(command),
  );
  checks.push({
    id: 'verification-command',
    status: canonicalVerifyScript ? 'passed' : 'failed',
    blocking: true,
    detail: canonicalVerifyScript
      ? `verification command: bun run ${canonicalVerifyScript[0]}`
      : 'no root script invokes devkit verify or verifySelf',
  });
  return {
    checks,
    installRoots: [...installRoots],
    rootScripts: rootPackage.scripts ?? {},
    verifyScript: canonicalVerifyScript?.[0],
  };
}
