import { z } from 'zod';
import type { DoctorCheck } from './doctor-schema.ts';

const NextjsStopExitPolicySchema = z.strictObject({
  kind: z.string(),
  codes: z.array(z.number().int()),
});

export const NextjsRuntimeProcessSubjectSchema = z.strictObject({
  name: z.string().min(1),
  executable: z.string().min(1),
  interpreter: z.string().optional(),
  interpreterArgs: z.array(z.string()).optional(),
  args: z.array(z.string()).optional(),
  outputs: z.array(z.string()),
  runtimeStatePaths: z.array(z.string()),
  stopExitPolicy: NextjsStopExitPolicySchema.optional(),
});

const NextjsRuntimePolicySubjectSchema = z.strictObject({
  supervisorId: z.string().optional(),
  processes: z.array(NextjsRuntimeProcessSubjectSchema),
});
export type NextjsRuntimePolicySubject = z.infer<typeof NextjsRuntimePolicySubjectSchema>;

const NextjsRuntimeFindingSchema = z.strictObject({
  code: z.enum(['missing-route-cache-runtime-state', 'missing-bun-stop-exit-policy']),
  processName: z.string().min(1),
  detail: z.string().min(1),
});
type NextjsRuntimeFinding = z.infer<typeof NextjsRuntimeFindingSchema>;

const NextjsRuntimePolicyVerdictSchema = z.strictObject({
  status: z.enum(['not-applicable', 'passed', 'warning']),
  matchedProcesses: z.array(z.string()),
  findings: z.array(NextjsRuntimeFindingSchema),
  detail: z.string().min(1),
});
export type NextjsRuntimePolicyVerdict = z.infer<typeof NextjsRuntimePolicyVerdictSchema>;

function normalizePath(value: string): string {
  const posix = value.replaceAll('\\', '/');
  const absolute = posix.startsWith('/');
  const segments: string[] = [];
  for (const part of posix.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (segments.length > 0 && segments[segments.length - 1] !== '..') segments.pop();
      else if (!absolute) segments.push('..');
    } else {
      segments.push(part);
    }
  }
  const joined = segments.join('/');
  if (!joined) return absolute ? '/' : '.';
  return absolute ? `/${joined}` : joined;
}

export function isNextjsBinaryPath(normalizedPath: string): boolean {
  return /(?:^|\/)(?:node_modules\/\.bin\/next|node_modules\/next\/dist\/bin\/next)$/.test(
    normalizedPath,
  );
}

function isBunBinaryPath(normalizedPath: string): boolean {
  return /(?:^|\/)bun$/.test(normalizedPath);
}

/**
 * Inspects declared processes for Next.js runtime contract gaps that can deadlock future PM2
 * releases:
 * - missing `<.next>/server/route-cache` in `runtimeStatePaths` (Next.js writes route cache
 *   entries there at runtime, mutating the sealed `.next` output digest);
 * - missing `stopExitPolicy: { kind: 'signal-exit-code', codes: [130, 143] }` when running
 *   Next.js under PM2 with `bun --bun` (`bun --bun next start` exits 130 on SIGINT / 143 on
 *   SIGTERM).
 */
export function inspectNextjsRuntimePolicy(
  input: NextjsRuntimePolicySubject,
): NextjsRuntimePolicyVerdict {
  const subject = NextjsRuntimePolicySubjectSchema.parse(input);
  const matchedProcesses: string[] = [];
  const findings: NextjsRuntimeFinding[] = [];
  for (const process of subject.processes) {
    const normalizedOutputs = process.outputs.map(normalizePath);
    const nextOutputs = normalizedOutputs.filter(
      (output) => output === '.next' || output.endsWith('/.next'),
    );
    const normalizedExecutable = normalizePath(process.executable);
    const args = process.args ?? [];
    const interpreterArgs = process.interpreterArgs ?? [];
    const interpreterIsBun =
      typeof process.interpreter === 'string' &&
      isBunBinaryPath(normalizePath(process.interpreter));
    const runsUnderBunFlag =
      (interpreterIsBun && interpreterArgs.includes('--bun')) ||
      (isBunBinaryPath(normalizedExecutable) && args.includes('--bun'));
    const isNextByCommand =
      (isNextjsBinaryPath(normalizedExecutable) && args.includes('start')) ||
      (runsUnderBunFlag &&
        args.includes('start') &&
        args.some((arg) => arg === 'next' || arg.endsWith('/next')));
    if (nextOutputs.length === 0 && !isNextByCommand) continue;
    matchedProcesses.push(process.name);

    const normalizedStatePaths = process.runtimeStatePaths.map(normalizePath);
    for (const nextOutput of nextOutputs) {
      const expectedRouteCache = `${nextOutput}/server/route-cache`;
      const covered = normalizedStatePaths.some(
        (statePath) =>
          statePath === expectedRouteCache ||
          expectedRouteCache.startsWith(`${statePath}/`),
      );
      if (!covered) {
        findings.push({
          code: 'missing-route-cache-runtime-state',
          processName: process.name,
          detail: `process ${process.name} serves Next.js output ${nextOutput} without ${expectedRouteCache} in runtimeStatePaths (Next.js writes route cache entries there at runtime, mutating the sealed output digest)`,
        });
      }
    }

    if (subject.supervisorId === 'pm2' && runsUnderBunFlag) {
      const codes =
        process.stopExitPolicy?.kind === 'signal-exit-code'
          ? process.stopExitPolicy.codes
          : [];
      if (!codes.includes(130) || !codes.includes(143)) {
        findings.push({
          code: 'missing-bun-stop-exit-policy',
          processName: process.name,
          detail: `process ${process.name} runs Next.js under PM2 with bun --bun without stopExitPolicy: { kind: 'signal-exit-code', codes: [130, 143] } (bun --bun next start exits 130 on SIGINT / 143 on SIGTERM)`,
        });
      }
    }
  }
  if (matchedProcesses.length === 0) {
    return NextjsRuntimePolicyVerdictSchema.parse({
      status: 'not-applicable',
      matchedProcesses: [],
      findings: [],
      detail: 'no Next.js processes declared',
    });
  }
  if (findings.length === 0) {
    return NextjsRuntimePolicyVerdictSchema.parse({
      status: 'passed',
      matchedProcesses,
      findings: [],
      detail: `Next.js runtime contract satisfied for ${matchedProcesses.join(', ')}`,
    });
  }
  return NextjsRuntimePolicyVerdictSchema.parse({
    status: 'warning',
    matchedProcesses,
    findings,
    detail: findings.map((finding) => finding.detail).join('; '),
  });
}

/** Non-blocking `devkit-doctor` check emitted only when a project declares Next.js processes. */
export function nextjsRuntimeDoctorCheck(
  input: NextjsRuntimePolicySubject,
): DoctorCheck | null {
  const verdict = inspectNextjsRuntimePolicy(input);
  if (verdict.status === 'not-applicable') return null;
  return {
    id: 'nextjs-runtime-contract',
    status: verdict.status,
    blocking: false,
    detail: verdict.detail,
  };
}
