import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { ignoreMissing } from '../../../../src/fs-presence.ts';
import { deploymentRouteGroupId } from '../route/domain-policy.ts';
import type { NginxFragmentDriver, NodeRouteLock } from '../route/driver.ts';

const CHALLENGE_PATH = '/.well-known/acme-challenge';

function challengeFragment(input: {
  readonly domains: readonly string[];
  readonly bindAddress: string;
  readonly root: string;
}): string {
  return `# stitchdevkit address check — generated, removed once the certificate is there
server {
    listen ${input.bindAddress}:80;
    server_name ${input.domains.join(' ')};
    location ^~ ${CHALLENGE_PATH}/ { root ${input.root}; default_type text/plain; }
    location / { return 404; }
}
`;
}

/**
 * Answer the challenges of the names while `action` runs, and leave nginx as it was whatever its end.
 *
 * A name without a certificate has no server yet, and its real one cannot be written before the
 * certificate is there. This one answers for these names on port 80 and serves nothing else. The lock is
 * held for each change of nginx and not in between: a certificate takes a minute, and the releases of
 * the neighbours do not wait for it.
 */
export async function withChallengeServer<T>(
  input: {
    readonly domains: readonly string[];
    readonly bindAddress: string;
    readonly includeRoot: string;
    readonly root: string;
    readonly driver: NginxFragmentDriver;
    readonly lock: NodeRouteLock;
  },
  action: () => Promise<T>,
): Promise<T> {
  const { driver, lock } = input;
  const file = path.join(
    input.includeRoot,
    `00-address-check-${deploymentRouteGroupId(input.domains)}.conf`,
  );
  const remove = () =>
    lock(async () => {
      await driver.removeFragment(file);
      const verdict = await driver.test();
      if (!verdict.ok) throw new Error(`site-address-nginx-broken: ${verdict.message}`);
      await driver.reload();
    });
  await lock(async () => {
    await driver.writeFragment(file, challengeFragment(input));
    const verdict = await driver.test();
    if (verdict.ok) return driver.reload();
    await driver.removeFragment(file);
    throw new Error(`site-address-nginx-refused: ${verdict.message}`);
  });
  try {
    return await action();
  } finally {
    await remove();
  }
}

/** What a name answers with: our own word, somebody else's page, or nothing at all. */
export type NameAnswer =
  | { readonly domain: string; readonly status: 'this-node' }
  | {
      readonly domain: string;
      readonly status: 'elsewhere' | 'unanswered';
      readonly detail: string;
    };

export type ReadPage = (url: string) => Promise<{ status: number; text: string }>;

/**
 * Ask each name for a word only this node knows. It is what the certificate authority will do, so it
 * answers for the DNS record, the firewall and an address translated on the way at once.
 */
export async function askNames(input: {
  readonly domains: readonly string[];
  readonly root: string;
  readonly read: ReadPage;
}): Promise<NameAnswer[]> {
  const directory = path.join(input.root, CHALLENGE_PATH);
  await mkdirExactMode(directory, { mode: 0o755, recursive: true });
  const token = `devkit-${randomUUID()}`;
  const file = path.join(directory, token);
  await writeFileAtomic(file, token, { mode: 0o644 });
  const asked = `${CHALLENGE_PATH}/${token}`;
  try {
    return await Promise.all(
      input.domains.map(async (domain): Promise<NameAnswer> => {
        try {
          const page = await input.read(`http://${domain}${asked}`);
          return page.text.trim() === token
            ? { domain, status: 'this-node' }
            : {
                domain,
                status: 'elsewhere',
                detail: `another server answers, with HTTP ${page.status}`,
              };
        } catch (error) {
          return {
            domain,
            status: 'unanswered',
            detail: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
  } finally {
    await unlink(file).catch(ignoreMissing('the word of the address check'));
  }
}
