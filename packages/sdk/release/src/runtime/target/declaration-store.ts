import { readdirSync, readFileSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import type { z } from 'zod';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import {
  BoundedStatFingerprintCache,
  regularFileFingerprint,
} from '../../host-apps/stat-fingerprint-cache.ts';

const MAX_DECLARATION_BYTES = 65_536;
const MAX_DECLARATIONS = 256;

/**
 * Declarations kept on the node, one file per declarer.
 *
 * Node data under the state root, outside the version of the node surface, so a
 * declaration survives its reinstall. Each file is named by a digest of its key,
 * so no key can reach outside the directory; a damaged file is refused on its own
 * rather than taking the others with it.
 */
export function createDeclarationStore<T>(input: {
  directory: string;
  schema: z.ZodType<T>;
  keyOf: (declaration: T) => string;
}) {
  const root = (stateRoot: string) => path.join(stateRoot, input.directory);
  const file = (stateRoot: string, key: string) =>
    path.join(root(stateRoot), `${sha256Hex(key).slice(0, 32)}.json`);
  const parsedCache = new BoundedStatFingerprintCache<T>(MAX_DECLARATIONS);
  return {
    root,
    file,
    async write(stateRoot: string, declaration: T): Promise<string> {
      const parsed = input.schema.parse(declaration);
      const target = file(stateRoot, input.keyOf(parsed));
      await mkdirExactMode(path.dirname(target), { recursive: true, mode: 0o755 });
      await writeFileAtomic(target, `${JSON.stringify(parsed, null, 2)}\n`, {
        mode: 0o644,
      });
      parsedCache.delete(target);
      return target;
    },
    async remove(
      stateRoot: string,
      key: string,
    ): Promise<{ file: string; removed: boolean }> {
      const target = file(stateRoot, key);
      try {
        await readFile(target);
      } catch {
        return { file: target, removed: false };
      }
      await rm(target, { force: true });
      parsedCache.delete(target);
      return { file: target, removed: true };
    },
    async read(stateRoot: string): Promise<{
      declarations: T[];
      refused: { file: string; reason: string }[];
    }> {
      let names: string[];
      try {
        names = readdirSync(root(stateRoot))
          .filter((name) => name.endsWith('.json'))
          .sort();
      } catch {
        return { declarations: [], refused: [] };
      }
      const declarations: T[] = [];
      const refused: { file: string; reason: string }[] = [];
      for (const name of names.slice(0, MAX_DECLARATIONS)) {
        const found = path.join(root(stateRoot), name);
        try {
          const fingerprint = await regularFileFingerprint(found, {
            maxBytes: MAX_DECLARATION_BYTES,
          });
          const cached = parsedCache.get(found, fingerprint);
          if (cached.hit) {
            declarations.push(cached.value);
            continue;
          }
          const raw = readFileSync(found);
          if (raw.byteLength > MAX_DECLARATION_BYTES)
            throw new Error('declaration-oversized');
          const declaration = input.schema.parse(JSON.parse(raw.toString('utf8')));
          if (file(stateRoot, input.keyOf(declaration)) !== found)
            throw new Error('declaration-file-does-not-match-its-repository');
          if (
            fingerprint !== null &&
            (await regularFileFingerprint(found, {
              maxBytes: MAX_DECLARATION_BYTES,
            })) === fingerprint
          ) {
            parsedCache.set(found, fingerprint, declaration);
          }
          declarations.push(declaration);
        } catch (error) {
          refused.push({
            file: found,
            reason: error instanceof Error ? error.message.slice(0, 256) : 'unreadable',
          });
        }
      }
      return { declarations, refused };
    },
  };
}
