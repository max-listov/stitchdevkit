import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { findSemanticFindings } from '../src/semantic-policy.ts';

const tempRoot = temporaryRoots();

async function found(lines: readonly string[]): Promise<number[]> {
  const root = await tempRoot('devkit-service-app-');
  const target = path.join(root, 'src/index.ts');
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, `${lines.join('\n')}\n`);
  return findSemanticFindings([target], { root })
    .filter(({ rule }) => rule === 'service-app-in-applications')
    .map(({ line }) => line);
}

test('the app of a service in an Applications folder is refused, however the path is written', async () => {
  expect(
    await found([
      "export const system = '/Applications/Home Service.app';",
      'export const user = `${home}/Applications/${product} Service.app/Contents/MacOS/home`;',
      "export const joined = join(home, 'Applications', 'Home Service.app');",
      "export const nested = path.join(home, 'Applications', `${product} Service.app`, 'Contents');",
    ]),
  ).toEqual([1, 2, 3, 4]);
});

test("the service's own place, the product's app and other joins pass", async () => {
  expect(
    await found([
      "export const service = join(home, '.local', 'libexec', 'Home Service.app');",
      "export const app = join(home, 'Applications', 'Home.app');",
      "export const parts = list('Applications', 'Home Service.app');",
      "export const text = 'Home Service.app is not in Applications';",
    ]),
  ).toEqual([]);
});

test('the earlier place carries a reason, and a reason that explains nothing is refused', async () => {
  expect(
    await found([
      '// service-app-place: the place this service is moved out of.',
      "export const earlier = join(home, 'Applications', 'Home Service.app');",
    ]),
  ).toEqual([]);
  expect(
    await found([
      '// service-app-place: the place this service is moved out of.',
      "export const service = join(home, '.local/libexec', 'Home Service.app');",
    ]),
  ).toEqual([1]);
});
