import {
  realCommands,
  startsWith,
} from '../../../../test/fixtures/release-stage-world.ts';
import type { ReleaseCommands } from '../src/library/commands.ts';
import type { LibraryReleaseDeclaration } from '../src/library/contract.ts';
import { declaration, fresh, REPOSITORY } from './fixtures/library-declaration.ts';

interface WorkflowRunFixture {
  id: number;
  head_sha: string;
  head_branch?: string;
  event?: string;
  status: string;
  conclusion: string | null;
  run_attempt?: number;
}

export function pushProofDeclaration(
  overrides: Partial<LibraryReleaseDeclaration> = {},
): LibraryReleaseDeclaration {
  const base = declaration();
  return {
    ...base,
    candidate: { branchPrefix: 'release/' },
    proofs: [
      { kind: 'workflow-run', workflow: 'ci.yml', settle: 'exact-sha-ci' },
      {
        kind: 'node-receipt',
        stage: 'gate',
        command: ['bun', 'run', 'check'],
        receipt: fresh,
      },
    ],
    assets: {
      builtOn: 'workflow',
      signer: { kind: 'none' },
      archives: { kind: 'workflow-artifact', name: 'packages', workflow: 'ci.yml' },
    },
    githubRelease: { order: 'npm-first' },
    npm: { kind: 'tag-push', workflow: 'release.yml' },
    after: [],
    ...overrides,
  };
}

export function captureWithOptions(
  handler: (
    argv: readonly string[],
    options?: { timeoutMs?: number },
  ) => { exitCode?: number; stdout?: string; stderr?: string } | undefined,
): {
  commands: ReleaseCommands;
  calls: { argv: string[]; timeoutMs: number | undefined }[];
} {
  const calls: { argv: string[]; timeoutMs: number | undefined }[] = [];
  const capture: ReleaseCommands['capture'] = async (argv, options) => {
    calls.push({ argv: [...argv], timeoutMs: options?.timeoutMs });
    const answer = handler(argv, options) ?? {};
    return {
      exitCode: answer.exitCode ?? 0,
      stdout: answer.stdout ?? '',
      stderr: answer.stderr ?? '',
    };
  };
  return {
    calls,
    commands: {
      capture,
      terminal: async (argv) => (await capture(argv)).exitCode,
    },
  };
}

export function workflowRunsJson(runs: readonly WorkflowRunFixture[]): string {
  return JSON.stringify({ total_count: runs.length, workflow_runs: runs });
}

export function singleRunStageCommands(
  root: string,
  run: WorkflowRunFixture,
  handlers: {
    onReadRun?: () => { exitCode?: number; stdout?: string; stderr?: string };
  } = {},
) {
  return realCommands(root, (argv) => {
    if (startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/workflows/'))
      return { stdout: workflowRunsJson([run]) };
    if (
      handlers.onReadRun &&
      startsWith(argv, 'gh', 'api') &&
      (argv[2] ?? '').endsWith(`/runs/${run.id}`)
    )
      return handlers.onReadRun();
    return undefined;
  });
}

export function verifiedNpmEntries(
  input: {
    packages: readonly { name: string; version: string }[];
    source: { tag: string };
  },
  workflowPath: string,
  sha: string,
) {
  return input.packages.map((item) => ({
    name: item.name,
    version: item.version,
    integrity: `sha512-${item.name}`,
    sha512: 'ff',
    invocationId: 'https://example.invalid/runs/1/attempts/1',
    attestationUrl: 'https://example.invalid/attestations',
    repository: REPOSITORY,
    workflowPath,
    workflowRef: `refs/tags/${input.source.tag}`,
    sha,
  }));
}
