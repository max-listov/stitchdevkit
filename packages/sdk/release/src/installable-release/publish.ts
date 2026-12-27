import path from 'node:path';
import type { ProductDescription } from 'stitchkit/products';
import type { MacosCommandRunner } from 'stitchkit/service-host/macos';
import { type ReleaseContext, releaseAnswer } from '../library/commands.ts';
import {
  githubReleaseStage,
  publishReleaseStage,
  requireGithubReleaseHolds,
} from '../library/forge-stages.ts';
import { assertOriginMatchesRepository } from '../library/origin.ts';
import { pushStage, tagStage } from '../library/tree-stages.ts';
import { InstallableReleaseError } from './error.ts';
import {
  installerProgramName,
  type ProductInstallerDeclaration,
  readInstallerDeclaration,
} from './installer.ts';
import { type NotarizationCheckOptions, requireNotarized } from './notarize.ts';
import { verifyInstallableRelease } from './verify.ts';

export interface PublishInstallableReleaseOptions {
  /** The checkout whose HEAD the release was built from. */
  readonly root: string;
  /** The sealed folder. */
  readonly folder: string;
  readonly product: ProductDescription;
  /** The installer of the product, where it declares one: every system it names must be there. */
  readonly installer?: ProductInstallerDeclaration;
  /** The text of the release; GitHub writes one from the changes when it is not said. */
  readonly notes?: string;
  readonly commands: ReleaseContext['commands'];
  readonly say: (line: string) => void;
  readonly platform: NodeJS.Platform;
  readonly runner?: MacosCommandRunner;
  /** Optional retry/clock overrides for standalone Mach-O CloudKit notarization checks. */
  readonly notarizationCheck?: NotarizationCheckOptions;
}

export interface PublishedInstallableRelease {
  readonly version: string;
  readonly tag: string;
  /** Whether this machine asked Apple about the Mac programs: only a Mac can. */
  readonly notarizationChecked: boolean;
}

function requireEverySystem(
  installer: ProductInstallerDeclaration,
  version: string,
  names: readonly string[],
): void {
  const { partsOf, systems } = readInstallerDeclaration(installer);
  const absent = systems
    .map((system) => installerProgramName(partsOf(system), system, version))
    .filter((name) => !names.includes(name));
  if (absent.length > 0)
    throw new InstallableReleaseError(
      'installable-release-incomplete',
      `the release lacks ${absent.join(', ')}; a partial one is for one's own machines`,
    );
}

/** The changes since the version before, as GitHub lists them; left alone it counts from the tag of any product. */
async function generatedNotes(
  context: ReleaseContext,
  { repository, tagPrefix = 'v' }: ProductDescription,
): Promise<string> {
  const tags = await releaseAnswer(context, [
    ...['git', 'tag', '--list', `${tagPrefix}[0-9]*`, '--merged', 'HEAD'],
    '--sort=-version:refname',
  ] as const);
  const before = tags.split('\n').find((name) => name !== '' && name !== context.tag);
  return await releaseAnswer(context, [
    ...['gh', 'api', '--method', 'POST'],
    ...[`repos/${repository}/releases/generate-notes`, '-f', `tag_name=${context.tag}`],
    ...(before === undefined ? [] : ['-f', `previous_tag_name=${before}`]),
    ...['--jq', '.body'],
  ] as const);
}

/**
 * Publish a sealed folder as the GitHub Release of the product, `v<version>` or with the `tagPrefix` of its
 * own: from a Mac or from a job
 * of a workflow, with the same checks. The folder verifies as an application verifies it, the checkout
 * has no open changes, the tag names its commit, and the release opens only when GitHub holds exactly
 * these files. A run that stopped is run again; what it did is passed over, and a public release is
 * never rewritten.
 */
export async function publishInstallableRelease(
  options: PublishInstallableReleaseOptions,
): Promise<PublishedInstallableRelease> {
  const { product, say } = options;
  const folder = path.resolve(options.root, options.folder);
  const { manifest } = await verifyInstallableRelease({ folder, product });
  const { version, assets } = manifest;
  if (options.installer)
    requireEverySystem(
      options.installer,
      version,
      assets.map(({ name }) => name),
    );

  const macPrograms = assets.filter(
    ({ platform, kind }) =>
      platform === 'darwin' && (kind === 'program' || kind === 'archive'),
  );
  const notarizationChecked = options.platform === 'darwin' && macPrograms.length > 0;
  if (notarizationChecked)
    await requireNotarized(
      macPrograms.map(({ name }) => path.join(folder, name)),
      options.runner,
      { say, ...options.notarizationCheck },
    );
  else if (macPrograms.length > 0)
    say('· notarization: only a Mac can ask Apple, so it was not checked here');

  const tag = `${product.tagPrefix ?? 'v'}${version}`;
  const context: ReleaseContext = {
    root: options.root,
    version,
    tag,
    commands: options.commands,
    say,
  };
  const open = await releaseAnswer(context, [
    ...['git', '--no-optional-locks', 'status', '--porcelain'],
  ] as const);
  if (open !== '')
    throw new InstallableReleaseError(
      'installable-release-tree-dirty',
      'the checkout has open changes, so its commit does not say what the release was built from',
    );
  const { repository } = product;
  const message = `${product.label} ${version}`;
  await tagStage(context, { repository, tags: [{ name: tag, message }], proofs: [] });
  /* A job that a tag started stands on the commit itself: its branch and its tag are there already. */
  const branch = await options.commands.capture(['git', 'symbolic-ref', '-q', 'HEAD']);
  if (branch.exitCode === 0) await pushStage(context, { repository, tags: [tag] });
  else await assertOriginMatchesRepository(context, repository);

  const directory = path.relative(options.root, folder);
  await githubReleaseStage(context, {
    repository,
    directory,
    title: message,
    notes: async () => options.notes ?? (await generatedNotes(context, product)),
  });
  await requireGithubReleaseHolds(context, { repository, directory });
  /* A product with tags of its own shares the repository, and the latest release there is another product. */
  await publishReleaseStage(context, {
    repository,
    latest: product.tagPrefix === undefined,
  });
  return { version, tag, notarizationChecked };
}
