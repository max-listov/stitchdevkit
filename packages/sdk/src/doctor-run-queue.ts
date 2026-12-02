import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { passportProjectOf } from '../release/src/product/passport-project.ts';

const RunQueueScriptIssueReasonSchema = z.enum([
  'bypass-observe-only',
  'unwrapped-heavy-script',
  'redundant-project-flag',
  'project-passport-mismatch',
  'compound-shell-without-plan',
]);

const RunQueueScriptFindingSeveritySchema = z.enum(['error', 'warning']);

const RunQueueScriptFindingSchema = z.strictObject({
  script: z.string().min(1),
  command: z.string().min(1),
  severity: RunQueueScriptFindingSeveritySchema,
  reason: RunQueueScriptIssueReasonSchema,
  hint: z.string().min(1),
});
type RunQueueScriptFinding = z.infer<typeof RunQueueScriptFindingSchema>;

const RunQueueProjectReportSchema = z.strictObject({
  root: z.string(),
  packageName: z.string().nullable(),
  status: z.enum(['examined', 'unavailable']),
  findings: z.array(RunQueueScriptFindingSchema),
  error: z.string().nullable(),
});
type RunQueueProjectReport = z.infer<typeof RunQueueProjectReportSchema>;

const RunQueueAuditSchema = z.strictObject({
  schema: z.literal('run-queue-scripts/v1'),
  projects: z.array(RunQueueProjectReportSchema),
});
type RunQueueAudit = z.infer<typeof RunQueueAuditSchema>;

const PackageManifestSchema = z.looseObject({
  name: z.string().min(1).optional(),
  scripts: z.record(z.string(), z.string()).optional(),
});

/** Top-level heavy scripts expected to enter the node run queue rather than run unbounded. */
const HEAVY_ROOT_SCRIPTS = new Set([
  'check',
  'test',
  'test:database',
  'test:integration',
  'test:integration:dev',
  'test:backend',
  'test:frontend',
  'build',
  'gate',
  'gate:database',
  'gate:tests',
  'quality',
  'verify',
  'verify:fast',
  'release:check',
]);

/** Names whose `--observe-only` usage defeats run admission on heavy workloads. */
function isHeavyScriptName(name: string): boolean {
  if (HEAVY_ROOT_SCRIPTS.has(name)) return true;
  if (name === 'format:check' || name === 'lint:fix') return false;
  return /^(?:check|test|build|gate|quality|verify):/u.test(name);
}

function hasQueueWrapper(command: string): boolean {
  return (
    /(?:^|[\s&;|(])(?:bunx\s+|bun\s+(?:--no-env-file\s+)?(?:\.\/node_modules\/\.bin\/)?)?(?:devkit-run|devkit\s+run)\b/u.test(
      command,
    ) || /(?:^|[\s&;|(])devkit-verify\b/u.test(command)
  );
}

function usesObserveOnly(command: string): boolean {
  return hasQueueWrapper(command) && /(?:^|\s)--observe-only(?:\s|$)/u.test(command);
}

/** Extracts an explicit `--project` passed to `devkit-run` / `devkit run` (before `--`). */
function extractWrapperProjectFlag(command: string): string | null {
  const wrapperStart = command.search(/(?:^|[\s&;|(])(?:devkit-run|devkit\s+run)\b/u);
  if (wrapperStart === -1) return null;
  const fromWrapper = command.slice(wrapperStart);
  const separator = fromWrapper.search(/\s--(?:\s|$)/u);
  const wrapperSegment = separator === -1 ? fromWrapper : fromWrapper.slice(0, separator);
  const match = wrapperSegment.match(/(?:^|\s)--project(?:=|\s+)([a-z0-9][a-z0-9-]*)/u);
  return match?.[1] ?? null;
}

/**
 * Detects `devkit-run` / `devkit run` invocations without `--plan` that wrap a compound
 * `sh -c 'a && b'` (or `bash`/`zsh` `-c` with `&&`/`;`) command chain.
 */
function hasCompoundShellWithoutPlan(command: string): boolean {
  const wrapperStart = command.search(/(?:^|[\s&;|(])(?:devkit-run|devkit\s+run)\b/u);
  if (wrapperStart === -1) return false;
  const fromWrapper = command.slice(wrapperStart);
  const separatorMatch = /\s--(?:\s|$)/u.exec(fromWrapper);
  if (separatorMatch === null) return false;
  const wrapperSegment = fromWrapper.slice(0, separatorMatch.index);
  if (/(?:^|\s)--plan(?:=|\s)/u.test(wrapperSegment)) return false;
  const payload = fromWrapper
    .slice(separatorMatch.index + separatorMatch[0].length)
    .trim();
  const shellMatch =
    /^(?:\/usr\/bin\/env\s+)?(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh)\s+-(?:[A-Za-z]*c[A-Za-z]*)\s+(['"])([\s\S]+?)\1/u.exec(
      payload,
    );
  const body = shellMatch?.[2];
  if (body === undefined) return false;
  return /\S\s*(?:&&|;)\s*\S/u.test(body);
}

function invokesSelfAdmittingRunner(command: string): boolean {
  return /\brunner\.(?:ts|js)\s+(?:check|gate)\b/u.test(command);
}

function invokedPackageScripts(command: string): string[] {
  const names: string[] = [];
  for (const match of command.matchAll(/\bbun\s+run\s+([A-Za-z0-9:_-]+)/gu)) {
    const name = match[1];
    if (name && !name.startsWith('-')) names.push(name);
  }
  return names;
}

function isSimpleScriptDelegation(command: string): boolean {
  const trimmed = command.trim();
  return /^bun\s+run\s+[A-Za-z0-9:_-]+(?:\s*&&\s*bun\s+run\s+[A-Za-z0-9:_-]+)*$/u.test(
    trimmed,
  );
}

function isAdmittedScript(
  name: string,
  scripts: Readonly<Record<string, string>>,
  seen: Set<string> = new Set(),
): boolean {
  if (seen.has(name)) return false;
  const command = scripts[name];
  if (command === undefined) return false;
  if (usesObserveOnly(command)) return false;
  if (hasQueueWrapper(command)) return true;
  if (invokesSelfAdmittingRunner(command)) return true;
  if (isSimpleScriptDelegation(command)) {
    const targets = invokedPackageScripts(command);
    if (targets.length === 0) return false;
    const nextSeen = new Set(seen);
    nextSeen.add(name);
    return targets.every((target) => isAdmittedScript(target, scripts, nextSeen));
  }
  return false;
}

function isReleaseMetadataOnlyCheck(scriptName: string, command: string): boolean {
  if (scriptName !== 'release:check') return false;
  return (
    /\bnotes\.ts\b/u.test(command) && !/\b(?:test|build|check|gate)\b/u.test(command)
  );
}

async function inspectProject(root: string): Promise<RunQueueProjectReport> {
  try {
    const resolvedRoot = await realpath(root);
    const manifestPath = path.join(resolvedRoot, 'package.json');
    const manifest = PackageManifestSchema.parse(
      JSON.parse(await readFile(manifestPath, 'utf8')),
    );
    const scripts = manifest.scripts ?? {};
    const passportProject = await passportProjectOf(resolvedRoot);
    const findings: RunQueueScriptFinding[] = [];
    for (const [script, command] of Object.entries(scripts).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (hasQueueWrapper(command) && passportProject !== null) {
        const declaredProject = extractWrapperProjectFlag(command);
        if (declaredProject !== null) {
          if (declaredProject === passportProject) {
            findings.push({
              script,
              command,
              severity: 'error',
              reason: 'redundant-project-flag',
              hint: `remove --project ${declaredProject} from "${script}" — DevKit reads identity.project from .passport.json automatically`,
            });
          } else {
            findings.push({
              script,
              command,
              severity: 'error',
              reason: 'project-passport-mismatch',
              hint: `--project ${declaredProject} in "${script}" contradicts .passport.json (${passportProject}); remove --project or align the passport`,
            });
          }
        }
      }
      if (isHeavyScriptName(script) && usesObserveOnly(command)) {
        findings.push({
          script,
          command,
          severity: 'error',
          reason: 'bypass-observe-only',
          hint: `remove --observe-only so "${script}" enters the shared node queue`,
        });
        continue;
      }
      if (hasCompoundShellWithoutPlan(command)) {
        findings.push({
          script,
          command,
          severity: 'warning',
          reason: 'compound-shell-without-plan',
          hint: `replace compound shell chain in "${script}" with --plan <file.json> (run-step-plan/v1) for per-step progress and ETA`,
        });
      }
      if (!HEAVY_ROOT_SCRIPTS.has(script)) continue;
      if (isReleaseMetadataOnlyCheck(script, command)) continue;
      if (isAdmittedScript(script, scripts)) continue;
      findings.push({
        script,
        command,
        severity: 'error',
        reason: 'unwrapped-heavy-script',
        hint: `wrap "${script}" with devkit-run or devkit run --label <name> --kind <kind> -- …`,
      });
    }
    return {
      root,
      packageName: manifest.name ?? null,
      status: 'examined',
      findings,
      error: null,
    };
  } catch (error) {
    return {
      root,
      packageName: null,
      status: 'unavailable',
      findings: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Read-only audit of project `package.json` scripts against shared node run-queue adoption. */
export async function inspectRunQueueScripts(
  roots: readonly string[],
): Promise<RunQueueAudit> {
  const projects: RunQueueProjectReport[] = [];
  for (const root of new Set(roots.map((entry) => path.resolve(entry)))) {
    projects.push(await inspectProject(root));
  }
  projects.sort(
    (left, right) =>
      right.findings.length - left.findings.length || left.root.localeCompare(right.root),
  );
  return RunQueueAuditSchema.parse({
    schema: 'run-queue-scripts/v1',
    projects,
  });
}

/** Human-readable report for `devkit-doctor --run-queue`. */
export function describeRunQueueScripts(audit: RunQueueAudit): string {
  const lines: string[] = [];
  for (const project of audit.projects) {
    const label = project.packageName
      ? `${project.packageName} (${project.root})`
      : project.root;
    if (project.status === 'unavailable') {
      lines.push(`✗ ${label}: unavailable — ${project.error ?? 'unknown error'}`);
      continue;
    }
    const errors = project.findings.filter((finding) => finding.severity === 'error');
    const warnings = project.findings.filter((finding) => finding.severity === 'warning');
    if (errors.length === 0 && warnings.length === 0) {
      lines.push(`✓ ${label}: heavy scripts enter the node run queue`);
      continue;
    }
    if (errors.length === 0) {
      lines.push(
        `✓ ${label}: heavy scripts enter the node run queue (${warnings.length} advisory)`,
      );
      for (const finding of warnings) {
        lines.push(`  ! ${finding.script} [${finding.reason}]: ${finding.hint}`);
      }
      continue;
    }
    const advisorySuffix = warnings.length > 0 ? `, ${warnings.length} advisory` : '';
    lines.push(`✗ ${label}: ${errors.length} queue issue(s)${advisorySuffix}`);
    for (const finding of errors) {
      lines.push(`  - ${finding.script} [${finding.reason}]: ${finding.hint}`);
    }
    for (const finding of warnings) {
      lines.push(`  ! ${finding.script} [${finding.reason}]: ${finding.hint}`);
    }
  }
  return lines.join('\n');
}
