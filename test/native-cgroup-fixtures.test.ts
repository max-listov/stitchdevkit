import { expect } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { nativeScopeCommand } from './fixtures/linux-cgroup.ts';
import { missingFrom, needs, testRequiring } from './fixtures/native-required.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const roots = temporaryRoots();
const nativeTest = testRequiring(missingFrom(needs.linux(), needs.root()));
nativeTest(
  'the cgroup preload preserves the builtin test command despite a same-named package script',
  async () => {
    const root = await roots('native-cgroup-dispatch-');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        scripts: { test: 'bun -e \'throw new Error("package-script-dispatched")\'' },
      }),
    );
    const probe = path.join(root, 'scope.test.ts');
    await writeFile(
      probe,
      `import {test,expect} from 'bun:test';import{readFile}from'node:fs/promises';test('actual builtin and scope',async()=>{expect(await readFile('/proc/self/cgroup','utf8')).toContain('/devkit-test-');console.log('ACTUAL_SCOPED_BUILTIN');});`,
    );
    const argv = await nativeScopeCommand([process.execPath, 'test', probe], root);
    const result = await runProcess(argv, root, { timeoutMs: 10000 });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('ACTUAL_SCOPED_BUILTIN');
    expect(result.stderr).toContain('1 pass');
    expect(`${result.stdout}\n${result.stderr}`).not.toContain(
      'package-script-dispatched',
    );
  },
  15000,
);
