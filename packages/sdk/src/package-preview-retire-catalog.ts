import path from 'node:path';
import { applyEdits, modify, parse } from 'jsonc-parser';
import { readBoundedRegularFileOrNull } from './bounded-file.ts';
import { bunCatalogEntry } from './bun-catalog.ts';
import { MANIFEST_MAX_BYTES, relativePosix } from './consumer-manifest-discovery.ts';
import {
  detectIndent,
  detectNewline,
  readNestedObject,
} from './consumer-update/manifest-edit.ts';
import { assertConsumerPath } from './consumer-update/paths.ts';
import { writeProjectFile } from './project-file.ts';

/** One catalog entry a retire moves: the boundary's root manifest, where in it, and the range it holds and takes. */
export interface CatalogMove {
  file: string;
  propertyPath: readonly string[];
  from: string;
  to: string;
}

const SINGLE_VERSION_RANGE =
  /^(\^|~|=)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/u;

/**
 * The range a catalog entry takes for `version`, in the form it had: `^0.146.0` becomes `^0.147.0`,
 * an exact version stays exact. A range that names no single version is refused, because keeping it
 * would let the install choose another version than the one asked for, and rewriting it would guess;
 * a version below the one the entry names is refused as a downgrade.
 */
export function nextCatalogRange(input: {
  current: string;
  version: string;
  where: string;
}): string {
  const single = SINGLE_VERSION_RANGE.exec(input.current.trim());
  if (single === null) {
    throw new Error(
      `package-preview-retire-catalog-range: ${input.where} is "${input.current}", which names no single version to move to ${input.version}; write the version into the catalog and retire again`,
    );
  }
  const named = single[2] ?? '';
  if (Bun.semver.order(input.version, named) < 0) {
    throw new Error(
      `package-preview-retire-downgrade: ${input.where} names ${named}, above ${input.version}`,
    );
  }
  return `${single[1] ?? ''}${input.version}`;
}

/**
 * Where the catalog spec `spec` of `name` takes its version in the manifest `catalogFile` (the root
 * of the install boundary that declares it), and what that entry becomes for `version`. An entry
 * the catalog does not hold is refused: the declarations would resolve to nothing.
 */
export async function planCatalogMove(input: {
  root: string;
  catalogFile: string;
  name: string;
  spec: string;
  version: string;
}): Promise<CatalogMove> {
  const rel = relativePosix(input.root, input.catalogFile);
  await assertConsumerPath(input.root, input.catalogFile, 'consumer manifest');
  const text = await readBoundedRegularFileOrNull(input.catalogFile, MANIFEST_MAX_BYTES);
  const entry =
    text === null ? null : bunCatalogEntry(parse(text), input.name, input.spec);
  if (entry === null) {
    throw new Error(
      `package-preview-retire-catalog-missing: ${input.spec} names no catalog entry for ${input.name} in ${rel}; the declarations it would return to resolve to nothing`,
    );
  }
  return {
    file: input.catalogFile,
    propertyPath: entry.path,
    from: entry.value,
    to: nextCatalogRange({
      current: entry.value,
      version: input.version,
      where: `${rel} ${entry.path.join('.')}`,
    }),
  };
}

/**
 * Write the entry's new range into the manifest, keeping the rest of its text as it was. An entry
 * that no longer holds the range the plan read was changed by someone else and is refused.
 */
export async function applyCatalogMove(move: CatalogMove): Promise<void> {
  const text = await readBoundedRegularFileOrNull(move.file, MANIFEST_MAX_BYTES);
  const now =
    text === null
      ? undefined
      : readNestedObject(parse(text), move.propertyPath.slice(0, -1))?.[
          move.propertyPath.at(-1) ?? ''
        ];
  if (text === null || now !== move.from) {
    throw new Error(
      `package-preview-retire-catalog-moved: ${path.basename(move.file)} ${move.propertyPath.join('.')} no longer holds "${move.from}"`,
    );
  }
  if (move.to === move.from) return;
  const indent = detectIndent(text);
  const edits = modify(text, [...move.propertyPath], move.to, {
    formattingOptions: {
      insertSpaces: !indent.startsWith('\t'),
      tabSize: indent.startsWith('\t') ? 1 : indent.length,
      eol: detectNewline(text),
    },
  });
  await writeProjectFile(move.file, applyEdits(text, edits));
}
