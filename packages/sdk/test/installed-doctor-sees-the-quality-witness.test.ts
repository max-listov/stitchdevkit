import { expect, test } from 'bun:test';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import metadata from '../package.json';
import { typecheckedBy } from '../quality/test/fixtures/typescript-project.ts';
import { ConsumerDoctorResultSchema } from '../src/doctor-schema.ts';
import { accountabilityConsumer } from './fixtures/accountability-consumer.ts';
import { packDevkitArtifact } from './fixtures/packed-devkit.ts';
import { createTestOrigin, signedTestRecord } from './fixtures/signed-origin.ts';

/** Quality as the installed package puts it in a project: its own bin, not the author checkout. */
const INSTALLED_QUALITY = './node_modules/.bin/devkit-quality check';

/**
 * Verification and the doctor, both from the installed archive: `verifySelf` through the package
 * root, the doctor through its emitted file. It prints what the gate did and what the doctor said.
 */
const ENTRY = `
import { readFile, writeFile } from 'node:fs/promises';
import { verifySelf } from 'stitchdevkit';
import { doctorConsumer } from './node_modules/stitchdevkit/src/doctor.js';
const [root, keyFile, nodeRoot, reportFile] = process.argv.slice(2);
const publicKeyPem = await readFile(keyFile, 'utf8');
const verified = await verifySelf({ root, publicKeyPem });
const doctor = await doctorConsumer({ root, publicKeyPem, nodeRoot });
// The gate's own commands print to stdout, so the report travels as a file.
await writeFile(reportFile, JSON.stringify({ gates: verified.gates, doctor }));
`;

const ReportSchema = z.object({
  gates: z.string(),
  doctor: z.unknown(),
});

/**
 * The packed SDK installed into a consumer whose root passes Quality, with a gate the test rewrites.
 * The archive is built once, outside the worker (`packDevkitArtifact`), and installed once.
 */
async function installedGateConsumer() {
  const fixture = await accountabilityConsumer([INSTALLED_QUALITY]);
  const artifact = await packDevkitArtifact(path.join(fixture.workspaceRoot, 'archives'));
  const archiveName = path.basename(artifact.archivePath);
  await copyFile(
    artifact.archivePath,
    path.join(fixture.root, '.devkit/archives', archiveName),
  );
  const origin = await createTestOrigin();
  const keyFile = path.join(fixture.workspaceRoot, 'public.pem');
  await writeFile(keyFile, origin.publicKeyPem);
  await writeFile(
    fixture.receiptPath,
    JSON.stringify({
      schemaVersion: 6,
      release: signedTestRecord(origin, {
        version: metadata.version,
        archiveName,
        archiveBytes: await Bun.file(artifact.archivePath).bytes(),
      }),
      archive: `.devkit/archives/${archiveName}`,
      packageFiles: ['package.json'],
    }),
  );
  await writeFile(
    path.join(fixture.root, 'package.json'),
    JSON.stringify({
      private: true,
      type: 'module',
      dependencies: { stitchdevkit: `file:.devkit/archives/${archiveName}` },
    }),
  );
  await writeFile(
    path.join(fixture.root, '.gitignore'),
    'node_modules/\n.devkit/archives/\n',
  );
  await mkdir(path.join(fixture.root, 'src'));
  await writeFile(path.join(fixture.root, 'src/index.ts'), 'export const value = 1;\n');
  await writeFile(
    path.join(fixture.root, '.passport.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/fixture' },
      rules: { scan: { roots: ['src'] } },
    })}\n`,
  );
  await requireProcess(
    [process.execPath, 'install', '--ignore-scripts', '--backend', 'copyfile'],
    fixture.root,
  );
  await typecheckedBy(fixture.root, ['src/**/*.ts']);
  const entry = path.join(fixture.root, 'verify-and-inspect.mjs');
  await writeFile(entry, ENTRY);
  const environmentWith = {
    PATH: `${path.dirname(process.execPath)}:${Bun.env.PATH ?? ''}`,
  };
  /** Runs the gate with `commands` from the installed archive and returns the doctor's `quality-gate`. */
  async function gateWith(commands: string[]) {
    const declaration = JSON.parse(await readFile(fixture.declarationPath, 'utf8'));
    await writeFile(
      fixture.declarationPath,
      JSON.stringify({ ...declaration, commands }),
    );
    const reportFile = path.join(fixture.workspaceRoot, 'doctor-report.json');
    await requireProcess(
      [
        process.execPath,
        entry,
        fixture.root,
        keyFile,
        path.join(fixture.workspaceRoot, 'node'),
        reportFile,
      ],
      fixture.root,
      { environmentWith },
    );
    const report = ReportSchema.parse(JSON.parse(await readFile(reportFile, 'utf8')));
    const doctor = ConsumerDoctorResultSchema.parse(report.doctor);
    return {
      gates: report.gates,
      check: doctor.checks.find((check) => check.id === 'quality-gate'),
    };
  }
  return { gateWith };
}

test('the installed doctor sees the Quality witness of the installed gate, and refuses a gate without Quality', async () => {
  const { gateWith } = await installedGateConsumer();

  const witnessed = await gateWith([INSTALLED_QUALITY]);
  expect(witnessed.gates).toBe('executed');
  expect(witnessed.check).toMatchObject({
    status: 'passed',
    blocking: false,
    detail: expect.stringContaining(metadata.version),
  });

  const unwitnessed = await gateWith(['echo a gate with no quality in it']);
  expect(unwitnessed.gates).toBe('executed');
  expect(unwitnessed.check).toMatchObject({
    status: 'failed',
    blocking: false,
    detail: expect.stringContaining('not witnessed'),
  });
}, 240_000);
