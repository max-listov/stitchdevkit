/**
 * StitchDevKit as a product: what an application that installs products has to know about it. Data
 * alone, with no import at all, so a settings screen carries it as well as an installer does.
 */

/** The key every public release is signed with; the `install.sh` of a release holds the same one. */
export const RELEASE_KEY_ID = 'stitchdevkit-release-2026-ed25519';

/** Its public half, as SPKI PEM. */
export const RELEASE_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEAOVrFh/nmG6zF3h77cA9CNVjP3Y96frJxSjaG4L5qd4w=',
  '-----END PUBLIC KEY-----',
  '',
].join('\n');

/**
 * The description of the family's release contract (`stitch-release/1`). While the key is being
 * changed both keys are named here, and a release signed with either one is accepted.
 */
export const product = {
  id: 'stitchdevkit',
  label: 'StitchDevKit',
  repository: 'max-listov/stitchdevkit',
  command: 'devkit',
  publicKeys: { [RELEASE_KEY_ID]: RELEASE_PUBLIC_KEY_PEM },
};
