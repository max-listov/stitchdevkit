import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import {
  commandText,
  declaredEnvironment,
  runFiniteCommand,
} from '../../../../src/command.ts';
import { thisAccountName } from '../../../../src/this-account.ts';
import { SYSTEMD_UNIT_NAME } from '../../contract/runtime-owner.ts';
import { resolveRuntimeAttribution } from '../target/attribution.ts';
import {
  type RuntimeInstallationCoverage,
  type RuntimeInstallationInventory,
  RuntimeInstallationInventorySchema,
  type RuntimeInstallationResource,
  type RuntimeInventoryPolicy,
} from './installation-contract.ts';

/** A listing grew past the bound this reader inspects; the coverage entry says `truncated`, not `unavailable`. */
class InventoryResourceLimit extends Error {
  constructor() {
    super('inventory-resource-limit');
    this.name = 'InventoryResourceLimit';
  }
}

const TimerSchema = z
  .array(
    z.object({ unit: z.string().regex(new RegExp(`^${SYSTEMD_UNIT_NAME}\\.timer$`)) }),
  )
  .max(512);
/** systemctl short-circuits a same-user machine hop and then needs its explicit local bus directory. */
export function timerManagerEnvironment(
  user: string | undefined,
  account: { username: string; uid: number } = {
    username: thisAccountName(),
    uid: userInfo().uid,
  },
  inherited: NodeJS.ProcessEnv = Bun.env,
): NodeJS.ProcessEnv {
  return user === account.username
    ? { ...inherited, XDG_RUNTIME_DIR: `/run/user/${account.uid}` }
    : inherited;
}
const TIMER_LISTING_TIMEOUT_MS = 5_000;
const TIMER_LISTING_MAX_OUTPUT_BYTES = 262_144;
const defaultTimers = async (user?: string, signal?: AbortSignal) => {
  const result = await runFiniteCommand({
    argv: [
      '/usr/bin/systemctl',
      ...(user ? ['--user', `--machine=${user}@.host`] : []),
      'list-units',
      '--all',
      '--type=timer',
      '--output=json',
      '--no-pager',
    ],
    environment: declaredEnvironment(timerManagerEnvironment(user)),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: TIMER_LISTING_MAX_OUTPUT_BYTES } },
    timeoutMs: TIMER_LISTING_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  });
  if (result.exitCode !== 0)
    throw new Error(
      `systemctl-timer-listing-failed: ${
        result.exitCode === null
          ? `terminated by ${result.signal}`
          : `exit ${result.exitCode}`
      }`,
    );
  return TimerSchema.parse(
    JSON.parse(commandText(result, 'stdout', { trim: false })),
  ).map((row) => row.unit);
};

/** Does not run cron commands, inspect credentials, query databases or write nginx. */
export async function readRuntimeInstallation(input: {
  policy?: RuntimeInventoryPolicy;
  includeRoot: string | null;
  platform?: NodeJS.Platform;
  timers?: (user?: string) => Promise<string[]>;
  signal?: AbortSignal;
}): Promise<RuntimeInstallationInventory> {
  const policy = input.policy ?? {};
  const resources: RuntimeInstallationResource[] = [];
  const coverage: RuntimeInstallationCoverage[] = [];
  const add = (
    resource: Omit<RuntimeInstallationResource, 'attribution' | 'management'>,
  ) => {
    if (resources.length >= 2048) throw new InventoryResourceLimit();
    const claims = (policy.declarations ?? []).filter(
      (entry) =>
        entry.kind === resource.kind &&
        entry.scope === resource.scope &&
        entry.key === resource.key,
    );
    resources.push({
      ...resource,
      management: 'external-managed',
      attribution: resolveRuntimeAttribution(
        claims.map((entry) => ({
          status: 'declared',
          product: entry.product,
          provenance: [
            {
              source: 'installation-declaration',
              identity: `${entry.kind}:${entry.scope}:${entry.key}`,
              revision: null,
            },
          ],
        })),
      ),
    });
  };
  const scan = async (
    kind: RuntimeInstallationCoverage['kind'],
    scope: string,
    action: () => Promise<void>,
  ) => {
    input.signal?.throwIfAborted();
    try {
      await action();
      input.signal?.throwIfAborted();
      coverage.push({ kind, scope, status: 'observed', reason: null });
    } catch (error) {
      input.signal?.throwIfAborted();
      const limited = error instanceof InventoryResourceLimit;
      // Native errors can contain command/config content. Only a bounded error code leaves this reader.
      const code =
        error instanceof Error && 'code' in error && typeof error.code === 'string'
          ? error.code
          : 'read-failed';
      coverage.push({
        kind,
        scope,
        status: limited ? 'truncated' : 'unavailable',
        reason: limited ? 'inventory-resource-limit' : code.slice(0, 256),
      });
    }
  };
  if ((input.platform ?? process.platform) !== 'linux') {
    coverage.push({
      kind: 'timer',
      scope: 'system',
      status: 'unsupported',
      reason: 'systemd inventory requires Linux',
    });
  } else {
    await scan('timer', 'system', async () => {
      const units = await (input.timers ?? defaultTimers)(undefined, input.signal);
      if (units.length > 512) throw new InventoryResourceLimit();
      for (const unit of units)
        add({
          kind: 'timer',
          scope: 'system',
          key: unit,
          controller: 'systemd',
          state: 'present',
        });
    });
  }
  if (!policy.timerUsers?.length)
    coverage.push({
      kind: 'timer',
      scope: 'user',
      status: 'undeclared',
      reason: 'no user-manager enumeration scope',
    });
  const readUserTimers = async (user: string) => {
    const scope = `user:${user}`;
    if ((input.platform ?? process.platform) !== 'linux') {
      coverage.push({
        kind: 'timer',
        scope,
        status: 'unsupported',
        reason: 'systemd inventory requires Linux',
      });
      return;
    }
    await scan('timer', scope, async () => {
      const units = await (input.timers ?? defaultTimers)(user, input.signal);
      if (units.length > 512) throw new InventoryResourceLimit();
      for (const unit of units)
        add({ kind: 'timer', scope, key: unit, controller: 'systemd', state: 'present' });
    });
  };
  // Four local managers at a time, at most sixteen: their five-second deadlines
  // fit inside the owner request instead of multiplying into minutes of work.
  const users = policy.timerUsers ?? [];
  for (let index = 0; index < users.length; index += 4)
    await Promise.all(users.slice(index, index + 4).map(readUserTimers));
  const cronFiles = new Set(policy.cronFiles ?? []);
  for (const directory of policy.cronDirectories ?? []) {
    await scan('cron', directory, async () => {
      const entries = await readdir(directory, { withFileTypes: true });
      if (entries.length > 512) throw new InventoryResourceLimit();
      for (const entry of entries)
        if (entry.isFile()) {
          if (cronFiles.size >= 128) throw new InventoryResourceLimit();
          cronFiles.add(path.join(directory, entry.name));
        }
    });
  }
  if (cronFiles.size === 0 && !policy.cronDirectories?.length)
    coverage.push({
      kind: 'cron',
      scope: 'installation',
      status: 'undeclared',
      reason: 'no cron read scopes declared',
    });
  for (const file of cronFiles) {
    await scan('cron', file, async () => {
      const fileStat = await lstat(file);
      if (!fileStat.isFile() || fileStat.size > 262144)
        throw new Error('cron-file-outside-bound');
      const handle = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      let body: string;
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.size > 262144)
          throw new Error('cron-file-outside-bound');
        const bytes = Buffer.alloc(262145);
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        if (bytesRead > 262144) throw new Error('cron-file-outside-bound');
        body = bytes.subarray(0, bytesRead).toString('utf8');
      } finally {
        await handle.close();
      }
      const occurrences = new Map<string, number>();
      for (const raw of body.split('\n')) {
        const line = raw.trim();
        if (!line || line.startsWith('#') || /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line))
          continue;
        const digest = sha256Hex(line);
        const count = (occurrences.get(digest) ?? 0) + 1;
        occurrences.set(digest, count);
        add({
          kind: 'cron',
          scope: file,
          key: `${digest}:${count}`,
          controller: 'cron',
          state: 'present',
        });
      }
    });
  }
  const roots = [
    ...new Set([
      ...(policy.fragmentDirectories ?? []),
      ...(input.includeRoot ? [input.includeRoot] : []),
    ]),
  ];
  if (roots.length === 0)
    coverage.push({
      kind: 'fragment',
      scope: 'nginx',
      status: 'undeclared',
      reason: 'includeRoot and read-only fragment scopes are not declared',
    });
  for (const root of roots) {
    await scan('fragment', root, async () => {
      const entries = await readdir(root, { withFileTypes: true });
      if (entries.length > 512) throw new InventoryResourceLimit();
      for (const entry of entries)
        if (entry.isFile() || entry.isSymbolicLink())
          add({
            kind: 'fragment',
            scope: root,
            key: entry.name,
            controller: 'nginx',
            state: 'present',
          });
    });
  }
  if (resources.length + (policy.databaseInstances?.length ?? 0) > 2048) {
    coverage.push({
      kind: 'database',
      scope: 'installation',
      status: 'truncated',
      reason: 'inventory-resource-limit',
    });
  } else {
    for (const database of policy.databaseInstances ?? [])
      add({
        kind: 'database',
        scope: database.controller,
        key: database.instance,
        controller: database.controller,
        state: 'unknown',
      });
    coverage.push({
      kind: 'database',
      scope: 'installation',
      status: policy.databaseInstances ? 'declaration-only' : 'undeclared',
      reason: 'database connections and credential inspection are not performed',
    });
  }
  return RuntimeInstallationInventorySchema.parse({
    schema: 'runtime-installation-inventory/v1',
    resources,
    coverage,
  });
}
