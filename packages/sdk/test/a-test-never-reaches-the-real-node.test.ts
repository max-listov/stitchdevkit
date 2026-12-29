import { expect, test } from 'bun:test';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import {
  NODE_ROOT_ENVIRONMENT,
  nodeTargetRoot,
  REFUSE_REAL_NODE_ROOT_ENVIRONMENT,
} from '../src/node-target-root.ts';

const SOURCE = path.join(import.meta.dir, '../src/node-target-root.ts');

async function resolvesIn(options: { refuse: boolean; named: string | null }) {
  const script = `
    import { nodeTargetRoot } from ${JSON.stringify(SOURCE)};
    ${options.named === null ? `delete Bun.env.${NODE_ROOT_ENVIRONMENT};` : `Bun.env.${NODE_ROOT_ENVIRONMENT} = ${JSON.stringify(options.named)};`}
    ${options.refuse ? `Bun.env.${REFUSE_REAL_NODE_ROOT_ENVIRONMENT} = '1';` : `delete Bun.env.${REFUSE_REAL_NODE_ROOT_ENVIRONMENT};`}
    try { console.log('root=' + nodeTargetRoot()); } catch (error) { console.log('refused=' + (error instanceof Error ? error.message.split(':')[0] : 'unknown')); }
  `;
  const result = await runProcess(['bun', '-e', script], import.meta.dir);
  return result.stdout.trim();
}

test('a test run owns a node root of its own, inside its scratch, and refuses the machine’s', () => {
  expect(Bun.env[REFUSE_REAL_NODE_ROOT_ENVIRONMENT]).toBe('1');
  const root = nodeTargetRoot();
  expect(root).not.toBe('/');
  expect(root.startsWith(path.resolve(os.tmpdir()))).toBe(true);
});

test('a command with an environment of its own keeps the node root of the test', async () => {
  const { stdout } = await runProcess(
    [
      'bun',
      '-e',
      `import { nodeTargetRoot } from ${JSON.stringify(SOURCE)}; console.log(nodeTargetRoot())`,
    ],
    import.meta.dir,
    { environment: { PATH: Bun.env.PATH ?? '' } },
  );
  expect(stdout.trim()).toBe(nodeTargetRoot());
});

test('asking for the machine’s own root is refused when the run says so, and answered when it does not', async () => {
  expect(await resolvesIn({ refuse: true, named: null })).toBe(
    'refused=real-node-root-refused',
  );
  /* The controls: the same call with a root, and without the switch, is not refused. */
  expect(await resolvesIn({ refuse: true, named: '/tmp/some-node' })).toBe(
    'root=/tmp/some-node',
  );
  expect(await resolvesIn({ refuse: false, named: null })).toBe('root=/');
});
