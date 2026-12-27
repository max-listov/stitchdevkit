import type { Actor } from '../../../src/actor.ts';
import type { AppsControlAction, AppsControlSurface } from '../apps-control/contract.ts';
import { auditedAppsControl } from '../apps-control/journal.ts';
import { releaseDeploymentReservations } from '../deployment/reservation-release.ts';
import { DevStandError } from '../node/dev-stands/errors.ts';
import { thawParkedStand } from '../node/dev-stands/thaw.ts';
import { parseDevkitDevArgs, renderDevkitDevHelpText } from './bin-args.ts';
import {
  formatApplyText,
  formatDownText,
  formatExplainText,
  formatGraphText,
  formatPortsText,
  formatReadyText,
  formatRemoveText,
  formatRestartText,
  formatStatusText,
  formatUpText,
} from './bin-format.ts';
import { loadDevStandDeclaration } from './discover.ts';
import {
  assertRootForSystemUnitDir,
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
} from './host-driver.ts';
import { restartDevStand, upDevStand } from './lifecycle.ts';
import { downDevStand } from './lifecycle-down.ts';
import { logsDevStand, statusDevStand } from './observe.ts';
import { openDevStandPage } from './open-page.ts';
import { graphDevStand, portsDevStand, readyDevStand } from './overview.ts';
import { applyDevStand, explainDevStand } from './reconcile.ts';
import { removeDevStand } from './remove.ts';

export async function runDevkitDev(input: {
  cwd: string;
  args: readonly string[];
  driver?: DevStandHostDriver;
  write?: (line: string) => void;
  skipDevkitCheck?: boolean;
  hostSurface?: boolean;
  /** The surface the control journal names; `devkit dev` when a person types it. */
  surface?: AppsControlSurface;
  /** Who asks, when the caller knows it; resolved from the process otherwise. */
  actor?: Actor;
  /** The StitchWire service that made a typed call, as the node verified it. */
  caller?: string;
  env?: Readonly<Record<string, string | undefined>>;
}): Promise<number> {
  const write = input.write ?? ((line: string) => console.log(line));
  const parsed = parseDevkitDevArgs(input.args);
  if (parsed.help || parsed.command === null) {
    write(renderDevkitDevHelpText());
    return 0;
  }

  const persistReservations =
    parsed.command === 'apply' || parsed.command === 'up' || parsed.command === 'restart';
  /* Asked before the ports are reserved and the request is recorded: both write where only root may. */
  if (persistReservations || parsed.command === 'down' || parsed.command === 'remove')
    assertRootForSystemUnitDir(
      input.driver ?? createDefaultDevStandHostDriver(),
      parsed.command,
    );
  if (parsed.command === 'up' || parsed.command === 'restart') {
    const host = input.driver ?? createDefaultDevStandHostDriver();
    let thawed: Awaited<ReturnType<typeof thawParkedStand>> = null;
    try {
      thawed = await thawParkedStand({
        cwd: input.cwd,
        platform: host.platform,
        policyDir: host.policyDir,
        systemdUnitDir: host.systemdUnitDir,
      });
    } catch (error) {
      /* A thaw that ran and failed is the answer; a node that cannot say whether the stand is
         parked (a neighbour's broken unit, an unreadable record) does not hold this stand's `up`. */
      if (
        error instanceof DevStandError &&
        (error.code === 'wake-command-failed' || error.code === 'lockfile-missing')
      )
        throw error;
      if (!parsed.json)
        write(
          `parked-stand check skipped: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
    if (thawed !== null && !parsed.json)
      write(`thawed parked stand ${thawed.standId}: ${thawed.commands.join(', then ')}`);
  }
  const loaded = await loadDevStandDeclaration({
    cwd: input.cwd,
    ...(parsed.configPath !== undefined ? { configPath: parsed.configPath } : {}),
    ...(parsed.bunPath !== undefined ? { bunPath: parsed.bunPath } : {}),
    ...(input.driver?.policyDir !== undefined
      ? { policyDir: input.driver.policyDir }
      : {}),
    ...(input.driver?.stateRoot !== undefined
      ? { stateRoot: input.driver.stateRoot }
      : {}),
    ...(input.driver?.platform !== undefined ? { platform: input.driver.platform } : {}),
    persistReservations,
    ...(input.skipDevkitCheck !== undefined
      ? { skipDevkitCheck: input.skipDevkitCheck }
      : {}),
    ...(input.hostSurface !== undefined ? { hostSurface: input.hostSurface } : {}),
  });

  /* `up`, `down`, `restart` and `remove` are written to the node's application control journal. */
  const audited = <Result>(
    action: AppsControlAction,
    run: () => Promise<Result>,
  ): Promise<Result> =>
    auditedAppsControl(
      {
        stateRoot: input.driver?.stateRoot ?? createDefaultDevStandHostDriver().stateRoot,
        action,
        surface: input.surface ?? 'devkit-dev',
        ...(input.actor ? { actor: input.actor } : {}),
        ...(input.caller ? { caller: input.caller } : {}),
        ...(input.env ? { env: input.env } : {}),
        target: {
          kind: 'dev-stand',
          id: loaded.declaration.id,
          roles:
            parsed.roles.length > 0
              ? [...parsed.roles]
              : loaded.declaration.roles.map((role) => role.id),
          units: [],
        },
      },
      run,
      () => ({ outcome: 'ok' }),
    );

  const commonIdentity = {
    ...(parsed.profile !== undefined ? { profile: parsed.profile } : {}),
    ...(parsed.user !== undefined ? { user: parsed.user } : {}),
    ...(parsed.group !== undefined ? { group: parsed.group } : {}),
    ...(parsed.allowRoot ? { allowRoot: true } : {}),
    ...(parsed.bunPath !== undefined ? { bunPath: parsed.bunPath } : {}),
    ...(input.driver !== undefined ? { driver: input.driver } : {}),
  };

  const openPage = () =>
    openDevStandPage({
      declaration: loaded.declaration,
      driver: input.driver,
      page: loaded.page,
      roles: parsed.roles,
    });

  if (parsed.command === 'explain') {
    const result = await explainDevStand({
      declaration: loaded.declaration,
      repoRoot: loaded.projectRoot,
      ...commonIdentity,
    });
    if (parsed.json) write(JSON.stringify(result, null, 2));
    else for (const line of formatExplainText(result)) write(line);
    return 0;
  }

  if (parsed.command === 'apply') {
    const result = await applyDevStand({
      declaration: loaded.declaration,
      repoRoot: loaded.projectRoot,
      ...commonIdentity,
      syncMemoryPolicy: parsed.syncMemoryPolicy,
    });
    if (parsed.json) write(JSON.stringify(result, null, 2));
    else for (const line of formatApplyText(result)) write(line);
    return 0;
  }

  if (parsed.command === 'up') {
    const result = await audited('start', () =>
      upDevStand({
        declaration: loaded.declaration,
        repoRoot: loaded.projectRoot,
        ...(parsed.roles.length > 0 ? { roles: parsed.roles } : {}),
        ...commonIdentity,
        apply: parsed.apply,
        noApply: parsed.noApply,
        force: parsed.force,
        syncMemoryPolicy: parsed.syncMemoryPolicy,
      }),
    );
    const address = await openPage();
    if (parsed.json) write(JSON.stringify({ ...result, address }, null, 2));
    else for (const line of formatUpText(result, address)) write(line);
    return 0;
  }

  if (parsed.command === 'down') {
    const result = await audited('stop', () =>
      downDevStand({
        declaration: loaded.declaration,
        repoRoot: loaded.projectRoot,
        ...(parsed.profile !== undefined ? { profile: parsed.profile } : {}),
        ...(parsed.roles.length > 0 ? { roles: parsed.roles } : {}),
        ...(input.driver !== undefined ? { driver: input.driver } : {}),
        persist: parsed.persist,
      }),
    );
    if (parsed.json) write(JSON.stringify(result, null, 2));
    else for (const line of formatDownText(result)) write(line);
    return 0;
  }

  if (parsed.command === 'restart') {
    const result = await audited('restart', () =>
      restartDevStand({
        declaration: loaded.declaration,
        repoRoot: loaded.projectRoot,
        ...(parsed.roles.length > 0 ? { roles: parsed.roles } : {}),
        ...commonIdentity,
        apply: parsed.apply,
        noApply: parsed.noApply,
        force: parsed.force,
        syncMemoryPolicy: parsed.syncMemoryPolicy,
      }),
    );
    const address = await openPage();
    if (parsed.json) write(JSON.stringify({ ...result, address }, null, 2));
    else for (const line of formatRestartText(result, address)) write(line);
    return 0;
  }

  if (parsed.command === 'status') {
    const result = await statusDevStand({
      declaration: loaded.declaration,
      repoRoot: loaded.projectRoot,
      ...(parsed.roles.length > 0 ? { roles: parsed.roles } : {}),
      ...commonIdentity,
    });
    if (parsed.json) write(JSON.stringify(result, null, 2));
    else for (const line of formatStatusText(result)) write(line);
    return 0;
  }

  if (
    parsed.command === 'ready' ||
    parsed.command === 'ports' ||
    parsed.command === 'graph'
  ) {
    const driver = input.driver ?? createDefaultDevStandHostDriver();
    const roles = parsed.roles.length > 0 ? { roles: parsed.roles } : {};
    const profileOpt = parsed.profile !== undefined ? { profile: parsed.profile } : {};
    const declaration = loaded.declaration;
    if (parsed.command === 'ready') {
      const result = await readyDevStand({
        declaration,
        driver,
        ...profileOpt,
        ...roles,
        ...(parsed.waitSeconds !== undefined
          ? { waitMs: parsed.waitSeconds * 1_000 }
          : {}),
      });
      if (parsed.json) write(JSON.stringify(result, null, 2));
      else for (const line of formatReadyText(result)) write(line);
      return result.ready ? 0 : 1;
    }
    const result =
      parsed.command === 'ports'
        ? await portsDevStand({ declaration, driver, ...profileOpt, ...roles })
        : await graphDevStand({ declaration, driver, ...profileOpt });
    if (parsed.json) write(JSON.stringify(result, null, 2));
    else
      for (const line of 'criticalChain' in result
        ? formatGraphText(result)
        : formatPortsText(result))
        write(line);
    return 0;
  }

  if (parsed.command === 'logs') {
    const result = await logsDevStand({
      declaration: loaded.declaration,
      ...(parsed.profile !== undefined ? { profile: parsed.profile } : {}),
      ...(parsed.roles.length > 0 ? { roles: parsed.roles } : {}),
      ...(input.driver !== undefined ? { driver: input.driver } : {}),
      ...(parsed.lines !== undefined ? { lines: parsed.lines } : {}),
      ...(parsed.since !== undefined ? { since: parsed.since } : {}),
      ...(parsed.match !== undefined ? { match: parsed.match } : {}),
      json: parsed.json,
      follow: parsed.follow,
    });
    if (parsed.json) {
      write(
        JSON.stringify(
          {
            id: loaded.declaration.id,
            units: result.units,
            lines: result.lines ?? [],
            entries: result.entries ?? [],
          },
          null,
          2,
        ),
      );
    } else if (!result.followed && result.output.length > 0) {
      write(result.output.trimEnd());
    }
    return result.exitCode;
  }

  const result = await audited('remove', () =>
    removeDevStand({
      declaration: loaded.declaration,
      repoRoot: loaded.projectRoot,
      ...(parsed.profile !== undefined ? { profile: parsed.profile } : {}),
      ...(parsed.roles.length > 0 ? { roles: parsed.roles } : {}),
      ...(input.driver !== undefined ? { driver: input.driver } : {}),
      syncMemoryPolicy: parsed.syncMemoryPolicy,
    }),
  );
  /* The ports are the stand's as long as a role of it stays. */
  const wholeStand = parsed.roles.length === 0 && parsed.profile === undefined;
  if (wholeStand && loaded.fromApp && loaded.developmentIdentity !== undefined) {
    const stateRoot =
      input.driver?.stateRoot ?? createDefaultDevStandHostDriver().stateRoot;
    await releaseDeploymentReservations({
      stateRoot,
      identity: loaded.developmentIdentity,
    });
  }
  if (parsed.json) write(JSON.stringify(result, null, 2));
  else for (const line of formatRemoveText(result)) write(line);
  return 0;
}
