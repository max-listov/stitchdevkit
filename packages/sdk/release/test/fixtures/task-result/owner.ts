import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  TaskResultIdentity,
  TaskResultRegistryReceipt,
} from 'stitchdevkit/quality/requirements';
import {
  appendPublicationEvent,
  type PublicationRunDeclaration,
} from 'stitchdevkit/release';
import {
  appendTaskResultBuildEvidence,
  freezeTaskResultPackageBuild,
  readTaskResultPackageFile,
} from 'stitchdevkit/release/artifacts';
import { runProcess } from '../../../../../../test/fixtures/run-process.ts';

export const RESULT: TaskResultIdentity = {
  task: { kind: 'work-item', id: '83e5f468-d61d-4e72-8039-cbaab1c60860' },
  implementationId: '80ae9a20-0a74-4baf-984f-cec97c0aa064',
};
export const CONTENT = 'export const accepts = (value) => value.length <= 5;\n';
export const SOURCE_SHA = 'a'.repeat(40);
export async function candidate(
  root: string,
  packageName = '@example/library',
  version = '2.0.0',
  implementation = RESULT,
  content = CONTENT,
) {
  const dir = path.join(root, packageName.replaceAll(/[^a-z0-9]/g, '-') + version);
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: packageName, version, files: ['src'], type: 'module' }),
  );
  await writeFile(path.join(dir, 'src/index.js'), content);
  const {
    exitCode: code,
    stdout,
    stderr,
  } = await runProcess(['bun', 'pm', 'pack'], dir, { timeoutMs: 10_000 });
  assert.equal(code, 0, stderr);
  const name = (stdout + stderr)
    .split('\n')
    .find((line) => line.trim().endsWith('.tgz'))
    ?.trim();
  assert(name, 'native pack must name an archive');
  const archivePath = path.isAbsolute(name) ? name : path.join(dir, name);
  const run: PublicationRunDeclaration = {
    identity: {
      schemaVersion: 1,
      kind: 'publication',
      projectId: 'library',
      registry: 'npm',
      packageName,
    },
    invocationId: crypto.randomUUID(),
    sha: SOURCE_SHA,
    version,
    plannedStages: ['build', 'publish'],
    evidence: {
      ci: 'https://ci.example.invalid/run/10',
      release: `https://registry.example.invalid/${version}`,
    },
  };
  let calls = 0;
  const builds = await freezeTaskResultPackageBuild({
    run,
    archivePath,
    accepted: [
      {
        result: implementation,
        acceptedSourceSha: 'b'.repeat(40),
        acceptedAt: '2026-10-01T01:00:00.000Z',
        includedFiles: [
          {
            path: 'src/index.js',
            digest: createHash('sha256').update(CONTENT).digest('hex'),
          },
        ],
      },
    ],
    gates: [
      {
        id: 'argument-limits',
        run: async ({ archivePath }) => {
          const bytes = await readTaskResultPackageFile(archivePath, 'src/index.js');
          const {
            exitCode: code,
            stdout,
            stderr,
          } = await runProcess(
            [
              'bun',
              '--eval',
              bytes.toString('utf8') +
                '\nconsole.log(JSON.stringify([accepts("12345"), accepts("123456")]));',
            ],
            process.cwd(),
            { timeoutMs: 10_000 },
          );
          assert.equal(code, 0, stderr);
          assert.deepEqual(JSON.parse(stdout), [true, false]);
          calls++;
        },
      },
    ],
    now: () => new Date('2026-10-01T02:00:00.000Z'),
  });
  const frozen = await appendTaskResultBuildEvidence({
    root,
    run,
    builds,
    transition: {
      stage: 'build',
      state: 'running',
      transitionOrdinal: 1,
      occurredAt: '2026-10-01T02:00:00.000Z',
    },
  });
  const published = await appendPublicationEvent({
    root,
    run,
    transition: {
      stage: 'publish',
      state: 'verified',
      transitionOrdinal: 2,
      occurredAt: '2026-10-01T03:00:00.000Z',
    },
  });
  const bytes = await readFile(archivePath);
  const receipt: TaskResultRegistryReceipt = {
    schema: 'task-result-registry-receipt/v1',
    authority: 'synthetic-registry',
    receiptId: `receipt-${packageName}-${version}`,
    url: `https://registry.example.invalid/${version}`,
    registry: 'npm',
    package: packageName,
    version,
    sourceSha: SOURCE_SHA,
    archiveDigest: createHash('sha256').update(bytes).digest('hex'),
    publishedAt: '2026-10-01T03:00:00.000Z',
    observedAt: '2026-10-01T03:01:00.000Z',
  };
  return { root, run, builds, frozen, published, bytes, receipt, calls, archivePath };
}
