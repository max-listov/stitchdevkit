import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { passportProjectOf } from '../release/src/product/passport-project.ts';
import { isBuildCommand } from '../release/src/run/outside-queue-builds.ts';
import {
  commandsOf,
  parseQueueWrapperStep,
  type QueueWrapperInfo,
  splitTopLevelShellSteps,
  stripLeadingPrefixes,
  tokenizeShellStep,
} from './doctor-run-queue-shell.ts';

const RunQueueScriptIssueReasonSchema = z.enum([
  'bypass-observe-only',
  'bypass-wait',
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

export const RunQueueAuditSchema = z.strictObject({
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

/** Trivial shell plumbing and pipe sinks allowed beside an admitted step in a mixed chain. */
const TRIVIAL_PLUMBING_COMMANDS = new Set([
  ':',
  '[',
  'awk',
  'cat',
  'cd',
  'chmod',
  'cp',
  'cut',
  'date',
  'echo',
  'export',
  'false',
  'grep',
  'head',
  'jq',
  'ln',
  'ls',
  'mkdir',
  'mv',
  'printf',
  'pwd',
  'rg',
  'rm',
  'rmdir',
  'sed',
  'set',
  'sleep',
  'sort',
  'tail',
  'tee',
  'test',
  'touch',
  'tr',
  'true',
  'uniq',
  'unset',
  'wc',
]);

const RUNNER_SCRIPT_PATTERN = /(?:^|\/)runner\.(?:ts|js)$/u;
const SCRIPT_FILE_PATTERN = /(?:\/|\.(?:[cm]?[jt]sx?)$)/u;

type StepKind =
  'admitted' | 'benign' | 'observe-only' | 'uncovered' | 'wait' | 'waited-work';

type ClassifiedStep = {
  kind: StepKind;
  raw: string;
  wrapper: QueueWrapperInfo | null;
};

type ScriptAnalysis = {
  steps: ClassifiedStep[];
  wrappers: QueueWrapperInfo[];
  hasAdmittedStep: boolean;
  hasObserveOnly: boolean;
  hasWait: boolean;
  /** Builds and tests that run as a wait, and so outside the queue. */
  waitedWork: string[];
  uncoveredSteps: string[];
};

function firstNonFlag(tokens: readonly string[]): string | undefined {
  return tokens.find((token) => !token.startsWith('-'));
}

function classifyBunRunStep(
  args: readonly string[],
  rawStep: string,
  scripts: Readonly<Record<string, string>>,
  seen: ReadonlySet<string>,
): ClassifiedStep {
  let targetIndex: number | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) break;
    if (
      arg === '--filter' ||
      arg === '-F' ||
      arg === '--workspaces' ||
      arg === '--workspace' ||
      arg.startsWith('--filter=')
    ) {
      return { kind: 'uncovered', raw: rawStep, wrapper: null };
    }
    if (arg === '--cwd' || arg === '--env-file' || arg === '--config') {
      i += 1;
      continue;
    }
    if (arg === '--') {
      targetIndex = i + 1;
      break;
    }
    if (arg.startsWith('-')) continue;
    targetIndex = i;
    break;
  }
  const target = targetIndex === undefined ? undefined : args[targetIndex];
  if (target === undefined || targetIndex === undefined) {
    return { kind: 'uncovered', raw: rawStep, wrapper: null };
  }
  if (Object.hasOwn(scripts, target)) {
    if (seen.has(target)) return { kind: 'uncovered', raw: rawStep, wrapper: null };
    const nextSeen = new Set(seen);
    nextSeen.add(target);
    const delegated = analyzeScriptCommand(scripts[target] ?? '', scripts, nextSeen);
    if (
      delegated.hasObserveOnly ||
      delegated.waitedWork.length > 0 ||
      delegated.uncoveredSteps.length > 0
    ) {
      return { kind: 'uncovered', raw: rawStep, wrapper: null };
    }
    return {
      kind: delegated.hasAdmittedStep ? 'admitted' : 'benign',
      raw: rawStep,
      wrapper: null,
    };
  }
  if (SCRIPT_FILE_PATTERN.test(target)) {
    return { kind: 'uncovered', raw: rawStep, wrapper: null };
  }
  return classifyCommandTokens(args.slice(targetIndex), rawStep, scripts, seen);
}

/** Whether a command builds or tests, by itself or as the package script it names. */
function isWork(command: readonly string[]): boolean {
  if (isBuildCommand(command.join(' '))) return true;
  if (command[0] !== 'bun' || command[1] !== 'run') return false;
  const script = firstNonFlag(command.slice(2));
  return script !== undefined && isHeavyScriptName(script);
}

/**
 * Single unified classification rule for direct command invocation, unwrapped `bunx`/`bun x`
 * calls, and `bun run <bin>` calls whose target is not in `package.json` `scripts`.
 */
function classifyCommandTokens(
  effective: readonly string[],
  rawStep: string,
  scripts: Readonly<Record<string, string>>,
  seen: ReadonlySet<string>,
): ClassifiedStep {
  const first = effective[0];
  if (first === undefined) {
    return { kind: 'benign', raw: rawStep, wrapper: null };
  }

  const wrapper = parseQueueWrapperStep(effective);
  if (wrapper !== null) {
    if (wrapper.wait) {
      return {
        kind: commandsOf(wrapper.childTokens).some(isWork) ? 'waited-work' : 'wait',
        raw: rawStep,
        wrapper,
      };
    }
    return {
      kind: wrapper.observeOnly ? 'observe-only' : 'admitted',
      raw: rawStep,
      wrapper,
    };
  }

  const base = path.basename(first);
  if (base === 'devkit-verify') {
    return { kind: 'admitted', raw: rawStep, wrapper: null };
  }
  if (base === 'devkit-release') {
    const subcommand = firstNonFlag(effective.slice(1));
    if (subcommand === 'check' || subcommand === 'gate') {
      return { kind: 'admitted', raw: rawStep, wrapper: null };
    }
  }
  if (base === 'devkit') {
    const subcommand = firstNonFlag(effective.slice(1));
    if (subcommand === 'verify' || subcommand === 'check') {
      return { kind: 'admitted', raw: rawStep, wrapper: null };
    }
    if (subcommand === 'release') {
      const releaseSub = firstNonFlag(effective.slice(2));
      if (releaseSub === 'check' || releaseSub === 'gate') {
        return { kind: 'admitted', raw: rawStep, wrapper: null };
      }
    }
  }
  if (base === 'bun' || base === 'node') {
    const scriptArg = effective[1];
    const subcommand = effective[2];
    if (
      scriptArg !== undefined &&
      RUNNER_SCRIPT_PATTERN.test(scriptArg) &&
      (subcommand === 'check' || subcommand === 'gate')
    ) {
      return { kind: 'admitted', raw: rawStep, wrapper: null };
    }
  }
  if (base === 'bun') {
    if (effective[1] === 'run') {
      return classifyBunRunStep(effective.slice(2), rawStep, scripts, seen);
    }
    if (effective[1] === '--version' || effective[1] === '-v') {
      return { kind: 'benign', raw: rawStep, wrapper: null };
    }
    return { kind: 'uncovered', raw: rawStep, wrapper: null };
  }
  if (TRIVIAL_PLUMBING_COMMANDS.has(base)) {
    return { kind: 'benign', raw: rawStep, wrapper: null };
  }
  return { kind: 'uncovered', raw: rawStep, wrapper: null };
}

function classifyStep(
  rawStep: string,
  scripts: Readonly<Record<string, string>>,
  seen: ReadonlySet<string>,
): ClassifiedStep {
  return classifyCommandTokens(
    stripLeadingPrefixes(tokenizeShellStep(rawStep)),
    rawStep,
    scripts,
    seen,
  );
}

function analyzeScriptCommand(
  command: string,
  scripts: Readonly<Record<string, string>>,
  seen: ReadonlySet<string>,
): ScriptAnalysis {
  const steps = splitTopLevelShellSteps(command).map((rawStep) =>
    classifyStep(rawStep, scripts, seen),
  );
  const wrappers: QueueWrapperInfo[] = [];
  let hasAdmittedStep = false;
  let hasObserveOnly = false;
  let hasWait = false;
  const waitedWork: string[] = [];
  const uncoveredSteps: string[] = [];
  for (const step of steps) {
    if (step.wrapper !== null) wrappers.push(step.wrapper);
    if (step.kind === 'admitted') hasAdmittedStep = true;
    else if (step.kind === 'observe-only') hasObserveOnly = true;
    else if (step.kind === 'wait') hasWait = true;
    else if (step.kind === 'waited-work') waitedWork.push(step.raw);
    else if (step.kind === 'uncovered') uncoveredSteps.push(step.raw);
  }
  return {
    steps,
    wrappers,
    hasAdmittedStep,
    hasObserveOnly,
    hasWait,
    waitedWork,
    uncoveredSteps,
  };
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
      const analysis = analyzeScriptCommand(command, scripts, new Set([script]));
      if (passportProject !== null) {
        const seenProjectFindings = new Set<string>();
        for (const wrapper of analysis.wrappers) {
          const declaredProject = wrapper.project;
          if (declaredProject === null) continue;
          const reason =
            declaredProject === passportProject
              ? 'redundant-project-flag'
              : 'project-passport-mismatch';
          const key = `${reason}:${declaredProject}`;
          if (seenProjectFindings.has(key)) continue;
          seenProjectFindings.add(key);
          findings.push({
            script,
            command,
            severity: 'error',
            reason,
            hint:
              reason === 'redundant-project-flag'
                ? `remove --project ${declaredProject} from "${script}" — DevKit reads identity.project from .passport.json automatically`
                : `--project ${declaredProject} in "${script}" contradicts .passport.json (${passportProject}); remove --project or align the passport`,
          });
        }
      }
      if (isHeavyScriptName(script) && analysis.hasObserveOnly) {
        findings.push({
          script,
          command,
          severity: 'error',
          reason: 'bypass-observe-only',
          hint: `remove --observe-only so "${script}" enters the shared node queue`,
        });
      }
      for (const step of analysis.waitedWork) {
        findings.push({
          script,
          command,
          severity: 'error',
          reason: 'bypass-wait',
          hint: `"${step}" in "${script}" is work, not a wait: name its kind (build, test, verify) so it enters the shared node queue`,
        });
      }
      if (analysis.wrappers.some((wrapper) => wrapper.compoundShellWithoutPlan)) {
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
      if (analysis.uncoveredSteps.length > 0) {
        const stepList = analysis.uncoveredSteps.map((step) => `"${step}"`).join(', ');
        findings.push({
          script,
          command,
          severity: 'error',
          reason: 'unwrapped-heavy-script',
          hint: `wrap uncovered step(s) ${stepList} in "${script}" with devkit run or devkit run --label <name> --kind <kind> -- …`,
        });
      } else if (
        !analysis.hasAdmittedStep &&
        !analysis.hasObserveOnly &&
        !analysis.hasWait &&
        analysis.waitedWork.length === 0
      ) {
        findings.push({
          script,
          command,
          severity: 'error',
          reason: 'unwrapped-heavy-script',
          hint: `wrap "${script}" with devkit run or devkit run --label <name> --kind <kind> -- …`,
        });
      }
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

/** Human-readable report for `devkit doctor --run-queue`. */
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
