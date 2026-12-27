import path from 'node:path';
import {
  CODESIGN_PATH,
  createDefaultMacosCommandRunner,
  type MacosCommandRunner,
  type NotaryCredentials,
  notarizeMacosApp,
} from 'stitchkit/service-host/macos';
import { InstallableReleaseError } from './error.ts';
import { publisherFile, readNotaryCredentials } from './release-secrets.ts';

export interface NotarizeReleaseOptions {
  /** The id of the product: it names the variables and the files of the credentials. */
  readonly id: string;
  /** Signed programs, apps and disk images. Apple looks at each by itself, all at the same time. */
  readonly paths: readonly string[];
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly runner?: MacosCommandRunner;
}

/** The credentials, or a refusal: a release for everybody never goes on without Apple. */
async function requireNotary(
  options: NotarizeReleaseOptions,
): Promise<NotaryCredentials> {
  const credentials = await readNotaryCredentials(options);
  if (credentials === null)
    throw new InstallableReleaseError(
      'installable-release-notary-missing',
      `nothing says how ${options.id} signs in to Apple; keep a profile with xcrun notarytool store-credentials and write its name into ${publisherFile(options, 'notary-profile')}`,
    );
  return credentials;
}

/**
 * Let Apple check what was signed, and wait for the answer. Without credentials it refuses: a build for
 * one's own machines does not call this at all.
 */
export async function notarizeRelease(options: NotarizeReleaseOptions): Promise<void> {
  const credentials = await requireNotary(options);
  await Promise.all(
    options.paths.map((file) =>
      notarizeMacosApp({
        path: path.resolve(file),
        credentials,
        ...(options.runner === undefined ? {} : { runner: options.runner }),
      }),
    ),
  );
}

/** Refuse a Mac program that Apple has not notarized. It asks `codesign`, so it runs on a Mac. */
export async function requireNotarized(
  files: readonly string[],
  runner: MacosCommandRunner = createDefaultMacosCommandRunner(),
): Promise<void> {
  await Promise.all(
    files.map(async (file) => {
      const { exitCode, stderr } = await runner.runCommand(CODESIGN_PATH, [
        '--verify',
        '--strict',
        '--check-notarization',
        '-R=notarized',
        file,
      ]);
      if (exitCode !== 0)
        throw new InstallableReleaseError(
          'installable-release-not-notarized',
          `Apple has not notarized ${path.basename(file)}: ${stderr.trim()}`,
        );
    }),
  );
}
