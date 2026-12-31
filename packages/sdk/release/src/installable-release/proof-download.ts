import path from 'node:path';
import { PRODUCT_INSTALLER_EXIT } from 'stitchkit/products';
import type { Proof } from './proof-bench.ts';
import { Broken, expectRefusal } from './proof-expectations.ts';
import type { ProofRelease } from './proof-home.ts';
import { environmentWithPrograms } from './proof-programs.ts';

const { unverified } = PRODUCT_INSTALLER_EXIT;

/**
 * A curl whose every address answers 404. The real one ends with 22 under `--fail`. The curl 8.14.1 of
 * macOS 27.3 forgets that when `--retry` is given too: it ends with 0, writes no file, and the refusal
 * is seen in `http_code` alone.
 */
const refusingCurl = (exitCode: 0 | 22) => `#!/bin/sh
echo asked >>"$0.asked"
before=''
for word in "$@"; do
  case "$before" in
    --write-out | -w | -[!-]*w) printf '%s' "$word" | sed 's/%{http_code}/404/g; s/%{response_code}/404/g' ;;
  esac
  before=$word
done
echo 'curl: (22) The requested URL returned error: 404' >&2
exit ${exitCode}
`;

/** Nobody has signed in, whatever account this computer has. */
const SIGNED_OUT_GH = `#!/bin/sh
echo 'To get started with GitHub CLI, please run:  gh auth login' >&2
exit 4
`;

/**
 * A release the web does not give, asked for without a folder. The refusal and its reason are the same
 * whether curl tells of it with its exit code or only in the answer: an installer that trusts the code
 * goes on without the file and blames the signature.
 */
export async function refusedDownload(
  proof: Proof,
  newer: ProofRelease,
): Promise<string> {
  const reasons: string[] = [];
  for (const exitCode of [22, 0] as const) {
    const programs = path.join(proof.root, `curl-ends-with-${exitCode}`);
    const home = await proof.home(
      await environmentWithPrograms(
        programs,
        { curl: refusingCurl(exitCode), gh: SIGNED_OUT_GH },
        proof.environment,
      ),
    );
    const run = await home.install(newer, { download: true });
    if (!(await Bun.file(path.join(programs, 'curl.asked')).exists()))
      return 'not judged: without --from the installer does not ask curl for the release';
    reasons.push(
      await expectRefusal(
        home,
        run,
        [unverified],
        null,
        `a release answered with 404 by a curl that ends with ${exitCode}`,
      ),
    );
  }
  const [told, forgotten] = reasons;
  if (told !== forgotten)
    throw new Broken(
      `a curl that ends with 0 after a 404 is believed: the reason is "${forgotten}", and "${told}" when curl ends with 22; judge the answer by http_code`,
    );
  return told ?? '';
}
