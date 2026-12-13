import { constants, writeSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { kernelFlock } from '../../../src/kernel-flock.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { type SitePage, SitePageSchema } from './contract.ts';
import { SiteRefusal } from './scope.ts';

const Header = z.strictObject({
  schema: z.literal('site-checkpoint/v1'),
  run: Sha256HexSchema,
});
const RecordSchema = z.strictObject({ page: SitePageSchema, digest: Sha256HexSchema });

export interface SiteCheckpoint {
  file: string;
  resume: boolean;
}

interface Progress {
  finished: Map<string, SitePage>;
  record: (page: SitePage) => void;
}

function complete(page: SitePage): boolean {
  const { status, metrics, hops } = page;
  return (
    status !== null &&
    hops[0]?.url === page.url &&
    hops.at(-1)?.status === status &&
    metrics.wireBytes !== null &&
    metrics.htmlBytes !== null &&
    metrics.ttfbMs !== null
  );
}

function restore(text: string, run: string, urls: ReadonlyMap<string, string>) {
  const [first, ...lines] = text.split('\n');
  const header = Header.safeParse(parseJsonOrNull(first ?? ''));
  if (!header.success || lines.pop() !== '') throw new SiteRefusal('checkpoint-invalid');
  if (header.data.run !== run) throw new SiteRefusal('checkpoint-mismatch');
  const finished = new Map<string, SitePage>();
  for (const line of lines) {
    const row = RecordSchema.safeParse(parseJsonOrNull(line));
    if (!row.success) throw new SiteRefusal('checkpoint-invalid');
    const { page, digest } = row.data;
    if (
      !urls.has(page.url) ||
      finished.has(page.url) ||
      !complete(page) ||
      digest !== canonicalDigest({ run, page })
    )
      throw new SiteRefusal('checkpoint-invalid');
    finished.set(page.url, page);
  }
  return finished;
}

/** One descriptor holds the writer lock. Appending a complete line never rewrites older observations. */
export async function withSiteCheckpoint<T>(
  checkpoint: SiteCheckpoint | undefined,
  run: string,
  urls: ReadonlyMap<string, string>,
  visit: (progress: Progress) => Promise<T>,
): Promise<T> {
  if (!checkpoint) return visit({ finished: new Map(), record: () => {} });
  const { file, resume } = checkpoint;
  if (!resume) {
    await writeFileAtomic(
      file,
      `${JSON.stringify({ schema: 'site-checkpoint/v1', run })}\n`,
      {
        mode: 0o600,
        replace: false,
      },
    );
  }
  const handle = await open(
    file,
    constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      (info.mode & 0o777) !== 0o600 ||
      info.size > 512 * 1024 * 1024
    )
      throw new SiteRefusal('checkpoint-invalid');
    if (!(await kernelFlock()).tryLock(handle.fd, 'exclusive'))
      throw new SiteRefusal('checkpoint-busy');
    const finished = restore(await handle.readFile('utf8'), run, urls);
    return await visit({
      finished,
      record(page) {
        if (!complete(page)) return;
        const line = `${JSON.stringify({ page, digest: canonicalDigest({ run, page }) })}\n`;
        if (writeSync(handle.fd, line) !== Buffer.byteLength(line))
          throw new SiteRefusal('checkpoint-write-failed');
      },
    });
  } finally {
    await handle.close();
  }
}
