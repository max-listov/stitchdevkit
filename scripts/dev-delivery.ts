#!/usr/bin/env bun
import path from 'node:path';
import { readNodeUpdateStatus } from '../packages/sdk/release/src/node/update/status.ts';
import { describeFailure } from '../packages/sdk/release/src/terminal/failure-text.ts';
import {
  inspectPackagePreviews,
  packageTreeSource,
} from '../packages/sdk/src/package-preview.ts';
import { previewPackage } from '../packages/sdk/src/package-preview-add.ts';
import type { PackagePreviewReceipt } from '../packages/sdk/src/package-preview-contract.ts';
import type { PreviewedRules } from '../packages/sdk/src/package-preview-rules.ts';
import {
  type ActiveVerifyGuardOptions,
  assertNoActiveVerifyForConsumer,
} from './dev-delivery/active-run-guard.ts';
import {
  deliverDevBuildLocally,
  restoreLocalDevBuild,
} from './dev-delivery/local-node.ts';
import {
  type PackedDevBuild,
  packWorkingTreeDevBuild,
  REPOSITORY_ROOT,
} from './dev-delivery/pack.ts';
import {
  deliverDevBuildViaSsh,
  inspectDevStatusViaSsh,
  restoreDevBuildViaSsh,
} from './dev-delivery/ssh-node.ts';
import { createWorkingTreeTrafficSwitchResolver } from './dev-delivery/traffic-switch.ts';

function usage(): string {
  return [
    'Usage:',
    '  bun run dev:deliver [--local] [--ssh <alias>...] [--target-root <dir>] [--home-directory <dir>] [--no-check] [--allow-production] [--confirm]',
    '  bun run dev:deliver --consumer <dir>... --preview [--no-check] [--confirm]   batch helper: packs once and runs devkit preview add on each consumer',
    '  bun run dev:restore [--local] [--ssh <alias>...] [--target-root <dir>] [--home-directory <dir>] [--confirm]',
    '  bun run dev:status  [--local] [--ssh <alias>...] [--consumer <dir>...] [--target-root <dir>] [--home-directory <dir>]',
  ].join('\n');
}

type ParsedDevDeliveryArgs =
  | { command: 'help' }
  | {
      command: string | undefined;
      local: boolean;
      confirm: boolean;
      noCheck: boolean;
      preview: boolean;
      allowProduction: boolean;
      targetRoot: string | undefined;
      homeDirectory: string | undefined;
      sshHosts: string[];
      consumers: string[];
    };

/** Read the `dev:deliver` / `dev:restore` / `dev:status` arguments; an unknown option is refused. */
export function parseCliArgs(args: readonly string[]): ParsedDevDeliveryArgs {
  const [command, ...rest] = args;
  let local = false;
  let confirm = false;
  let noCheck = false;
  let preview = false;
  let allowProduction = false;
  let targetRoot: string | undefined;
  let homeDirectory: string | undefined;
  const sshHosts: string[] = [];
  const consumers: string[] = [];
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (arg === '--local') local = true;
    else if (arg === '--confirm') confirm = true;
    else if (arg === '--no-check') noCheck = true;
    else if (arg === '--preview') preview = true;
    else if (arg === '--allow-production') allowProduction = true;
    else if (arg === '--ssh' && rest[index + 1]) sshHosts.push(rest[++index] ?? '');
    else if (arg === '--consumer' && rest[index + 1]) consumers.push(rest[++index] ?? '');
    else if (arg === '--target-root' && rest[index + 1]) targetRoot = rest[++index];
    else if (arg === '--home-directory' && rest[index + 1]) homeDirectory = rest[++index];
    else if (arg === '--help' || arg === '-h') return { command: 'help' };
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (command === 'restore' && consumers.length > 0) {
    throw new Error(
      'dev-delivery-restore-consumer-removed: dev:restore --consumer was removed; run devkit preview retire stitchdevkit [project-root] --confirm or devkit consumer-update [project-root]',
    );
  }
  if (command === 'deliver' && consumers.length > 0 && !preview) {
    throw new Error(
      'dev-delivery-consumer-preview-required: dev:deliver --consumer without --preview was removed; run devkit preview add <stitchdevkit>/packages/sdk <dir> --confirm (or dev:deliver --consumer <dir>... --preview --confirm)',
    );
  }
  if (
    preview &&
    (command !== 'deliver' || local || sshHosts.length > 0 || consumers.length === 0)
  ) {
    throw new Error(
      'dev-delivery-preview-consumers-only: --preview delivers to consumer checkouts (dev:deliver --consumer <dir> --preview); a node takes a working-tree DevKit with --local or --ssh',
    );
  }
  if (!local && sshHosts.length === 0 && consumers.length === 0) local = true;
  return {
    command,
    local,
    confirm,
    noCheck,
    preview,
    allowProduction,
    targetRoot,
    homeDirectory,
    sshHosts,
    consumers,
  };
}

/**
 * What the command prints when it stops. A refusal is an `Error` DevKit throws on purpose;
 * a defect is one of JavaScript's own error types and keeps its stack.
 */
export function refusalText(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  if (
    error instanceof TypeError ||
    error instanceof RangeError ||
    error instanceof ReferenceError ||
    error instanceof SyntaxError
  )
    return null;
  return describeFailure(error);
}

/**
 * Thin maintainer batch wrapper over `previewPackage`: verifies no active `verify`/`gate` run
 * holds any checkout, preflights all consumers before mutating the first, then installs the single
 * packed DevKit tarball into each via `vendor/stitchdevkit/` and `.devkit/previews/stitchdevkit.json`.
 */
export async function deliverDevkitPreviewToConsumers(input: {
  consumerRoots: readonly string[];
  build: Pick<PackedDevBuild, 'buildHash' | 'tarballPath'>;
  source: PackagePreviewReceipt['source'];
  confirm: boolean;
  activeVerifyGuard?: ActiveVerifyGuardOptions;
}): Promise<
  Array<{
    target: 'consumer';
    consumerRoot: string;
    status: 'dry-run' | 'previewed';
    receipt: PackagePreviewReceipt;
    warnings: string[];
    rules: PreviewedRules | null;
  }>
> {
  const roots = input.consumerRoots.map((dir) => path.resolve(dir));
  for (const consumerRoot of roots) {
    await assertNoActiveVerifyForConsumer(consumerRoot, input.activeVerifyGuard);
  }
  if (input.confirm) {
    for (const consumerRoot of roots) {
      await previewPackage({
        consumerRoot,
        source: input.build.tarballPath,
        sha256: input.build.buildHash,
        treeSource: input.source,
        confirm: false,
      });
    }
  }
  const results: Array<{
    target: 'consumer';
    consumerRoot: string;
    status: 'dry-run' | 'previewed';
    receipt: PackagePreviewReceipt;
    warnings: string[];
    rules: PreviewedRules | null;
  }> = [];
  for (const consumerRoot of roots) {
    const applied = await previewPackage({
      consumerRoot,
      source: input.build.tarballPath,
      sha256: input.build.buildHash,
      treeSource: input.source,
      confirm: input.confirm,
    });
    results.push({ target: 'consumer', consumerRoot, ...applied });
  }
  return results;
}

async function main(argv: readonly string[]): Promise<void> {
  const parsed = parseCliArgs(argv);
  if (parsed.command === 'help' || !parsed.command) {
    console.log(usage());
    process.exit(0);
  }
  if (parsed.command === 'deliver') {
    const activeVerifyGuard =
      parsed.targetRoot || parsed.homeDirectory
        ? {
            ...(parsed.targetRoot ? { targetRoot: parsed.targetRoot } : {}),
            ...(parsed.homeDirectory ? { homeDirectory: parsed.homeDirectory } : {}),
          }
        : undefined;
    const build = await packWorkingTreeDevBuild({ runCheck: !parsed.noCheck });
    try {
      const resolveTrafficSwitch =
        parsed.confirm && (parsed.local || parsed.sshHosts.length > 0)
          ? createWorkingTreeTrafficSwitchResolver(build)
          : undefined;
      const results: Record<string, unknown>[] = [];
      if (parsed.local) {
        results.push(
          await deliverDevBuildLocally({
            build,
            confirm: parsed.confirm,
            allowProduction: parsed.allowProduction,
            ...(resolveTrafficSwitch ? { resolveTrafficSwitch } : {}),
            ...(parsed.targetRoot ? { targetRoot: parsed.targetRoot } : {}),
            ...(parsed.homeDirectory ? { homeDirectory: parsed.homeDirectory } : {}),
          }),
        );
      }
      for (const host of parsed.sshHosts) {
        results.push(
          await deliverDevBuildViaSsh({
            host,
            build,
            confirm: parsed.confirm,
            allowProduction: parsed.allowProduction,
            ...(resolveTrafficSwitch ? { resolveTrafficSwitch } : {}),
            ...(parsed.targetRoot ? { targetRoot: parsed.targetRoot } : {}),
            ...(parsed.homeDirectory ? { homeDirectory: parsed.homeDirectory } : {}),
          }),
        );
      }
      if (parsed.preview) {
        const previewed = await deliverDevkitPreviewToConsumers({
          consumerRoots: parsed.consumers,
          build,
          source: await packageTreeSource(REPOSITORY_ROOT),
          confirm: parsed.confirm,
          ...(activeVerifyGuard ? { activeVerifyGuard } : {}),
        });
        results.push(...previewed);
        if (previewed.some((one) => one.rules?.status === 'failed')) process.exitCode = 1;
      }
      console.log(
        JSON.stringify(
          {
            command: 'deliver',
            confirm: parsed.confirm,
            buildHash: build.buildHash,
            version: build.version,
            results,
          },
          null,
          2,
        ),
      );
    } finally {
      await build.release();
    }
  } else if (parsed.command === 'restore') {
    const results: Record<string, unknown>[] = [];
    if (parsed.local) {
      results.push(
        await restoreLocalDevBuild({
          confirm: parsed.confirm,
          ...(parsed.targetRoot ? { targetRoot: parsed.targetRoot } : {}),
          ...(parsed.homeDirectory ? { homeDirectory: parsed.homeDirectory } : {}),
        }),
      );
    }
    for (const host of parsed.sshHosts) {
      results.push(
        await restoreDevBuildViaSsh({
          host,
          confirm: parsed.confirm,
          ...(parsed.targetRoot ? { targetRoot: parsed.targetRoot } : {}),
          ...(parsed.homeDirectory ? { homeDirectory: parsed.homeDirectory } : {}),
        }),
      );
    }
    console.log(
      JSON.stringify({ command: 'restore', confirm: parsed.confirm, results }, null, 2),
    );
  } else if (parsed.command === 'status') {
    const results: Record<string, unknown>[] = [];
    if (parsed.local) {
      const status = await readNodeUpdateStatus({
        ...(parsed.targetRoot ? { targetRoot: parsed.targetRoot } : {}),
        ...(parsed.homeDirectory ? { homeDirectory: parsed.homeDirectory } : {}),
      });
      results.push({
        target: 'local',
        installedVersion: status.installedVersion,
        selfVerification: status.selfVerification,
        hold: status.hold,
        devBuild: status.devBuild ?? null,
        keyRing: status.keyRing ?? null,
      });
    }
    for (const host of parsed.sshHosts) {
      results.push(await inspectDevStatusViaSsh(host));
    }
    for (const consumer of parsed.consumers)
      results.push({
        target: 'consumer',
        consumerRoot: path.resolve(consumer),
        previews: await inspectPackagePreviews(consumer),
      });
    console.log(
      JSON.stringify(
        results.length === 1 && parsed.local && parsed.sshHosts.length === 0
          ? results[0]
          : { command: 'status', results },
        null,
        2,
      ),
    );
  } else {
    console.error(usage());
    process.exit(2);
  }
}

if (import.meta.main) {
  try {
    await main(Bun.argv.slice(2));
  } catch (error) {
    const refusal = refusalText(error);
    if (refusal === null) throw error;
    console.error(refusal);
    process.exit(1);
  }
}
