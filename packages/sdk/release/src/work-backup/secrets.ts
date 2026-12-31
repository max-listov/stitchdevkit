/** Folders whose whole content is keys. */
const SECRET_FOLDERS = new Set(['.ssh', '.gnupg', '.secrets', '_secrets', '_tls']);

const SECRET_NAMES: readonly (readonly [RegExp, string])[] = [
  [
    /^\.env(?:$|\.(?!(?:example|sample|template|schema|defaults)$))/,
    'an environment file',
  ],
  [
    /\.(?:pem|key|agekey|p12|p8|pfx|jks|keystore|kdbx|mobileprovision|provisionprofile|gpg|ovpn)$/,
    'a key by its extension',
  ],
  [/^id_(?:rsa|ed25519|ecdsa|dsa)$/, 'a private SSH key'],
  [/^key\.txt$/, 'a key file'],
  [
    /^(?:secrets\.(?:json|ya?ml|toml|env|txt)|secrets_gen\.h|credentials\.json|\.devices\.json|\.ir_codes\.json|\.npmrc|\.netrc)$/,
    'a file of credentials',
  ],
  [/\.token(?:$|\.(?:json|txt)$)/, 'a token'],
];

/**
 * Why a file is a secret by its name alone, or `null`. It is asked before the file is opened: a secret is never
 * read, copied or hashed, and the copy names it instead. Keys have a place of their own, and a copy that also held
 * them would make its one key open everything.
 */
export function secretByName(relative: string): string | null {
  const parts = relative.toLowerCase().split('/');
  const folder = parts.slice(0, -1).find((part) => SECRET_FOLDERS.has(part));
  if (folder !== undefined) return `in ${folder}, a folder of keys`;
  const name = parts.at(-1) ?? '';
  return SECRET_NAMES.find(([pattern]) => pattern.test(name))?.[1] ?? null;
}

export const isSecretFolder = (name: string): boolean =>
  SECRET_FOLDERS.has(name.toLowerCase());
