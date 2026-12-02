#!/usr/bin/env bun
import { readNodeUpdateStatus } from '../packages/sdk/release/src/node/update/status.ts';
import {
  deliverDevBuildToConsumer,
  restoreConsumerDevBuild,
} from './dev-delivery/consumer.ts';
import {
  deliverDevBuildLocally,
  restoreLocalDevBuild,
} from './dev-delivery/local-node.ts';
import { packWorkingTreeDevBuild } from './dev-delivery/pack.ts';
import {
  deliverDevBuildViaSsh,
  inspectDevStatusViaSsh,
  restoreDevBuildViaSsh,
} from './dev-delivery/ssh-node.ts';

function usage(): string {
  return [
    'Usage:',
    '  bun run dev:deliver [--local] [--ssh <alias>...] [--consumer <dir>] [--target-root <dir>] [--home-directory <dir>] [--no-check] [--allow-production] [--confirm]',
    '  bun run dev:restore [--local] [--ssh <alias>...] [--consumer <dir>] [--target-root <dir>] [--home-directory <dir>] [--confirm]',
    '  bun run dev:status  [--local] [--ssh <alias>...] [--target-root <dir>] [--home-directory <dir>]',
  ].join('\n');
}

type ParsedDevDeliveryArgs =
  | { command: 'help' }
  | {
      command: string | undefined;
      local: boolean;
      confirm: boolean;
      noCheck: boolean;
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
    else if (arg === '--allow-production') allowProduction = true;
    else if (arg === '--ssh' && rest[index + 1]) sshHosts.push(rest[++index] ?? '');
    else if (arg === '--consumer' && rest[index + 1]) consumers.push(rest[++index] ?? '');
    else if (arg === '--target-root' && rest[index + 1]) targetRoot = rest[++index];
    else if (arg === '--home-directory' && rest[index + 1]) homeDirectory = rest[++index];
    else if (arg === '--help' || arg === '-h') return { command: 'help' };
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!local && sshHosts.length === 0 && consumers.length === 0) local = true;
  return {
    command,
    local,
    confirm,
    noCheck,
    allowProduction,
    targetRoot,
    homeDirectory,
    sshHosts,
    consumers,
  };
}

if (import.meta.main) {
  const parsed = parseCliArgs(Bun.argv.slice(2));
  if (parsed.command === 'help' || !parsed.command) {
    console.log(usage());
    process.exit(0);
  }
  if (parsed.command === 'deliver') {
    const build = await packWorkingTreeDevBuild({ runCheck: !parsed.noCheck });
    try {
      const results: Record<string, unknown>[] = [];
      if (parsed.local) {
        results.push(
          await deliverDevBuildLocally({
            build,
            confirm: parsed.confirm,
            allowProduction: parsed.allowProduction,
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
            ...(parsed.targetRoot ? { targetRoot: parsed.targetRoot } : {}),
            ...(parsed.homeDirectory ? { homeDirectory: parsed.homeDirectory } : {}),
          }),
        );
      }
      for (const consumerRoot of parsed.consumers) {
        results.push(
          await deliverDevBuildToConsumer({
            consumerRoot,
            build,
            confirm: parsed.confirm,
          }),
        );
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
    for (const consumerRoot of parsed.consumers) {
      results.push(
        await restoreConsumerDevBuild({ consumerRoot, confirm: parsed.confirm }),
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
