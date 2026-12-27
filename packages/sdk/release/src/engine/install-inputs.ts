import path from 'node:path';
import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';

/**
 * What of a file an install actually reads.
 *
 * A package manifest also carries the release's own identity — `version`, and
 * the `release` block a product unit declares — and both move on every release
 * by design. Hashing them made the key new every time: measured at three
 * applications on one node, not one prepare-cache hit and not one dependency
 * proof reuse in three weeks, because the calendar version changed and nothing
 * else did. An install does not resolve against its own root version, and a
 * workspace sibling's version that does matter is pinned in `bun.lock`, which is
 * hashed as bytes. Everything else in the manifest stays in the key.
 */
export function installRelevantBytes(file: string, bytes: Buffer): Buffer | string {
  if (path.basename(file) !== 'package.json') return bytes;
  const parsed = z
    .record(z.string(), z.unknown())
    .safeParse(parseJsonOrNull(bytes.toString('utf8')));
  if (!parsed.success) return bytes;
  const { version: _version, release: _release, ...install } = parsed.data;
  return canonicalJson(install);
}
