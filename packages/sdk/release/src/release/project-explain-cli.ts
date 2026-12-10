import path from 'node:path';
import { readBoundedRegularFile } from '../../../src/bounded-file.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import { ReleaseRefusal } from '../contract/release-refusal.ts';
import type { TrafficSwitchingExplanation } from '../contract/traffic-switching.ts';
import type { ComponentGraph } from '../plan/component-plan.ts';
import { ReleaseUsageError } from '../runner/release-usage-error.ts';
import type { ExecutionCapability } from '../system/execution-capability.ts';
import { buildReleaseExplain } from './project-explain.ts';
import { diffReleaseExplain, formatReleaseExplainDiff } from './project-explain-diff.ts';
import {
  type ExplainedNodeFacts,
  parseReleaseExplain,
} from './project-explain-schema.ts';

const MAX_EXPLAIN_BASELINE_BYTES = 10 * 1024 * 1024;

export const RELEASE_EXPLAIN_USAGE = [
  'Usage: explain [options]',
  '',
  '  --json               emit versioned JSON (release-explain/v1, or release-explain-diff/v1 with --diff)',
  '  --diff <file>        compare the current release plan against a saved release-explain/v1 JSON baseline',
  '  --node               ask the bound target node for nodeFacts and trafficSwitching',
  '  --local              bind explain --node against this machine as the target node',
  '  --help, -h           print this usage',
  '',
  'Without --diff, explain prints the release-explain/v1 JSON document and exits 0.',
  'With --diff, explain exits 0 when unchanged and 1 when structural plan changes are found.',
].join('\n');

export interface ExplainCliOptions {
  readonly help: boolean;
  readonly json: boolean;
  readonly node: boolean;
  readonly local: boolean;
  readonly diffFile: string | null;
}

export function parseExplainArgs(args: readonly string[]): ExplainCliOptions {
  let help = false;
  let json = false;
  let node = false;
  let local = false;
  let diffFile: string | null = null;

  for (let index = 1; index < args.length; index += 1) {
    const token = args[index] ?? '';
    if (token === '--help' || token === '-h') {
      help = true;
      continue;
    }
    if (token === '--json') {
      json = true;
      continue;
    }
    if (token === '--node') {
      node = true;
      continue;
    }
    if (token === '--local') {
      local = true;
      continue;
    }
    if (token === '--diff') {
      const value = args[index + 1];
      if (diffFile !== null) {
        throw new ReleaseUsageError('duplicate option: --diff', RELEASE_EXPLAIN_USAGE);
      }
      if (value === undefined || value === '' || value.startsWith('-')) {
        throw new ReleaseUsageError(
          '--diff requires a baseline JSON file path',
          RELEASE_EXPLAIN_USAGE,
        );
      }
      diffFile = value;
      index += 1;
      continue;
    }
    if (token.startsWith('--diff=')) {
      const value = token.slice('--diff='.length);
      if (diffFile !== null) {
        throw new ReleaseUsageError('duplicate option: --diff', RELEASE_EXPLAIN_USAGE);
      }
      if (value === '') {
        throw new ReleaseUsageError(
          '--diff requires a baseline JSON file path',
          RELEASE_EXPLAIN_USAGE,
        );
      }
      diffFile = value;
      continue;
    }
    throw new ReleaseUsageError(
      `unknown explain option: ${token}`,
      RELEASE_EXPLAIN_USAGE,
    );
  }

  return { help, json, node, local, diffFile };
}

async function resolveBaselinePath(
  diffFile: string,
  projectRoot: string,
): Promise<string> {
  if (path.isAbsolute(diffFile)) return diffFile;
  const fromCwd = path.resolve(diffFile);
  if (await Bun.file(fromCwd).exists()) return fromCwd;
  return path.resolve(projectRoot, diffFile);
}

async function readExplainBaseline(diffFile: string, projectRoot: string) {
  const resolved = await resolveBaselinePath(diffFile, projectRoot);
  let raw: string;
  try {
    raw = await readBoundedRegularFile(resolved, MAX_EXPLAIN_BASELINE_BYTES);
  } catch (error) {
    throw new ReleaseRefusal(
      'explain-baseline-invalid',
      `cannot read explain baseline ${diffFile}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    return parseReleaseExplain(raw);
  } catch (error) {
    throw new ReleaseRefusal(
      'explain-baseline-invalid',
      `${diffFile} is not a valid release-explain/v1 document: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function runExplainCommand(input: {
  args: readonly string[];
  project: RepositoryReleaseProject;
  projectRoot: string;
  componentGraph?: ComponentGraph | undefined;
  capability?: ExecutionCapability | undefined;
  nodeFacts?: ExplainedNodeFacts | undefined;
  trafficSwitching?: TrafficSwitchingExplanation | undefined;
  write?: ((line: string) => void) | undefined;
}): Promise<void> {
  const write = input.write ?? console.log;
  const options = parseExplainArgs(input.args);
  if (options.help) {
    write(RELEASE_EXPLAIN_USAGE);
    return;
  }
  const current = buildReleaseExplain({
    project: input.project,
    capability: input.capability,
    nodeFacts: input.nodeFacts,
    trafficSwitching: input.trafficSwitching,
    componentGraph: input.componentGraph,
  });
  if (options.diffFile === null) {
    write(JSON.stringify(current, null, 2));
    return;
  }
  const baseline = await readExplainBaseline(options.diffFile, input.projectRoot);
  const diff = diffReleaseExplain(baseline, current);
  write(options.json ? JSON.stringify(diff, null, 2) : formatReleaseExplainDiff(diff));
  process.exitCode = diff.status === 'changed' ? 1 : 0;
}
