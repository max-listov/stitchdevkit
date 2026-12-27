import { stat } from 'node:fs/promises';
import path from 'node:path';
import {
  type NpmPublicationDependencies,
  type TrustedNpmSource,
  type VerifiedNpmPackageProvenance,
  verifyTrustedNpmPackages,
} from 'stitchdevkit/release/npm';
import { z } from 'zod';
import { fileSha256 } from '../packages/sdk/src/file-sha256.ts';

const VerifyCliOptionsSchema = z.strictObject({
  archivePath: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  repository: z.string().min(1),
  tag: z.string().min(1),
  sha: z.string().min(1),
  workflowPath: z.string().min(1),
  workflowRef: z.string().min(1).optional(),
  registry: z.string().min(1).optional(),
  waitForVisibility: z.boolean(),
});

type VerifyNpmCliOptions = z.infer<typeof VerifyCliOptionsSchema>;

const DEFAULT_REPOSITORY = 'max-listov/stitchdevkit';
const DEFAULT_WORKFLOW_PATH = '.github/workflows/npm-publish.yml';

export function parseVerifyNpmCliArgs(argv: readonly string[]): VerifyNpmCliOptions {
  const values: Record<string, string> = {};
  let waitForVisibility = true;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--no-wait') {
      waitForVisibility = false;
      continue;
    }
    if (!flag?.startsWith('--')) {
      throw new Error(`unexpected positional argument: ${flag ?? ''}`);
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`missing value for ${flag}`);
    }
    values[flag.slice(2)] = next;
    index += 1;
  }
  const version = values.version ?? '';
  const tag = values.tag ?? (version ? `v${version}` : '');
  return VerifyCliOptionsSchema.parse({
    archivePath: path.resolve(values.archive ?? ''),
    name: values.name ?? 'stitchdevkit',
    version,
    repository: values.repository ?? DEFAULT_REPOSITORY,
    tag,
    sha: values.sha ?? '',
    workflowPath: values['workflow-path'] ?? DEFAULT_WORKFLOW_PATH,
    ...(values['workflow-ref'] ? { workflowRef: values['workflow-ref'] } : {}),
    ...(values.registry ? { registry: values.registry } : {}),
    waitForVisibility,
  });
}

/** Verify a published npm package tarball against its sealed local archive and SLSA provenance. */
export async function runVerifyNpmPublication(
  options: VerifyNpmCliOptions,
  dependencies?: NpmPublicationDependencies,
  allowLoopbackHttp = false,
): Promise<VerifiedNpmPackageProvenance> {
  const info = await stat(options.archivePath);
  const sha256 = await fileSha256(options.archivePath);
  const source: TrustedNpmSource = {
    repository: options.repository,
    tag: options.tag,
    sha: options.sha,
    workflowPath: options.workflowPath,
    ...(options.workflowRef ? { workflowRef: options.workflowRef } : {}),
    ...(options.registry ? { registry: options.registry } : {}),
    ...(allowLoopbackHttp ? { allowLoopbackHttp: true } : {}),
  };
  const results = await verifyTrustedNpmPackages({
    packages: [
      {
        name: options.name,
        version: options.version,
        archivePath: options.archivePath,
        bytes: info.size,
        sha256,
      },
    ],
    source,
    waitForVisibility: options.waitForVisibility,
    ...(dependencies ? { dependencies } : {}),
  });
  const verified = results[0];
  if (!verified) {
    throw new Error('verifyTrustedNpmPackages returned no verification record');
  }
  return verified;
}

if (import.meta.main) {
  const options = parseVerifyNpmCliArgs(process.argv.slice(2));
  const verified = await runVerifyNpmPublication(options);
  console.log(JSON.stringify(verified));
}
