#!/usr/bin/env bun
import path from 'node:path';
import { readNodeUpdateStatus } from '../packages/sdk/release/src/node/update/status.ts';
import { inspectPackagePreviews } from '../packages/sdk/src/package-preview.ts';
import { inspectPackageTrials } from '../packages/sdk/src/package-trial.ts';
import {
  deliverDevBuildToConsumer,
  restoreConsumerDevBuild,
} from './dev-delivery/consumer.ts';
import {
  deliverDevkitPreviewToConsumers,
  readPreviewSource,
} from './dev-delivery/consumer-preview.ts';
import {
  deliverDevBuildLocally,
  restoreLocalDevBuild,
} from './dev-delivery/local-node.ts';
import { packWorkingTreeDevBuild, REPOSITORY_ROOT } from './dev-delivery/pack.ts';
import {
  deliverDevBuildViaSsh,
  inspectDevStatusViaSsh,
  restoreDevBuildViaSsh,
} from './dev-delivery/ssh-node.ts';
import { createWorkingTreeTrafficSwitchResolver } from './dev-delivery/traffic-switch.ts';

function usage(): string {
  return [
    'Usage:',
    '  bun run dev:deliver [--local] [--ssh <alias>...] [--consumer <dir>] [--target-root <dir>] [--home-directory <dir>] [--no-check] [--allow-production] [--confirm]',
    '  bun run dev:deliver --consumer <dir>... --preview [--no-check] [--confirm]   commit-ready DevKit preview a consumer releases with until devkit consumer-update returns it to npm',
    '  bun run dev:restore [--local] [--ssh <alias>...] [--consumer <dir>] [--target-root <dir>] [--home-directory <dir>] [--confirm]',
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
  if (
    preview &&
    (command !== 'deliver' || local || sshHosts.length > 0 || consumers.length === 0)
  )
    throw new Error(
      'dev-delivery-preview-consumers-only: --preview delivers to consumer checkouts (dev:deliver --consumer <dir> --preview); a node takes a working-tree DevKit with --local or --ssh',
    );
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
 * What the command prints when it stops. A refusal is an `Error` DevKit throws on purpose, its
 * message naming its code (`dev-delivery-production-refused: …`, `Unknown option: …`); printed as
 * an uncaught error it came under a source frame and a stack, and the code had to be found in the
 * middle. A defect is one of JavaScript's own error types (a `TypeError` from an undefined value,
 * a `RangeError`, …) and keeps its stack, because the line it came from is the whole diagnosis.
 * The kind is read from the type, never from the text.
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
  return error.message;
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
      /* Preflight every consumer before mutating the host or the first consumer checkout. */
      if (parsed.confirm && !parsed.preview) {
        for (const consumerRoot of parsed.consumers) {
          await deliverDevBuildToConsumer({
            consumerRoot,
            build,
            confirm: false,
            ...(activeVerifyGuard ? { activeVerifyGuard } : {}),
          });
        }
      }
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
      if (parsed.preview)
        results.push(
          ...(await deliverDevkitPreviewToConsumers({
            consumerRoots: parsed.consumers,
            build,
            source: await readPreviewSource(REPOSITORY_ROOT),
            confirm: parsed.confirm,
            ...(activeVerifyGuard ? { activeVerifyGuard } : {}),
          })),
        );
      else
        for (const consumerRoot of parsed.consumers)
          results.push(
            await deliverDevBuildToConsumer({
              consumerRoot,
              build,
              confirm: parsed.confirm,
              ...(activeVerifyGuard ? { activeVerifyGuard } : {}),
            }),
          );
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
    const activeVerifyGuard =
      parsed.targetRoot || parsed.homeDirectory
        ? {
            ...(parsed.targetRoot ? { targetRoot: parsed.targetRoot } : {}),
            ...(parsed.homeDirectory ? { homeDirectory: parsed.homeDirectory } : {}),
          }
        : undefined;
    if (parsed.confirm) {
      for (const consumerRoot of parsed.consumers) {
        await restoreConsumerDevBuild({
          consumerRoot,
          confirm: false,
          ...(activeVerifyGuard ? { activeVerifyGuard } : {}),
        });
      }
    }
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
    for (const consumerRoot of parsed.consumers) {
      results.push(
        await restoreConsumerDevBuild({
          consumerRoot,
          confirm: parsed.confirm,
          ...(activeVerifyGuard ? { activeVerifyGuard } : {}),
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
        trials: await inspectPackageTrials(consumer),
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
