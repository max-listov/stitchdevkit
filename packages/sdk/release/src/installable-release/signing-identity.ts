import { randomBytes } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  createDefaultMacosCommandRunner,
  findDeveloperIds,
  type MacosCommandRunner,
  SECURITY_PATH,
} from 'stitchkit/service-host/macos';
import { InstallableReleaseError } from './error.ts';

export interface RunnerIdentityOptions {
  /** `RUNNER_TEMP` of the job; the certificate is read from `APPLE_CERTIFICATE` and its password. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly runner?: MacosCommandRunner;
}

function required(options: RunnerIdentityOptions, name: string): string {
  const value = options.environment[name]?.trim();
  if (value) return value;
  throw new InstallableReleaseError(
    'installable-release-identity-missing',
    `${name} is not set; this step is for a Mac of a workflow, a Mac of a person has its identity in the login keychain`,
  );
}

const places = (options: RunnerIdentityOptions) => {
  const folder = required(options, 'RUNNER_TEMP');
  return {
    keychain: path.join(folder, 'release.keychain-db'),
    certificate: path.join(folder, 'certificate.p12'),
    notaryKey: path.join(folder, 'notary.p8'),
  };
};

/**
 * Put the Developer ID identity into a keychain of its own on a Mac of a workflow, and the key for
 * Apple's notary service into `$RUNNER_TEMP/notary.p8` when `APPLE_NOTARY_KEY` holds one. Everything
 * after it signs as on a Mac of a person. `forgetSigningIdentity` takes both away.
 */
export async function importSigningIdentity(
  options: RunnerIdentityOptions,
): Promise<{ readonly identity: string; readonly notaryKey: string | null }> {
  const runner = options.runner ?? createDefaultMacosCommandRunner();
  const { keychain, certificate, notaryKey } = places(options);
  const encoded = required(options, 'APPLE_CERTIFICATE');
  const opens = required(options, 'APPLE_CERTIFICATE_PASSWORD');
  const password = randomBytes(24).toString('hex');
  const security = async (what: string, args: readonly string[]) => {
    const { exitCode, stderr } = await runner.runCommand(SECURITY_PATH, args);
    /* The arguments hold passwords, so the refusal names the step alone. */
    if (exitCode !== 0)
      throw new InstallableReleaseError(
        'installable-release-identity-missing',
        `the keychain of the runner refused to ${what}: ${stderr.trim()}`,
      );
  };
  try {
    await writeFile(certificate, Buffer.from(encoded, 'base64'), { mode: 0o600 });
    await security('be made', ['create-keychain', '-p', password, keychain]);
    await security('stay open', ['set-keychain-settings', '-lut', '7200', keychain]);
    await security('open', ['unlock-keychain', '-p', password, keychain]);
    await security('take the certificate', [
      ...['import', certificate, '-k', keychain, '-P', opens],
      ...['-T', '/usr/bin/codesign'],
    ]);
    /* Without this list codesign would open a window and wait. */
    await security('let codesign use the key', [
      ...['set-key-partition-list', '-S', 'apple-tool:,apple:'],
      ...['-s', '-k', password, keychain],
    ]);
    await security('be searched', [
      ...['list-keychains', '-d', 'user', '-s', keychain, 'login.keychain-db'],
    ]);
  } finally {
    await rm(certificate, { force: true });
  }
  const [identity] = await findDeveloperIds({ keychain, runner });
  if (identity === undefined)
    throw new InstallableReleaseError(
      'installable-release-identity-missing',
      'the certificate has no valid Developer ID Application identity',
    );
  const key = options.environment.APPLE_NOTARY_KEY?.trim();
  if (key) await writeFile(notaryKey, `${key}\n`, { mode: 0o600 });
  return { identity: identity.commonName, notaryKey: key ? notaryKey : null };
}

/** Take the identity and the key of the notary service away again; what is not there is no failure. */
export async function forgetSigningIdentity(
  options: RunnerIdentityOptions,
): Promise<void> {
  const { keychain, certificate, notaryKey } = places(options);
  const runner = options.runner ?? createDefaultMacosCommandRunner();
  await runner.runCommand(SECURITY_PATH, ['delete-keychain', keychain]);
  await Promise.all(
    [keychain, certificate, notaryKey].map((file) => rm(file, { force: true })),
  );
}
