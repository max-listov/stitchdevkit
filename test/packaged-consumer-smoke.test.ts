import { beforeAll, describe, expect, test } from 'bun:test';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  NODE_MULTICALL_BINARY,
  NODE_MULTICALL_SOURCE,
} from '../packages/sdk/release/src/host-apps/install.ts';
import { cachedCompilation } from '../packages/sdk/release/test/fixtures/compiled-binary.ts';
import type { ConsumerDoctorResult } from '../packages/sdk/src/doctor-schema.ts';
import { fileSha256 } from '../packages/sdk/src/file-sha256.ts';
import { packDevkitArtifact } from '../packages/sdk/test/fixtures/packed-devkit.ts';
import { runPackagedCliSuiteSmoke } from '../scripts/packaged-cli-suite-smoke.ts';
import { runPackagedConsumerSmoke } from '../scripts/packaged-consumer-smoke.ts';
import { readInstalledDoctor } from '../scripts/packaged-suite-isolation-smoke.ts';
import { cliSuiteFixture } from './fixtures/cli-suite.ts';
import { requireProcess, runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const smokeTempRoot = temporaryRoots({ lifetime: 'file' });

async function doctorFixture(stdout: string, stderr: string, exitCode: number) {
  const root = await tempRoot('packed-doctor-refusal-');
  const bin = path.join(root, 'node_modules/.bin/devkit');
  await mkdir(path.dirname(bin), { recursive: true });
  await writeFile(
    bin,
    `#!/usr/bin/env bun
process.stdout.write(${JSON.stringify(stdout)});
process.stderr.write(${JSON.stringify(stderr)});
process.exit(${exitCode});
`,
  );
  await chmod(bin, 0o755);
  return root;
}

describe('packaged doctor admission', () => {
  test('a successful installed JSON result reaches the schema unchanged', async () => {
    const diagnosis: ConsumerDoctorResult = {
      schemaVersion: 1,
      state: 'verified',
      ready: true,
      currentVersion: '1.2.3',
      targetVersion: null,
      checks: [],
      nextCommand: null,
    };
    const root = await doctorFixture(JSON.stringify(diagnosis), '', 0);
    expect(await readInstalledDoctor(root)).toEqual(diagnosis);
  });

  test('a failed installed command reports its exit and refusal before JSON parsing, with secrets redacted', async () => {
    const root = await doctorFixture(
      '! scope-source-unavailable',
      'doctor admission refused\nauthorization: Bearer synthetic-private-token',
      23,
    );
    const cause = await readInstalledDoctor(root).then(
      () => null,
      (error: unknown) => error,
    );
    if (!(cause instanceof Error)) throw new Error('Expected doctor command refusal');
    expect(cause.message).toContain('doctor command failed (exit 23)');
    expect(cause.message).toContain('scope-source-unavailable');
    expect(cause.message).toContain('doctor admission refused');
    expect(cause.message).not.toContain('synthetic-private-token');
    expect(cause).not.toBeInstanceOf(SyntaxError);
  });

  test('zero exit with non-JSON output refuses rather than hiding the violated output contract', async () => {
    const root = await doctorFixture('! unexpected stdout', '', 0);
    await expect(readInstalledDoctor(root)).rejects.toThrow(
      'doctor returned non-JSON (exit 0)',
    );
  });

  test('a JSON value with the wrong schema remains a separate refusal', async () => {
    const root = await doctorFixture('{"ready":true}', '', 0);
    await expect(readInstalledDoctor(root)).rejects.toThrow(
      'doctor returned an invalid result schema',
    );
  });
});

describe('packaged consumer smoke', () => {
  let smokeRoot = '';
  let outputRoot = '';
  let version = '';

  beforeAll(async () => {
    /* The host root holds the node's service sockets, which must fit 103 bytes. */
    smokeRoot = await smokeTempRoot.shortRoot('gps-');
    outputRoot = path.join(smokeRoot, 'release');
    await mkdir(outputRoot);
    const repositoryRoot = path.resolve(import.meta.dir, '..');
    version = JSON.parse(
      await Bun.file(path.join(repositoryRoot, 'packages/sdk/package.json')).text(),
    ).version;
    await packDevkitArtifact(outputRoot);
    await runPackagedConsumerSmoke({
      consumerRoot: path.join(smokeRoot, 'consumer'),
      outputRoot,
      version,
      prepareNodeBinary: async ({ archivePath, packageRoot }) => {
        const digest = (await fileSha256(archivePath)).slice(0, 16);
        const prebuilt = path.join(smokeRoot, 'compiled', NODE_MULTICALL_BINARY);
        await cachedCompilation({
          name: `${NODE_MULTICALL_BINARY}-packed-${digest}-bun-${Bun.version}`,
          destination: prebuilt,
          compileInto: async (staged) => {
            await requireProcess(
              [
                process.execPath,
                path.join(packageRoot, 'release/src/node/commands/multicall-compile.js'),
                path.join(packageRoot, NODE_MULTICALL_SOURCE),
                staged,
              ],
              packageRoot,
              { timeoutMs: 240_000 },
            );
          },
        });
        return prebuilt;
      },
    });
  }, 180_000);

  test('typed relation and native participant contracts survive the single DevKit archive', async () => {
    const consumer = path.join(smokeRoot, 'consumer/single-artifact');
    const code = `
      import {readTaskRelations,TaskRelationsResultSchema} from 'stitchdevkit/quality/backlog';
      import {inspectTaskRelationGraph} from 'stitchdevkit/quality/backlog';
      import {isRouteKey,participantSchema} from 'stitchdevkit/quality/backlog';
      const result=TaskRelationsResultSchema.parse(readTaskRelations('related: [{ref: 2026-09-01-parent.md, relation: part-of}]'));
      if(result.entries[0]?.relation!=='part-of'||result.issues.length) throw new Error('metadata lost');
      const graph=inspectTaskRelationGraph({documents:[{repository:'example/repo',file:'2026-09-01-child.md',kind:'task',relations:result.entries}],completeRepositories:['example/repo']});
      if(graph.issues[0]?.reason!=='unknown-relation-target') throw new Error('negative control missing');
      const address='host-a:app/ses_a1b2c3D4e5F6';
      const participant={role:'implemented',harness:'OpenCode',model:'runtime-model.42',address,title:'Example native session',at:'2026-10-18 12:00 +07:00'};
      const schema=participantSchema('own-private',{sessionName:true});
      if(!isRouteKey(address)||schema.parse(participant).address!==address) throw new Error('native identity lost');
      const wrong=schema.safeParse({...participant,harness:'Codex Desktop'});
      if(wrong.success||!wrong.error.issues.some(issue=>issue.path[0]==='harness')) throw new Error('wrong harness accepted');
      const parent='host-a:app/0198a3c4-7b1e-7d2a-9f10-3c5d2e8a1b64';
      for(const marker of ['inventory','runtime_audit','interop-audit.v2/child_1']) {
        const row={...participant,harness:'Codex Desktop',address:parent+'/'+marker};
        if(!isRouteKey(row.address)||JSON.stringify(schema.parse(row))!==JSON.stringify(row)) throw new Error('subagent attribution lost');
        const invalid=schema.safeParse({...row,harness:'OpenCode'});
        if(invalid.success||!invalid.error.issues.some(issue=>issue.path[0]==='address')) throw new Error('OpenCode UUID marker accepted');
      }
      for(const marker of ['','Inventory','../inventory','inventory/','/inventory']) {
        if(isRouteKey(parent+'/'+marker)) throw new Error('invalid subagent marker accepted');
      }
      for(const invalid of ['Host-a:app/ses_abC123','host-a:app/anything','host-a:app/ses_abC123:extra','Host A - Session']) {
        if(isRouteKey(invalid)||schema.safeParse({...participant,address:invalid}).success) throw new Error('invalid native identity accepted');
      }
    `;
    const probe = await runProcess(['bun', '-e', code], consumer, { timeoutMs: 10_000 });
    expect(probe.exitCode, probe.stderr).toBe(0);
  }, 60_000);
  test('installs one prepared archive and executes the vendored runner with ArrayBuffer bytes', async () => {
    await runPackagedCliSuiteSmoke({
      installedRoot: path.join(smokeRoot, 'consumer/scripts/release'),
      ...(await cliSuiteFixture(smokeRoot, outputRoot, version)),
    });

    expect(
      await Bun.file(
        path.join(
          smokeRoot,
          'consumer/scripts/release/node_modules/stitchdevkit/release/src/index.js',
        ),
      ).exists(),
    ).toBeTrue();
    /*
     * One prepared archive plus a real `bun install`, so the bound here
     * is a hang detector, not a speed measurement. At 30s it measured the
     * machine's load instead: a run that finished in 30253ms reddened the whole
     * suite while proving nothing about the packaging it exists to check. The
     * budget this protects is "a wedged install must not hold the suite for the
     * full 300s worker bound"; three minutes is comfortably inside that and
     * comfortably outside honest slowness.
     */
  }, 180_000);
});
