import path from 'node:path';
import { z } from 'zod';
import { readTextOrNull } from './fs-presence.ts';
import {
  NODE_ROOT_ENVIRONMENT,
  REFUSE_REAL_NODE_ROOT_ENVIRONMENT,
  underNodeRoot,
} from './node-target-root.ts';
import { osAccountOf } from './os-account.ts';
import {
  parseRunProgressEnvironment,
  RUN_PROGRESS_DISABLED,
  RUN_PROGRESS_ENVIRONMENT,
  type RunProgressEnvironment,
} from './run-progress-contract.ts';
import { RunProgressReadError } from './run-progress-files.ts';

/** Resolve the current OS account's real (unrooted) run-progress directory. */
async function realAccountRunProgressRoot(): Promise<string> {
  const uid = process.geteuid?.();
  if (uid === undefined) {
    throw new RunProgressReadError(
      'store-unreadable',
      'cannot resolve OS account without effective UID',
    );
  }
  const { home } = await osAccountOf(uid).catch((cause: unknown) => {
    throw new RunProgressReadError(
      'store-unreadable',
      `cannot resolve account home for uid ${uid}`,
      cause,
    );
  });
  return path.join(home, '.local', 'state', 'stitchdevkit', 'run-progress');
}

/** Account-local progress root used on unmanaged hosts beside `named-runs`, rooted under `DEVKIT_NODE_ROOT` when staged. */
export async function accountRunProgressRoot(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): Promise<string> {
  const realRoot = await realAccountRunProgressRoot();
  const targetRoot =
    environment[NODE_ROOT_ENVIRONMENT] !== undefined
      ? path.resolve(environment[NODE_ROOT_ENVIRONMENT])
      : '/';
  return underNodeRoot(targetRoot, realRoot);
}

const MinimalNodeEnvelopeSchema = z.object({
  schema: z.literal('node-run-envelope/v2'),
  policy: z.object({
    admissionRoot: z.string().min(1).optional(),
  }),
});

const MinimalNodeProfileSchema = z.object({
  stateRoot: z.string().min(1),
});

const MinimalNodeQueuePolicySchema = z.object({
  schema: z.literal('node-run-queue/v1'),
  stateRoot: z.string().startsWith('/').optional(),
});

async function readOptionalHostConfig(file: string): Promise<string | null> {
  // tolerates: optional host config may be absent or unreadable in restricted environments; remaining host roots still apply.
  return readTextOrNull(file).catch(() => null);
}

/** Resolve the ambient host's real run-progress roots so `DEVKIT_REFUSE_REAL_NODE_ROOT=1` blocks leaks to any of them. */
async function hostRunProgressRoots(): Promise<Set<string>> {
  const roots = new Set<string>();
  // tolerates: account lookup may fail in restricted environments; remaining host roots still apply.
  const accountRoot = await realAccountRunProgressRoot().catch(() => null);
  if (accountRoot !== null) {
    roots.add(path.resolve(accountRoot));
    const accountStateDir = path.dirname(accountRoot);
    const localQueuePolicy = await readOptionalHostConfig(
      path.join(accountStateDir, 'run-queue-policy.json'),
    );
    if (localQueuePolicy !== null) {
      try {
        const parsed = MinimalNodeQueuePolicySchema.safeParse(
          JSON.parse(localQueuePolicy),
        );
        if (parsed.success && parsed.data.stateRoot) {
          roots.add(path.resolve(parsed.data.stateRoot, 'run-progress'));
        }
      } catch {
        // tolerates: malformed host policy does not suppress checking the remaining host roots.
      }
    }
  }
  if (process.platform === 'linux') {
    roots.add('/var/lib/stitchdevkit/apps/run-progress');
    const configDir = '/etc/stitchdevkit';
    const envelopeText = await readOptionalHostConfig(
      path.join(configDir, 'run-envelope.json'),
    );
    if (envelopeText !== null) {
      try {
        const parsed = MinimalNodeEnvelopeSchema.safeParse(JSON.parse(envelopeText));
        if (parsed.success && parsed.data.policy.admissionRoot) {
          roots.add(path.resolve(parsed.data.policy.admissionRoot, 'run-progress'));
        }
      } catch {
        // tolerates: malformed host envelope does not suppress checking other host roots.
      }
    }
    const profileText = await readOptionalHostConfig(
      path.join(configDir, 'apps-profile.json'),
    );
    if (profileText !== null) {
      try {
        const parsed = MinimalNodeProfileSchema.safeParse(JSON.parse(profileText));
        if (parsed.success) {
          roots.add(path.resolve(parsed.data.stateRoot, 'run-progress'));
        }
      } catch {
        // tolerates: malformed host profile does not suppress checking other host roots.
      }
    }
  } else if (process.platform === 'darwin') {
    const uid = process.geteuid?.();
    if (uid !== undefined) {
      // tolerates: account lookup may fail in restricted environments; remaining host roots still apply.
      const account = await osAccountOf(uid).catch(() => null);
      if (account !== null) {
        const appRoot = path.join(
          account.home,
          'Library/Application Support/StitchDevKit/apps',
        );
        roots.add(path.resolve(appRoot, 'state', 'run-progress'));
        const queuePolicyText = await readOptionalHostConfig(
          path.join(appRoot, 'run-queue-policy.json'),
        );
        if (queuePolicyText !== null) {
          try {
            const parsed = MinimalNodeQueuePolicySchema.safeParse(
              JSON.parse(queuePolicyText),
            );
            if (parsed.success && parsed.data.stateRoot) {
              roots.add(path.resolve(parsed.data.stateRoot, 'run-progress'));
            }
          } catch {
            // tolerates: malformed host queue policy does not suppress checking other host roots.
          }
        }
      }
    }
  }
  return roots;
}

/** Whether `candidateRoot` points at the host's real run-progress directory rather than an isolated fixture root. */
export async function isHostRunProgressRoot(candidateRoot: string): Promise<boolean> {
  const resolved = path.resolve(candidateRoot);
  const hosts = await hostRunProgressRoots();
  return hosts.has(resolved);
}

/**
 * Whether this call or the enclosing test process forbids touching real host node roots.
 * A synthetic `environment: {}` passed inside a test worker never clears the process-level guard.
 */
export function refusesRealNodeRoot(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): boolean {
  return (
    environment[REFUSE_REAL_NODE_ROOT_ENVIRONMENT] === '1' ||
    Bun.env[REFUSE_REAL_NODE_ROOT_ENVIRONMENT] === '1'
  );
}

/**
 * Resolve where a standalone executor writes progress when no parent run handed it a context.
 * Returns `null` when a test run opted out of touching the host's real node state (`off` or
 * `DEVKIT_REFUSE_REAL_NODE_ROOT=1` pointing at host state).
 */
export async function resolveStandaloneProgressContext(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): Promise<RunProgressEnvironment | null> {
  if (environment[RUN_PROGRESS_ENVIRONMENT] === RUN_PROGRESS_DISABLED) {
    return null;
  }
  const refuseRealHost = refusesRealNodeRoot(environment);
  const inherited = parseRunProgressEnvironment(environment[RUN_PROGRESS_ENVIRONMENT]);
  if (inherited !== null) {
    if (refuseRealHost && (await isHostRunProgressRoot(inherited.root))) {
      return null;
    }
    return inherited;
  }
  const targetRoot =
    environment[NODE_ROOT_ENVIRONMENT] !== undefined
      ? path.resolve(environment[NODE_ROOT_ENVIRONMENT])
      : '/';
  if (refuseRealHost && targetRoot === '/') {
    return null;
  }
  if (process.platform === 'linux') {
    const configDir = path.join(targetRoot, 'etc', 'stitchdevkit');
    const envelopeText = await readTextOrNull(path.join(configDir, 'run-envelope.json'));
    if (envelopeText !== null) {
      const parsedEnvelope = MinimalNodeEnvelopeSchema.safeParse(
        JSON.parse(envelopeText),
      );
      if (parsedEnvelope.success) {
        let stateRoot = parsedEnvelope.data.policy.admissionRoot;
        if (stateRoot === undefined) {
          const profileText = await readTextOrNull(
            path.join(configDir, 'apps-profile.json'),
          );
          if (profileText !== null) {
            const parsedProfile = MinimalNodeProfileSchema.safeParse(
              JSON.parse(profileText),
            );
            if (parsedProfile.success) stateRoot = parsedProfile.data.stateRoot;
          }
        }
        if (stateRoot !== undefined) {
          const progressRoot = path.join(stateRoot, 'run-progress');
          if (refuseRealHost && (await isHostRunProgressRoot(progressRoot))) {
            return null;
          }
          return {
            root: progressRoot,
            runId: null,
            parentId: null,
            admissionId: null,
            namedRunId: null,
            label: null,
            project: null,
            scope: null,
            visibility: 'group',
          };
        }
      }
    }
  }
  const accountRoot = await accountRunProgressRoot(environment);
  if (refuseRealHost && (await isHostRunProgressRoot(accountRoot))) {
    return null;
  }
  return {
    root: accountRoot,
    runId: null,
    parentId: null,
    admissionId: null,
    namedRunId: null,
    label: null,
    project: null,
    scope: null,
    visibility: 'private',
  };
}
