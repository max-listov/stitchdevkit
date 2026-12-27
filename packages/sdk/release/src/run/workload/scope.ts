import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runFiniteCommand } from '../../../../src/command.ts';
import { isMissing } from '../../../../src/fs-presence.ts';
import { parseProperties, scalarProperty } from '../../foreign-text/systemctl.ts';
import { userManagerPrefix } from '../envelope-stop.ts';
import { RunWorkloadError } from './errors.ts';

const CgroupIdentitySchema = z
  .string()
  .startsWith('/')
  .refine((value) => !value.split('/').some((part) => part === '.' || part === '..'));

/** Both scope families that may describe a run's unit in observer sidecars. */
export const RunScopeUnitSchema = z
  .string()
  .regex(/^(?:devkit-workload-[0-9a-f-]{36}|devkit-run-[0-9a-f]{12})\.scope$/);

/** Managed workload scopes written into `run-admissions/v2` (compatible with 0.290.1 readers). */
export const RunWorkloadScopeSchema = z
  .strictObject({
    unit: z.string().regex(/^devkit-workload-[0-9a-f-]{36}\.scope$/),
    manager: z.enum(['user', 'system']),
    phase: z.enum(['pending', 'running', 'closing']),
    cgroup: CgroupIdentitySchema.optional(),
  })
  .refine((scope) => scope.phase !== 'running' || scope.cgroup !== undefined, {
    error: 'A running workload requires its measured cgroup identity.',
  });
export type RunWorkloadScope = z.infer<typeof RunWorkloadScopeSchema>;

export async function runWorkloadManagerCommand(scope: RunWorkloadScope, args: string[]) {
  const [executable, ...argv] = [
    ...userManagerPrefix(scope.manager),
    '/usr/bin/systemctl',
    `--${scope.manager}`,
    ...args,
  ];
  if (!executable) throw new RunWorkloadError('run-workload-manager-unavailable');
  return runFiniteCommand({
    argv: [executable === 'env' ? '/usr/bin/env' : executable, ...argv],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 65_536 } },
    timeoutMs: 10_000,
  });
}

async function cgroupIsEmpty(cgroup: string, absentAllowed: boolean): Promise<boolean> {
  const events = await readFile(
    path.join('/sys/fs/cgroup', CgroupIdentitySchema.parse(cgroup), 'cgroup.events'),
    'utf8',
  ).catch((error: unknown) => {
    if (absentAllowed && isMissing(error)) return 'populated 0';
    throw error;
  });
  if (/^populated 0$/m.test(events)) return true;
  if (/^populated 1$/m.test(events)) return false;
  throw new RunWorkloadError(
    'run-workload-scope-unreadable',
    'populated evidence is unavailable',
  );
}

async function terminalScopeIsEmpty(scope: RunWorkloadScope): Promise<boolean> {
  // A pending guard cannot authorize a payload without first persisting its cgroup.
  if (!scope.cgroup) return true;
  if (await cgroupIsEmpty(scope.cgroup, true)) return true;
  throw new RunWorkloadError(
    'run-workload-scope-unreadable',
    'manager lost a still populated cgroup',
  );
}

async function scopeIsEmpty(scope: RunWorkloadScope): Promise<boolean> {
  const result = await runWorkloadManagerCommand(scope, [
    'show',
    scope.unit,
    '--property=LoadState,ControlGroup,ActiveState,SubState',
  ]);
  const properties = parseProperties(new TextDecoder().decode(result.stdout));
  const field = (name: string) => scalarProperty(properties, name);
  if (
    field('LoadState') === 'not-found' &&
    (result.exitCode === 0 || result.exitCode === 4)
  )
    return terminalScopeIsEmpty(scope);
  if (result.exitCode !== 0 || field('LoadState') !== 'loaded')
    throw new RunWorkloadError(
      'run-workload-scope-unreadable',
      'manager did not identify the unit',
    );
  const cgroup = field('ControlGroup');
  if (
    cgroup === '' &&
    field('ActiveState') === 'failed' &&
    (field('SubState') === 'dead' || field('SubState') === 'failed')
  )
    return terminalScopeIsEmpty(scope);
  if (cgroup === '')
    throw new RunWorkloadError(
      'run-workload-scope-transition',
      'cgroup metadata is not yet terminal',
    );
  if (!CgroupIdentitySchema.safeParse(cgroup).success || cgroup === undefined)
    throw new RunWorkloadError(
      'run-workload-scope-unreadable',
      'cgroup identity is unavailable',
    );
  if (scope.cgroup !== undefined && cgroup !== scope.cgroup)
    throw new RunWorkloadError(
      'run-workload-scope-identity-changed',
      'manager cgroup differs',
    );
  return cgroupIsEmpty(cgroup, false);
}

/** Call only after persisting the closing fence under the admission lock. */
export async function closeRunWorkloadScope(scope: RunWorkloadScope): Promise<void> {
  if (process.platform !== 'linux')
    throw new RunWorkloadError(
      'run-workload-unsupported',
      'Linux cgroup lifetime is required',
    );
  const deadline = performance.now() + 10_000;
  let stopRequested = false;
  while (performance.now() < deadline) {
    try {
      if (await scopeIsEmpty(scope)) {
        await runWorkloadManagerCommand(scope, ['reset-failed', scope.unit]);
        return;
      }
    } catch (error) {
      // A scope that is still settling or already gone is polled again; anything else is a refusal.
      const settling =
        error instanceof RunWorkloadError &&
        error.code === 'run-workload-scope-transition';
      if (!(isMissing(error) || settling)) throw error;
    }
    if (!stopRequested) {
      await runWorkloadManagerCommand(scope, [
        'kill',
        '--kill-whom=all',
        '--signal=SIGKILL',
        scope.unit,
      ]);
      await runWorkloadManagerCommand(scope, ['stop', scope.unit]);
      stopRequested = true;
    }
    await Bun.sleep(20);
  }
  throw new RunWorkloadError(
    'run-workload-cleanup-unverified',
    'the whole cgroup is not empty',
  );
}
