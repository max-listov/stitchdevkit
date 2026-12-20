import { expect, test } from 'bun:test';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import { createAppsBackgroundController } from '../src/apps/console-background.ts';
import { writeAppsConsoleConfig } from '../src/apps/console-config.ts';
import { createAppsConsoleModel } from '../src/apps/console-model.ts';
import { HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';

const tempRoot = temporaryRoots();

test('a process list never substitutes a local snapshot for a console view', async () => {
  const root = await tempRoot('list-source-');
  let reads = 0;
  const snapshot = HostAppsSnapshotSchema.parse({
    schema: 'host-apps-snapshot/v4',
    node: { nodeId: 'host-a', assignedAt: '2026-10-01T00:00:00.000Z' },
    catalogRevision: 1,
    revisionSha256: 'b'.repeat(64),
    capturedAt: '2026-10-10T12:00:00.000Z',
    outcome: 'ok',
    rows: [],
    errors: [],
  });
  const invoke = async (args: string[], isTTY = false) => {
    let output = '';
    let error = '';
    const code = await runHostAppsCli({
      args,
      isTTY,
      term: 'xterm',
      operator: {
        ...createHostAppsOperator({ catalogFile: path.join(root, 'catalog.json') }),
        snapshot: async () => {
          reads++;
          return snapshot;
        },
      },
      write: (text) => {
        output += text;
      },
      stderr: (text) => {
        error += text;
      },
    });
    return { code, output, error };
  };
  for (const flags of [['--node', 'host-b'], ['--overlay']]) {
    for (const args of [
      ['list', ...flags, '--json'],
      [...flags, '--json'],
    ]) {
      const result = await invoke(args, true);
      expect(result.code).toBe(1);
      expect(result.output).toBe('');
      expect(JSON.parse(result.error)).toMatchObject({
        error: 'APPS_CONSOLE_REQUIRED',
        retryable: false,
      });
    }
    const piped = await invoke(flags);
    expect(piped.code).toBe(1);
    expect(piped.output).toBe('');
    expect(piped.error).toContain('interactive terminal');
    expect((await invoke(['list', ...flags], true)).code).toBe(1);
  }
  expect(reads).toBe(0);
  for (const args of [
    ['list', '--json'],
    ['--node', 'local', '--json'],
  ]) {
    const result = await invoke(args);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.output)).toEqual(snapshot);
  }
  expect(reads).toBe(2);
});

test('explicit console selection survives discovery and overrides saved defaults', async () => {
  const root = await tempRoot('console-source-');
  const configPath = path.join(root, 'views.json');
  const view = async (initial: { initialNode?: string; initialOverlay?: boolean }) => {
    const model = createAppsConsoleModel(130, 32);
    const background = createAppsBackgroundController({
      model,
      deps: { ...initial, configPath, policyDir: root },
      isDone: () => false,
      onChange: () => undefined,
    });
    try {
      background.start();
      await until(() => model.extraNodes.includes('saved-peer'));
      return [model.nodeMode, model.activeNodeAlias];
    } finally {
      background.stop();
    }
  };
  const save = (defaultMode: 'overlay' | 'local') =>
    writeAppsConsoleConfig(
      {
        schema: 'apps-console-config/v1',
        defaultMode,
        extraNodes: ['saved-peer'],
        overlayNodes: ['saved-peer'],
      },
      configPath,
    );
  await save('overlay');
  expect(await view({})).toEqual(['overlay', 'local']);
  expect(await view({ initialNode: 'local' })).toEqual(['single', 'local']);
  expect(await view({ initialNode: 'host-b' })).toEqual(['single', 'host-b']);
  await save('local');
  expect(await view({ initialOverlay: true })).toEqual(['overlay', 'local']);
});
