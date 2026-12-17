#!/usr/bin/env -S bun --no-env-file
import { z } from 'zod';
import {
  inspectPackagePreviews,
  PackagePreviewReceiptSchema,
  retirePackagePreview,
} from './package-preview.ts';
import { previewPackage } from './package-preview-add.ts';
import {
  inspectPackageTrials,
  restorePackageTrials,
  trialInstallInputNotice,
  tryPackage,
} from './package-trial.ts';

const USAGE = [
  'Usage: devkit preview [project-root] [--json]',
  '       devkit preview try <package-dir | archive.tgz> [project-root] [--sha256 <hex>] [--confirm]',
  '       devkit preview restore [project-root] [--confirm]',
  '       devkit preview add <package-dir | archive.tgz> [project-root] [--sha256 <hex>] [--confirm]',
  '       devkit preview retire <name> [--version <version>] [project-root] [--confirm]',
  '',
  'A package of the family reaches a consumer from its working tree in one of two forms.',
  'try installs the archive of the tree, or an archive its owner handed over (checked against',
  '--sha256), for a trial: every manifest that declares the package points at it, nothing of it is',
  'offered for a commit, a release of the consumer is refused while it stands, and restore gives',
  'back every manifest and lockfile byte for byte. The archive lies in .devkit/trials/, outside Git,',
  'and is an install input: carry it wherever the checkout installs (a remote stand, a container, CI).',
  'DevKit is tried from its archive the same way, the archive under .devkit/dev-tarballs/.',
  'add commits the archive, of the tree or one its owner handed over (checked against --sha256),',
  'with the consumer under vendor/<package>/ and a receipt in',
  '.devkit/previews/, so the consumer releases with a version the package has not published yet;',
  'retire takes it back to npm, to --version or to the specs the manifests had before the preview.',
  'Without --confirm every form says what it would do.',
].join('\n');

export const DevkitPreviewOutputSchema = z.strictObject({
  schema: z.literal('devkit-preview/v2'),
  trials: z.array(
    z.union([
      z.strictObject({
        status: z.literal('active'),
        name: z.string().min(1),
        version: z.string().min(1),
        sha256: z.string().nullable(),
        archive: z.string().min(1),
        /** The archive is an install input: it travels with the checkout to every install. */
        installInput: z.string().min(1),
        installedAt: z.string().min(1),
      }),
      z.strictObject({
        status: z.literal('invalid'),
        name: z.string().min(1),
        reason: z.string().min(1),
      }),
    ]),
  ),
  previews: z.array(
    z.union([
      z.strictObject({
        status: z.literal('intact'),
        receipt: PackagePreviewReceiptSchema,
      }),
      z.strictObject({
        status: z.literal('invalid'),
        name: z.string().min(1),
        reason: z.string().min(1),
      }),
    ]),
  ),
});
export type DevkitPreviewOutput = z.infer<typeof DevkitPreviewOutputSchema>;

function takeFlag(args: string[], flag: string): boolean {
  const index = args.indexOf(flag);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
}

function takeValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--'))
    throw new Error(`${flag} needs a value\n${USAGE}`);
  args.splice(index, 2);
  return value;
}

/** Run `devkit preview`; exit 0 unless a preview or trial the consumer holds is not intact. */
export async function runPackagePreviewCli(
  argv: readonly string[],
  output: { stdout?: (line: string) => void } = {},
): Promise<number> {
  const stdout = output.stdout ?? ((line: string) => console.log(line));
  const args = [...argv];
  if (takeFlag(args, '--help') || takeFlag(args, '-h')) {
    stdout(USAGE);
    return 0;
  }
  const confirm = takeFlag(args, '--confirm');
  const json = takeFlag(args, '--json');
  const version = takeValue(args, '--version');
  const sha256 = takeValue(args, '--sha256');
  if (args.some((argument) => argument.startsWith('-'))) throw new Error(USAGE);
  const [first, second, third, ...rest] = args;
  if (sha256 !== undefined && first !== 'try' && first !== 'add') throw new Error(USAGE);
  if (first === 'try') {
    if (second === undefined || rest.length > 0 || version !== undefined)
      throw new Error(USAGE);
    const result = await tryPackage({
      consumerRoot: third ?? '.',
      source: second,
      ...(sha256 === undefined ? {} : { sha256 }),
      confirm,
    });
    const what = `${result.name} ${result.version} (${result.sha256.slice(0, 12)})`;
    stdout(
      result.status === 'dry-run'
        ? `→ would try ${what} in ${result.manifests.join(', ')}; run again with --confirm`
        : `✓ trying ${what} in ${result.manifests.join(', ')}; give it back with devkit preview restore --confirm`,
    );
    if (result.status === 'installed')
      stdout(`  ${trialInstallInputNotice(result.archive)}`);
    return 0;
  }
  if (first === 'restore') {
    if (third !== undefined || rest.length > 0 || version !== undefined)
      throw new Error(USAGE);
    const result = await restorePackageTrials({ consumerRoot: second ?? '.', confirm });
    stdout(
      result.status === 'none'
        ? 'no package trials'
        : result.status === 'dry-run'
          ? `→ would give back ${result.names.join(', ')}; run again with --confirm`
          : `✓ gave back ${result.names.join(', ')}: manifests and lockfiles hold their bytes from before the trial`,
    );
    return 0;
  }
  if (first === 'add') {
    if (second === undefined || rest.length > 0 || version !== undefined)
      throw new Error(USAGE);
    const result = await previewPackage({
      consumerRoot: third ?? '.',
      source: second,
      ...(sha256 === undefined ? {} : { sha256 }),
      confirm,
    });
    for (const warning of result.warnings) stdout(`⚠ ${warning}`);
    const { receipt } = result;
    stdout(
      result.status === 'dry-run'
        ? `→ would preview ${receipt.name} ${receipt.version} as ${receipt.archive}; run again with --confirm`
        : `✓ ${receipt.name} ${receipt.version} previewed as ${receipt.archive} (${'commit' in receipt.source ? `${receipt.source.commit.slice(0, 12)}${receipt.source.dirty ? ' with uncommitted changes' : ''}` : `archive ${receipt.sha256.slice(0, 12)}`}); commit vendor/ and .devkit/previews/ with the manifests and lockfiles`,
    );
    return 0;
  }
  if (first === 'retire') {
    if (second === undefined || rest.length > 0) throw new Error(USAGE);
    const result = await retirePackagePreview({
      consumerRoot: third ?? '.',
      name: second,
      ...(version === undefined ? {} : { version }),
      confirm,
    });
    stdout(
      result.status === 'dry-run'
        ? `→ would pin ${second} ${result.pinned} in ${result.manifests.join(', ')} and remove its preview; run again with --confirm`
        : `✓ ${second} pinned at ${result.pinned} in ${result.manifests.join(', ')}; its preview archive and receipt are removed`,
    );
    return 0;
  }
  if (second !== undefined || version !== undefined || confirm) throw new Error(USAGE);
  const previews = await inspectPackagePreviews(first ?? '.');
  const trials = await inspectPackageTrials(first ?? '.');
  if (json)
    stdout(
      JSON.stringify(
        DevkitPreviewOutputSchema.parse({
          schema: 'devkit-preview/v2',
          trials,
          previews,
        }),
      ),
    );
  if (json) return exitOf(previews, trials);
  for (const state of trials)
    if (state.status === 'active') {
      stdout(
        `⚠ ${state.name} ${state.version} trial (${state.sha256?.slice(0, 12) ?? 'no SHA-256'}, ${state.archive}); give it back: devkit preview restore --confirm`,
      );
      stdout(`  ${state.installInput}`);
    } else stdout(`✗ ${state.name} trial: ${state.reason}`);
  if (previews.length === 0 && trials.length === 0)
    stdout('no package previews or trials');
  else
    for (const state of previews)
      stdout(
        state.status === 'intact'
          ? `⚠ ${state.receipt.name} ${state.receipt.version} preview (${state.receipt.sha256.slice(0, 12)}); retire it once published: devkit preview retire ${state.receipt.name} --confirm`
          : `✗ ${state.name}: ${state.reason}`,
      );
  return exitOf(previews, trials);
}

function exitOf(
  previews: readonly { status: string }[],
  trials: readonly { status: string }[],
): number {
  return [...previews, ...trials].some((state) => state.status === 'invalid') ? 1 : 0;
}

if (import.meta.main) {
  process.exit(await runPackagePreviewCli(Bun.argv.slice(2)));
}
