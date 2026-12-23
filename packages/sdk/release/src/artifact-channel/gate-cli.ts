#!/usr/bin/env -S bun --no-env-file

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
import { parseReleaseArtifactChannel, type ReleaseArtifactChannel } from './contract.ts';
import { runArtifactPublicationGate } from './gate.ts';

const USAGE =
  'Usage: devkit artifact-gate <module> [--channel <id>] [--cwd <dir>] [--json]';

export const DevkitArtifactGateOutputSchema = z.strictObject({
  schema: z.literal('devkit-artifact-gate/v1'),
  ok: z.boolean(),
  channels: z.array(
    z.strictObject({
      channel: z.string().min(1),
      ok: z.boolean(),
      reason: z.string().min(1).optional(),
    }),
  ),
});
export type DevkitArtifactGateOutput = z.infer<typeof DevkitArtifactGateOutputSchema>;

interface ParsedCliArguments {
  readonly help: boolean;
  readonly modulePath: string;
  readonly channelIds: readonly string[];
  readonly cwd: string;
  readonly json: boolean;
}

function parseArguments(args: readonly string[]): ParsedCliArguments {
  let modulePath: string | undefined;
  const channelIds: string[] = [];
  let cwd = process.cwd();
  let json = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === '--help' || arg === '-h') {
      return { help: true, modulePath: '', channelIds: [], cwd, json: false };
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--channel') {
      const value = args[index + 1];
      if (!value || value.startsWith('-')) {
        throw new Error(`Missing value for --channel\n${USAGE}`);
      }
      channelIds.push(value);
      index += 1;
      continue;
    }
    if (arg === '--cwd') {
      const value = args[index + 1];
      if (!value || value.startsWith('-')) {
        throw new Error(`Missing value for --cwd\n${USAGE}`);
      }
      cwd = path.resolve(value);
      index += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}\n${USAGE}`);
    }
    if (modulePath !== undefined) {
      throw new Error(`Unexpected argument: ${arg}\n${USAGE}`);
    }
    modulePath = arg;
  }

  if (modulePath === undefined) {
    throw new Error(`Missing channel module path\n${USAGE}`);
  }

  return { help: false, modulePath, channelIds, cwd, json };
}

function normalizeExportedChannels(
  exported: unknown,
  modulePath: string,
): ReleaseArtifactChannel[] {
  if (exported === undefined || exported === null) {
    throw new Error(
      `Module ${modulePath} must export releaseArtifactChannels, releaseArtifactChannel, or default`,
    );
  }
  const items: unknown[] = Array.isArray(exported) ? exported : [exported];
  if (items.length === 0) {
    throw new Error(`Module ${modulePath} exported an empty channel list`);
  }
  const channels = items.map((item) => parseReleaseArtifactChannel(item));
  const seenIds = new Set<string>();
  for (const channel of channels) {
    if (seenIds.has(channel.id)) {
      throw new Error(
        `Duplicate release artifact channel id in ${modulePath}: ${channel.id}`,
      );
    }
    seenIds.add(channel.id);
  }
  return channels;
}

function readExportedChannels(loaded: unknown): unknown {
  if (typeof loaded !== 'object' || loaded === null) return undefined;
  return (
    Reflect.get(loaded, 'releaseArtifactChannels') ??
    Reflect.get(loaded, 'releaseArtifactChannel') ??
    Reflect.get(loaded, 'default')
  );
}

/** Where the gate writes its lines: the console for the bin, a capture for a test. */
type GateLines = { stdout: (line: string) => void; stderr: (line: string) => void };

const CONSOLE_OUTPUT: GateLines = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

/**
 * `devkit-artifact-gate <module> [--channel <id>] [--cwd <dir>]`: loads the channels the module
 * exports and runs the publication lag gate over the selected ones. Returns the exit code: 0 when
 * every selected channel passes, 1 on a refusal or on any error, which is printed, never thrown.
 */
export async function runArtifactGateCli(
  args: readonly string[],
  output: GateLines = CONSOLE_OUTPUT,
): Promise<number> {
  try {
    const parsed = parseArguments(args);
    if (parsed.help) {
      output.stdout(USAGE);
      return 0;
    }

    const resolvedModule = path.resolve(parsed.cwd, parsed.modulePath);
    // load-on-demand: the module is named on the command line.
    const loaded: unknown = await loadOnDemand(
      () => import(pathToFileURL(resolvedModule).href),
    );

    const rawChannels = readExportedChannels(loaded);
    const allChannels = normalizeExportedChannels(rawChannels, resolvedModule);

    let selected = allChannels;
    if (parsed.channelIds.length > 0) {
      const byId = new Map(allChannels.map((channel) => [channel.id, channel]));
      const unknown = parsed.channelIds.filter((id) => !byId.has(id));
      if (unknown.length > 0) {
        const available = allChannels.map((channel) => channel.id).join(', ');
        throw new Error(
          `Unknown artifact channel(s): ${unknown.join(', ')} (available: ${available})`,
        );
      }
      const requested = new Set(parsed.channelIds);
      selected = allChannels.filter((channel) => requested.has(channel.id));
    }

    const result = await runArtifactPublicationGate(selected, {
      repositoryRoot: parsed.cwd,
      stdout: parsed.json ? output.stderr : output.stdout,
      stderr: output.stderr,
    });
    if (parsed.json) {
      output.stdout(
        JSON.stringify(
          DevkitArtifactGateOutputSchema.parse({
            schema: 'devkit-artifact-gate/v1',
            ok: result.ok,
            channels: result.channels.map((entry) => ({
              channel: entry.id,
              ok: entry.ok,
              ...(entry.message ? { reason: entry.message } : {}),
            })),
          }),
          null,
          2,
        ),
      );
    }
    return result.ok ? 0 : 1;
  } catch (error) {
    output.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (import.meta.main) process.exitCode = await runArtifactGateCli(Bun.argv.slice(2));
