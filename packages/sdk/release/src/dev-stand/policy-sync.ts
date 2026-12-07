import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import {
  orNullWhenAbsent,
  readTextOrNull,
  statOrNull,
} from '../../../src/fs-presence.ts';
import {
  archivePreviousPolicy,
  NODE_POLICY_HISTORY_DIRECTORY,
} from '../node/policy/policy.ts';
import {
  judgeReleaseMemoryPolicy,
  RELEASE_MEMORY_FILE,
  type ReleaseMemory,
  ReleaseMemoryFileSchema,
  type ReleaseMemoryPm2Probe,
  type ReleaseMemorySystemdProbe,
} from '../node/policy/release-memory-contract.ts';
import { NodeStateLockTimeoutError, withNodeStateLock } from '../node/state-lock.ts';
import { sliceCgroupPath } from '../run/envelope.ts';
import {
  OUTSIDE_QUEUE_POLICY_FILE,
  readOutsideQueuePolicy,
} from '../run/outside-queue.ts';
import {
  type DevStandDeclaration,
  DevStandRunnerRefusal,
  formatDevStandZodIssues,
  resolveDevStandRoleUnit,
} from './contract.ts';

const MAX_PAUSABLE_STANDS = 32;
const MAX_KEEP_STANDS = 32;

/** Result of synchronizing `release-memory.json` for a DEV stand apply or remove. */
export interface ReleaseMemorySyncResult {
  status: 'updated' | 'unchanged' | 'removed' | 'skipped';
  path: string;
  archivedPath: string | null;
  reason: string | null;
  warnings: string[];
}

/** Result of verifying that `outside-queue.json` exempts the stand's slice cgroup path. */
export interface OutsideQueueCheckResult {
  status: 'absent' | 'exempt' | 'warning';
  expectedCgroup: string;
  warning: string | null;
}

function parseExistingReleaseMemory(target: string, raw: string): ReleaseMemory {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new DevStandRunnerRefusal(
      'dev-stand-policy-refused',
      `existing ${target} is not valid JSON`,
      { cause: error },
    );
  }
  const parsed = ReleaseMemoryFileSchema.safeParse(json);
  if (!parsed.success) {
    throw new DevStandRunnerRefusal(
      'dev-stand-policy-refused',
      `existing ${target} is not a valid release-memory/v1 document: ${formatDevStandZodIssues(parsed.error)}`,
    );
  }
  return parsed.data;
}

function buildReleaseMemoryDocument(input: {
  pausePm2: ReleaseMemory['pausePm2'];
  keepPm2: ReleaseMemory['keepPm2'];
  pauseSystemd: Array<{ unit: string; reason: string }>;
  keepSystemd: Array<{ unit: string; reason: string }>;
  systemdSlice: string | undefined;
}): {
  schema: 'release-memory/v1';
  pausePm2?: Array<{ name: string; reason: string }>;
  keepPm2?: Array<{ name: string; reason: string }>;
  pauseSystemd?: Array<{ unit: string; reason: string }>;
  keepSystemd?: Array<{ unit: string; reason: string }>;
  systemdSlice?: string;
} {
  return {
    schema: 'release-memory/v1',
    ...(input.pausePm2 && input.pausePm2.length > 0 ? { pausePm2: input.pausePm2 } : {}),
    ...(input.keepPm2 && input.keepPm2.length > 0 ? { keepPm2: input.keepPm2 } : {}),
    ...(input.pauseSystemd.length > 0 ? { pauseSystemd: input.pauseSystemd } : {}),
    ...(input.keepSystemd.length > 0 ? { keepSystemd: input.keepSystemd } : {}),
    ...(input.systemdSlice !== undefined ? { systemdSlice: input.systemdSlice } : {}),
  };
}

/**
 * Synchronize a DEV stand's role units into `<policyDir>/release-memory.json` under the node
 * state lock, archiving previous revisions under `<stateRoot>/node-policy-history/`.
 * Preserves all `pausePm2`, `keepPm2`, and unrelated systemd entries untouched.
 */
export async function syncReleaseMemoryForDevStand(input: {
  action: 'apply' | 'remove';
  declaration: DevStandDeclaration;
  policyDir: string;
  stateRoot: string;
  explicitSync: boolean;
  liveJudge?: {
    pm2?: ReleaseMemoryPm2Probe;
    systemd?: ReleaseMemorySystemdProbe;
  };
  now?: () => Date;
}): Promise<ReleaseMemorySyncResult> {
  const target = path.join(input.policyDir, RELEASE_MEMORY_FILE);
  const policyStat = await statOrNull(input.policyDir);
  if (policyStat === null || !policyStat.isDirectory()) {
    if (input.explicitSync) {
      throw new DevStandRunnerRefusal(
        'dev-stand-policy-refused',
        `policy directory ${input.policyDir} does not exist; cannot synchronize ${RELEASE_MEMORY_FILE}`,
      );
    }
    return {
      status: 'skipped',
      path: target,
      archivedPath: null,
      reason: 'unmanaged-host',
      warnings: [
        `policy directory ${input.policyDir} is absent; skipped ${RELEASE_MEMORY_FILE} synchronization`,
      ],
    };
  }

  const now = (input.now ?? (() => new Date()))();
  const historyDir = path.join(input.stateRoot, NODE_POLICY_HISTORY_DIRECTORY);

  try {
    return await withNodeStateLock(
      { stateRoot: input.stateRoot, name: 'release-memory-policy' },
      async (): Promise<ReleaseMemorySyncResult> => {
        const existingText = await readTextOrNull(target);
        const existing =
          existingText === null ? null : parseExistingReleaseMemory(target, existingText);

        const standEntries = input.declaration.roles.map((role) => ({
          unit: resolveDevStandRoleUnit(input.declaration.id, role),
          mode: role.memoryPause.mode,
          reason: role.memoryPause.reason,
        }));
        const standUnitSet = new Set(standEntries.map((entry) => entry.unit));

        const pausePm2 = existing?.pausePm2 ? [...existing.pausePm2] : undefined;
        const keepPm2 = existing?.keepPm2 ? [...existing.keepPm2] : undefined;
        const existingPm2Names = new Set([
          ...(pausePm2 ?? []).map((entry) => entry.name),
          ...(keepPm2 ?? []).map((entry) => entry.name),
        ]);

        const retainedPauseSystemd = (existing?.pauseSystemd ?? []).filter(
          (entry) => !standUnitSet.has(entry.unit),
        );
        const retainedKeepSystemd = (existing?.keepSystemd ?? []).filter(
          (entry) => !standUnitSet.has(entry.unit),
        );

        if (input.action === 'remove') {
          if (existing === null) {
            return {
              status: 'unchanged',
              path: target,
              archivedPath: null,
              reason: 'policy-absent',
              warnings: [],
            };
          }
          const totalPausable = (pausePm2?.length ?? 0) + retainedPauseSystemd.length;
          const totalKept = (keepPm2?.length ?? 0) + retainedKeepSystemd.length;
          if (totalPausable === 0 && totalKept === 0) {
            const archivedPath =
              existingText !== null
                ? await archivePreviousPolicy(
                    historyDir,
                    RELEASE_MEMORY_FILE,
                    existingText,
                    now,
                  )
                : null;
            await orNullWhenAbsent(() => unlink(target));
            return {
              status: 'removed',
              path: target,
              archivedPath,
              reason: 'no-stands-remaining',
              warnings: [],
            };
          }
          if (totalPausable === 0) {
            throw new DevStandRunnerRefusal(
              'dev-stand-policy-refused',
              `removing stand "${input.declaration.id}" from ${target} would leave zero pausable stands while ${totalKept} kept stand(s) remain; remove the remaining kept entries or add another pausable stand first`,
            );
          }
          const hasAnySystemd =
            retainedPauseSystemd.length > 0 || retainedKeepSystemd.length > 0;
          const nextDoc = buildReleaseMemoryDocument({
            pausePm2,
            keepPm2,
            pauseSystemd: retainedPauseSystemd,
            keepSystemd: retainedKeepSystemd,
            systemdSlice: hasAnySystemd ? existing.systemdSlice : undefined,
          });
          return await validateAndWriteReleaseMemory({
            target,
            historyDir,
            existingText,
            nextDoc,
            liveJudge: input.liveJudge,
            now,
          });
        }

        if (
          existing?.systemdSlice !== undefined &&
          existing.systemdSlice !== input.declaration.slice
        ) {
          throw new DevStandRunnerRefusal(
            'dev-stand-policy-refused',
            `existing ${target} pins systemdSlice="${existing.systemdSlice}", which conflicts with stand slice "${input.declaration.slice}"`,
          );
        }
        for (const entry of standEntries) {
          if (existingPm2Names.has(entry.unit)) {
            throw new DevStandRunnerRefusal(
              'dev-stand-policy-refused',
              `systemd unit "${entry.unit}" collides with an existing PM2 entry in ${target}`,
            );
          }
        }

        const nextPauseSystemd = [...retainedPauseSystemd];
        const nextKeepSystemd = [...retainedKeepSystemd];
        for (const entry of standEntries) {
          if (entry.mode === 'pausable') {
            nextPauseSystemd.push({ unit: entry.unit, reason: entry.reason });
          } else {
            nextKeepSystemd.push({ unit: entry.unit, reason: entry.reason });
          }
        }

        const totalPausable = (pausePm2?.length ?? 0) + nextPauseSystemd.length;
        if (totalPausable > MAX_PAUSABLE_STANDS) {
          throw new DevStandRunnerRefusal(
            'dev-stand-policy-refused',
            `synchronizing stand "${input.declaration.id}" would declare ${totalPausable} pausable stands, exceeding the ${MAX_PAUSABLE_STANDS}-stand cap in ${RELEASE_MEMORY_FILE}`,
          );
        }
        if (nextKeepSystemd.length > MAX_KEEP_STANDS) {
          throw new DevStandRunnerRefusal(
            'dev-stand-policy-refused',
            `synchronizing stand "${input.declaration.id}" would declare ${nextKeepSystemd.length} kept systemd stands, exceeding the ${MAX_KEEP_STANDS}-stand cap in ${RELEASE_MEMORY_FILE}`,
          );
        }
        if (totalPausable === 0) {
          if (input.explicitSync || existing !== null) {
            throw new DevStandRunnerRefusal(
              'dev-stand-policy-refused',
              `cannot synchronize ${target}: stand "${input.declaration.id}" leaves zero pausable stands (release-memory/v1 requires at least one pausable stand)`,
            );
          }
          return {
            status: 'skipped',
            path: target,
            archivedPath: null,
            reason: 'no-pausable-stands',
            warnings: [
              `skipped ${RELEASE_MEMORY_FILE} synchronization: stand "${input.declaration.id}" has only memoryPause.mode="keep" roles and no pausable stands exist yet`,
            ],
          };
        }

        const nextDoc = buildReleaseMemoryDocument({
          pausePm2,
          keepPm2,
          pauseSystemd: nextPauseSystemd,
          keepSystemd: nextKeepSystemd,
          systemdSlice: existing?.systemdSlice ?? input.declaration.slice,
        });
        return await validateAndWriteReleaseMemory({
          target,
          historyDir,
          existingText,
          nextDoc,
          liveJudge: input.liveJudge,
          now,
        });
      },
    );
  } catch (error) {
    if (error instanceof NodeStateLockTimeoutError) {
      throw new DevStandRunnerRefusal(
        'dev-stand-policy-refused',
        `timed out waiting for release-memory policy lock under ${input.stateRoot}`,
        { cause: error },
      );
    }
    throw error;
  }
}

async function validateAndWriteReleaseMemory(input: {
  target: string;
  historyDir: string;
  existingText: string | null;
  nextDoc: unknown;
  liveJudge?: {
    pm2?: ReleaseMemoryPm2Probe;
    systemd?: ReleaseMemorySystemdProbe;
  };
  now: Date;
}): Promise<ReleaseMemorySyncResult> {
  const validated = ReleaseMemoryFileSchema.safeParse(input.nextDoc);
  if (!validated.success) {
    throw new DevStandRunnerRefusal(
      'dev-stand-policy-refused',
      `computed ${RELEASE_MEMORY_FILE} failed validation: ${formatDevStandZodIssues(validated.error)}`,
    );
  }
  const nextText = `${JSON.stringify(validated.data, null, 2)}\n`;
  if (input.existingText === nextText) {
    return {
      status: 'unchanged',
      path: input.target,
      archivedPath: null,
      reason: null,
      warnings: [],
    };
  }
  if (input.liveJudge !== undefined) {
    const verdict = await judgeReleaseMemoryPolicy(
      nextText,
      input.liveJudge.pm2,
      input.liveJudge.systemd,
    );
    if (verdict.verdict === 'refused') {
      throw new DevStandRunnerRefusal('dev-stand-policy-refused', verdict.said);
    }
  }
  const archivedPath =
    input.existingText !== null
      ? await archivePreviousPolicy(
          input.historyDir,
          RELEASE_MEMORY_FILE,
          input.existingText,
          input.now,
        )
      : null;
  await writeFileAtomic(input.target, nextText, {
    mode: 0o644,
    durability: 'directory',
  });
  return {
    status: 'updated',
    path: input.target,
    archivedPath,
    reason: null,
    warnings: [],
  };
}

/**
 * Verify that `<policyDir>/outside-queue.json` (when present) exempts `sliceCgroupPath(slice)`
 * (for example `dev.slice/dev-stands.slice`, without a leading `/`).
 */
export async function checkOutsideQueueForDevStand(input: {
  slice: string;
  policyDir: string;
}): Promise<OutsideQueueCheckResult> {
  const expectedCgroup = sliceCgroupPath(input.slice);
  let policy: Awaited<ReturnType<typeof readOutsideQueuePolicy>>;
  try {
    policy = await readOutsideQueuePolicy(input.policyDir);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      status: 'warning',
      expectedCgroup,
      warning: `${OUTSIDE_QUEUE_POLICY_FILE} could not be parsed (${detail}); ensure exemptCgroups includes "${expectedCgroup}"`,
    };
  }
  if (policy === null) {
    return { status: 'absent', expectedCgroup, warning: null };
  }
  const exempt = policy.exemptCgroups ?? [];
  const covered = exempt.some(
    (prefix) => expectedCgroup === prefix || expectedCgroup.startsWith(`${prefix}/`),
  );
  if (covered) {
    return { status: 'exempt', expectedCgroup, warning: null };
  }
  const malformedMatches = exempt.filter(
    (entry) =>
      entry.startsWith('/') ||
      entry === input.slice ||
      entry === `/${input.slice}` ||
      entry === `/${expectedCgroup}`,
  );
  const malformedHint =
    malformedMatches.length > 0
      ? ` (found non-matching entry ${malformedMatches.map((entry) => JSON.stringify(entry)).join(', ')} — systemd cgroup paths omit any leading "/" and expand parent slices)`
      : '';
  return {
    status: 'warning',
    expectedCgroup,
    warning: `${path.join(input.policyDir, OUTSIDE_QUEUE_POLICY_FILE)} does not exempt "${expectedCgroup}" in exemptCgroups${malformedHint}; add "${expectedCgroup}" so DEV stand activity is not flagged as outside-queue load`,
  };
}
