import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { runFiniteCommand } from '../../../../src/command.ts';
import type { RuntimeThirdParty } from '../../contract/runtime-attribution.ts';
import { hostOutputText, RUNTIME_HOST_OUTPUT_MAX_BYTES } from '../logs/host-output.ts';

/**
 * Whose software a launchd job runs, when it is neither the OS's nor this fleet's.
 *
 * Asked only of a job the platform check left without evidence, and answered
 * from what cannot be written by naming: the code signature of the application
 * bundle the program lies in, or the Homebrew keg the program resolves into. A
 * label, a plist name or a directory called `Applications` is not evidence — a
 * script can be put anywhere and called anything.
 */
export type MacosThirdParty = (
  program: string,
  signal?: AbortSignal,
) => Promise<RuntimeThirdParty | null>;

/* The outermost application bundle on the path: an agent nested in its app is the app's. */
function outermostBundle(program: string): string | null {
  const match = /^(\/(?:[^/]+\/)*?[^/]+\.app)(?:\/|$)/.exec(program);
  return match?.[1] ?? null;
}

/**
 * The signing team and the name it was issued to, from `codesign -dv`.
 *
 * Only a Developer ID certificate names a vendor: it is issued to the company
 * that ships the software outside the App Store, and its common name is that
 * company. An ad-hoc or unsigned bundle names nobody, and neither does an Apple
 * signature on an App Store download, whose vendor it does not say.
 */
export function parseCodeSignature(
  output: string,
): { vendor: string; teamId: string; identifier: string } | null {
  const field = (name: string) =>
    new RegExp(`^${name}=(.+)$`, 'm').exec(output)?.[1]?.trim();
  const authority = field('Authority');
  const teamId = field('TeamIdentifier');
  const identifier = field('Identifier');
  const issued = /^Developer ID Application: (.+) \(([A-Z0-9]{10})\)$/.exec(
    authority ?? '',
  );
  if (!issued?.[1] || !teamId || !identifier || issued[2] !== teamId) return null;
  return { vendor: issued[1], teamId, identifier };
}

export function createMacosThirdParty(input: {
  command: typeof runFiniteCommand;
  codesign?: string;
}): MacosThirdParty {
  /*
   * A signature is read once per bundle and version: every listing asks about the
   * same few agents, and the bundle's `Info.plist` changes when the app updates.
   */
  const signatures = new Map<
    string,
    { stamp: number; signature: ReturnType<typeof parseCodeSignature> }
  >();
  const signatureOf = async (bundle: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    let stamp: number;
    // tolerates: a bundle whose Info.plist cannot be read; it has no signature evidence (null).
    try {
      stamp = (await stat(path.join(bundle, 'Contents/Info.plist'))).mtimeMs;
    } catch {
      return null;
    }
    const known = signatures.get(bundle);
    if (known?.stamp === stamp) return known.signature;
    let signature: ReturnType<typeof parseCodeSignature> = null;
    try {
      const shown = await input.command({
        argv: [input.codesign ?? '/usr/bin/codesign', '-dv', '--verbose=2', bundle],
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
      /* codesign writes its display to stderr. */
      if (shown.exitCode === 0)
        signature = parseCodeSignature(hostOutputText(shown, 'stderr'));
    } catch {
      signal.throwIfAborted();
      signature = null;
    }
    signatures.set(bundle, { stamp, signature });
    return signature;
  };
  /*
   * Without a caller's lifetime there is nothing to cancel: codesign keeps its own
   * ten-second bound above, and a display that ran out of it is remembered as no
   * signature. A default deadline here fired at the same instant as that bound and
   * turned the remembered answer into an error thrown on every read.
   */
  return async (program, signal = new AbortController().signal) => {
    const bundle = outermostBundle(program);
    if (bundle !== null) {
      const signature = await signatureOf(bundle, signal);
      return signature
        ? {
            evidence: 'macos-signed-bundle',
            vendor: signature.vendor,
            product: signature.identifier,
            path: bundle,
            teamId: signature.teamId,
            declaredBy: null,
          }
        : null;
    }
    return homebrewFormula(program);
  };
}

/**
 * The formula whose keg a program resolves into, with the receipt Homebrew
 * writes when it installs one.
 *
 * `homebrew.mxcl.postgresql@18` runs `/opt/homebrew/opt/postgresql@18/bin/…`,
 * a link into `Cellar/postgresql@18/<version>/`; the receipt beside the keg is
 * what Homebrew itself reads to know the keg is its own.
 */
export async function homebrewFormula(
  program: string,
): Promise<RuntimeThirdParty | null> {
  let resolved: string;
  // tolerates: a program that cannot be resolved; it has no Homebrew evidence (null).
  try {
    resolved = await realpath(program);
  } catch {
    return null;
  }
  const keg = /^(\/.+)\/Cellar\/([^/]+)\/([^/]+)\//.exec(resolved);
  if (!keg?.[1] || !keg[2] || !keg[3]) return null;
  const kegRoot = path.join(keg[1], 'Cellar', keg[2], keg[3]);
  // tolerates: a keg without a readable install receipt; it is not claimed as a Homebrew formula (null).
  try {
    if (!(await stat(path.join(kegRoot, 'INSTALL_RECEIPT.json'))).isFile()) return null;
  } catch {
    return null;
  }
  return {
    evidence: 'homebrew-formula',
    vendor: 'Homebrew',
    product: keg[2],
    path: kegRoot,
    teamId: null,
    declaredBy: null,
  };
}
