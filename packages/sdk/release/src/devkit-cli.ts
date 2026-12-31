#!/usr/bin/env -S bun --no-env-file
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { dispatchDelegatedDevkitSubcommand } from './cli/dispatch.ts';
import type { configureConsumerUpdateIssuer } from './consumer-update/authority-configure.ts';
import type { runConsumerUpdate } from './consumer-update/run.ts';
import { flushNodeProcessStreams } from './node/commands/flush-streams.ts';
import type { runNodePlaceCli } from './node/run-place-cli.ts';
import type { runNodeUpdate } from './node/update/update.ts';
import type { NodeUpdateInput } from './node/update/update-lifecycle.ts';

export async function runDevkitCli(input: {
  args: string[];
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  allowMachineDelegation?: boolean;
  /** This process was started for the command and for nothing else (`command-rest.ts`). */
  ownsProcess?: boolean;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  signal?: AbortSignal;
  update?: typeof runNodeUpdate;
  consumerUpdate?: typeof runConsumerUpdate;
  consumerIssuerConfigure?: typeof configureConsumerUpdateIssuer;
  runPlace?: typeof runNodePlaceCli;
  location?: Pick<NodeUpdateInput, 'platform' | 'targetRoot' | 'homeDirectory'>;
}): Promise<number> {
  const stdout =
    input.stdout ??
    ((text: string) => {
      process.stdout.write(text);
    });
  const stderr =
    input.stderr ??
    ((text: string) => {
      process.stderr.write(text);
    });
  const delegatedCode = await dispatchDelegatedDevkitSubcommand({
    args: input.args,
    signal: input.signal,
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    ...(input.env !== undefined ? { env: input.env } : {}),
    ...(input.allowMachineDelegation ? { allowMachineDelegation: true } : {}),
    stdout,
    stderr,
    ...(input.runPlace ? { runPlace: input.runPlace } : {}),
    ...(input.ownsProcess ? { ownsProcess: true } : {}),
    ...(input.location ? { location: input.location } : {}),
  });
  if (delegatedCode !== null) return delegatedCode;
  // load-on-demand: a command delegated to the project never loads the terminal of the node.
  const { runDevkitNodeTerminalCli } = await loadOnDemand(
    () => import('./cli/node-terminal-cli.ts'),
  );
  return await runDevkitNodeTerminalCli({
    args: input.args,
    ...(input.env !== undefined ? { env: input.env } : {}),
    stdout,
    stderr,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.update ? { update: input.update } : {}),
    ...(input.consumerUpdate ? { consumerUpdate: input.consumerUpdate } : {}),
    ...(input.consumerIssuerConfigure
      ? { consumerIssuerConfigure: input.consumerIssuerConfigure }
      : {}),
    ...(input.location ? { location: input.location } : {}),
  });
}

if (import.meta.main) {
  const code = await runDevkitCli({
    args: Bun.argv.slice(2),
    allowMachineDelegation: true,
    ownsProcess: true,
  });
  process.exitCode = code;
  await flushNodeProcessStreams();
  process.exit(code);
}
