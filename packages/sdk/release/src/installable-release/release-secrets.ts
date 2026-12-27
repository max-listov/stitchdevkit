import { generateKeyPairSync } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { programFolders } from 'stitchkit/program';
import type { NotaryCredentials } from 'stitchkit/service-host/macos';
import { isMissing } from '../../../src/fs-presence.ts';
import { errnoCodeOf } from '../../../src/os-errno.ts';
import { InstallableReleaseError } from './error.ts';

/*
 * What only the publisher of a product has: the key of its releases and the account at Apple. A Mac
 * keeps them in `~/.config/<id>`, a runner in variables that begin with the id of the product. The
 * names follow from the id, so no product reads them by itself.
 */

/** Whose secrets, and where they are looked for. */
export interface ReleaseSecretsInput {
  /** The id of the product, such as `demo-tool`. */
  readonly id: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly home: string;
}

/** The variable of a product: `demo-tool` and `RELEASE` make `DEMO_TOOL_RELEASE`. */
export function productVariable(id: string, name: string): string {
  return `${id.toUpperCase().replaceAll('-', '_')}_${name}`;
}

/** The value of a variable of the product. An unset secret arrives on a runner as an empty text. */
function said({ id, environment }: ReleaseSecretsInput, name: string): string | null {
  return environment[productVariable(id, name)]?.trim() || null;
}

/** A file of the product among the settings of the account that publishes it. */
export const publisherFile = (
  { id, home }: Pick<ReleaseSecretsInput, 'id' | 'home'>,
  name: string,
) => path.join(programFolders({ name: id, kind: 'user', root: home }).config, name);

/** Where the private key of the releases is on a Mac of the publisher. */
function releaseKeyFile(input: ReleaseSecretsInput): string {
  return said(input, 'RELEASE_KEY') ?? publisherFile(input, 'release-signing.pem');
}

async function readIfThere(file: string): Promise<string | null> {
  try {
    return (await readFile(file, 'utf8')).trim() || null;
  } catch (cause) {
    if (isMissing(cause)) return null;
    throw cause;
  }
}

/**
 * The private keys that sign a release, PEM: `<ID>_RELEASE_SIGNING_KEY` and, while the key changes,
 * `<ID>_RELEASE_PREVIOUS_KEY`; without them the file. No key at all is refused with both places.
 */
export async function readReleaseKeys(
  input: ReleaseSecretsInput,
): Promise<readonly string[]> {
  const keys = ['RELEASE_SIGNING_KEY', 'RELEASE_PREVIOUS_KEY'].flatMap((name) => {
    const pem = said(input, name);
    return pem === null ? [] : [`${pem}\n`];
  });
  if (keys.length > 0) return keys;
  const file = releaseKeyFile(input);
  const pem = await readIfThere(file);
  if (pem === null)
    throw new InstallableReleaseError(
      'installable-release-key-missing',
      `there is no key of ${input.id}: ${productVariable(input.id, 'RELEASE_SIGNING_KEY')} is not set and ${file} is not there`,
    );
  return [`${pem}\n`];
}

/** Make the key of the releases, once: a file that is there is never replaced. Returns the public half. */
export async function createReleaseKey(
  input: ReleaseSecretsInput,
): Promise<{ readonly file: string; readonly publicKey: string }> {
  const file = releaseKeyFile(input);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    await writeFile(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), {
      mode: 0o600,
      flag: 'wx',
    });
  } catch (cause) {
    if (errnoCodeOf(cause) === 'EEXIST')
      throw new InstallableReleaseError(
        'installable-release-key-exists',
        `${file} is there already; a key of the releases is never replaced`,
      );
    throw cause;
  }
  return {
    file,
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

/**
 * How the publisher signs in to Apple's notary service, or `null` when nothing says it. An App Store
 * Connect key is `<ID>_NOTARY_KEY` (the path of the `.p8` file), `<ID>_NOTARY_KEY_ID` and, for the key
 * of a team, `<ID>_NOTARY_ISSUER`. A profile that `xcrun notarytool store-credentials` keeps in the
 * keychain is named by `<ID>_NOTARY_PROFILE` or by the file `~/.config/<id>/notary-profile`.
 */
export async function readNotaryCredentials(
  input: ReleaseSecretsInput,
): Promise<NotaryCredentials | null> {
  const [keyPath, keyId, issuer] = ['NOTARY_KEY', 'NOTARY_KEY_ID', 'NOTARY_ISSUER'].map(
    (name) => said(input, name),
  );
  if (keyPath && keyId) return { keyPath, keyId, ...(issuer ? { issuer } : {}) };
  if (keyPath || keyId || issuer)
    throw new InstallableReleaseError(
      'installable-release-notary-incomplete',
      `Apple needs ${productVariable(input.id, 'NOTARY_KEY')} and ${productVariable(input.id, 'NOTARY_KEY_ID')} together`,
    );
  const keychainProfile =
    said(input, 'NOTARY_PROFILE') ??
    (await readIfThere(publisherFile(input, 'notary-profile')));
  return keychainProfile === null ? null : { keychainProfile };
}
