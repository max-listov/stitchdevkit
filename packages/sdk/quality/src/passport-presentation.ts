import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { withAnchoredFilePath } from '../../src/anchored-path.ts';
import {
  type AllowedHardLinkCompanion,
  BoundedFileReadError,
  readBoundedRegularBytes,
} from '../../src/bounded-file.ts';
import {
  MAX_PROJECT_PRESENTATION_ASSET_BYTES,
  type ProjectPresentation,
  type ProjectPresentationAssetRefusal,
  type ProjectPresentationMediaType,
} from './passport-presentation-schema.ts';

/** A refusal of `presentation.asset`, by its reason. */
export class ProjectPresentationAssetError extends Error {
  constructor(
    readonly reason: ProjectPresentationAssetRefusal,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ProjectPresentationAssetError';
  }
}

function assertInside(root: string, target: string): void {
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new ProjectPresentationAssetError(
      'asset-outside-root',
      'presentation.asset resolves outside the repository root',
    );
  }
}

function assertRasterSignature(extension: string, bytes: Uint8Array): void {
  const ascii = (start: number, end: number) =>
    String.fromCharCode(...bytes.slice(start, end));
  const valid =
    (extension === '.png' &&
      bytes.length >= 8 &&
      bytes
        .slice(0, 8)
        .every((byte, index) => byte === [137, 80, 78, 71, 13, 10, 26, 10][index])) ||
    ((extension === '.jpg' || extension === '.jpeg') &&
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[2] === 0xff) ||
    (extension === '.webp' && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') ||
    (extension === '.avif' &&
      ascii(4, 8) === 'ftyp' &&
      ['avif', 'avis'].includes(ascii(8, 12)));
  if (!valid)
    throw new ProjectPresentationAssetError(
      'asset-content-mismatch',
      `presentation.asset content is not ${extension}`,
    );
}

/** The two namespace declarations an SVG needs to open as an image; they name no resource. */
const STANDARD_NAMESPACE = new Map([
  ['xmlns', 'http://www.w3.org/2000/svg'],
  ['xmlns:xlink', 'http://www.w3.org/1999/xlink'],
]);

/** The root start tag when every attribute in it is one quoted `name=value` pair. */
const ROOT_TAG = /^(\s*<svg)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)(\s*\/?>)/;
const ATTRIBUTE = /\s+([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/**
 * The document without the standard namespace declarations of its root tag. Only whole attributes
 * of the root tag are dropped: the same text inside an attribute value or deeper in the document
 * stays, so removing it cannot join what surrounds it into a fragment reference.
 */
function withoutRootNamespaces(source: string): string {
  const root = ROOT_TAG.exec(source);
  if (!root) return source;
  const [tag = '', open = '', attributes = '', close = ''] = root;
  const kept = [...attributes.matchAll(ATTRIBUTE)]
    .filter(
      ([, name = '', double, single]) =>
        STANDARD_NAMESPACE.get(name) !== (double ?? single),
    )
    .map(([attribute]) => attribute)
    .join('');
  return `${open}${kept}${close}${source.slice(tag.length)}`;
}

function assertStaticSvg(bytes: Uint8Array): void {
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const normalized = withoutRootNamespaces(source.toLowerCase());
  if (!/^\s*<svg(?:\s|>)/.test(normalized)) {
    throw new ProjectPresentationAssetError(
      'asset-content-mismatch',
      'presentation.asset content is not an SVG document',
    );
  }
  const active = [
    /<\s*(?:script|foreignobject|iframe|object|embed|audio|video|image|style)\b/,
    /<\?(?:xml-stylesheet)\b/,
    /<!\s*(?:doctype|entity)\b/,
    /\bon[a-z]+\s*=/,
    /\bstyle\s*=/,
    /\b(?:href|xlink:href)\s*=\s*["'](?!#)/,
    /\b(?:javascript|data|https?):/,
    /url\(\s*(?!["']?#)/,
  ];
  if (active.some((pattern) => pattern.test(normalized))) {
    throw new ProjectPresentationAssetError(
      'asset-content-mismatch',
      'presentation.asset SVG contains active or external content',
    );
  }
}

function assertAsset(input: { asset: string; bytes: Uint8Array; size: number }): void {
  if (input.size > MAX_PROJECT_PRESENTATION_ASSET_BYTES) {
    throw new ProjectPresentationAssetError(
      'asset-too-large',
      `presentation.asset exceeds ${MAX_PROJECT_PRESENTATION_ASSET_BYTES} bytes`,
    );
  }
  const extension = path.extname(input.asset);
  if (extension === '.svg') assertStaticSvg(input.bytes);
  else assertRasterSignature(extension, input.bytes);
}

const MEDIA_TYPE_OF_EXTENSION: ReadonlyMap<string, ProjectPresentationMediaType> =
  new Map([
    ['.avif', 'image/avif'],
    ['.jpeg', 'image/jpeg'],
    ['.jpg', 'image/jpeg'],
    ['.png', 'image/png'],
    ['.svg', 'image/svg+xml'],
    ['.webp', 'image/webp'],
  ]);

function mediaTypeOf(asset: string): ProjectPresentationMediaType {
  const mediaType = MEDIA_TYPE_OF_EXTENSION.get(path.extname(asset));
  if (mediaType === undefined)
    throw new ProjectPresentationAssetError(
      'asset-content-mismatch',
      `presentation.asset names no image extension: ${asset}`,
    );
  return mediaType;
}

/**
 * The bytes of `asset` under `root`, judged exactly as the passport check judges them: a real path
 * inside the root, a regular file, at most `MAX_PROJECT_PRESENTATION_ASSET_BYTES`, content that is
 * the image its extension says and, for SVG, static markup. One reader for the repository's gate
 * and for a node that serves the picture of a release it runs.
 */
export async function readProjectPresentationAsset(input: {
  root: string;
  asset: string;
  /**
   * A node serving release bytes holds the directory chain and refuses a file with a second name,
   * unless `allowedHardLinkCompanion` proves that the sole second link is its own build-workspace
   * copy inside the same deployment root.
   */
  singleLink?: boolean;
  allowedHardLinkCompanion?: Omit<AllowedHardLinkCompanion, 'primaryPath'>;
}): Promise<{ bytes: Uint8Array; mediaType: ProjectPresentationMediaType }> {
  const { asset } = input;
  const mediaType = mediaTypeOf(asset);
  const root = input.singleLink ? path.resolve(input.root) : await realpath(input.root);
  const target = await realpath(path.join(root, asset)).catch(() => {
    throw new ProjectPresentationAssetError(
      'asset-missing',
      `presentation.asset does not exist: ${asset}`,
    );
  });
  assertInside(root, target);
  if (target === root)
    throw new ProjectPresentationAssetError(
      'asset-not-a-file',
      `presentation.asset names the root directory: ${asset}`,
    );
  const allowedHardLinkCompanion =
    input.singleLink && input.allowedHardLinkCompanion !== undefined
      ? { ...input.allowedHardLinkCompanion, primaryPath: target }
      : undefined;
  const read = (file: string) =>
    readPresentationFile(file, asset, input.singleLink, allowedHardLinkCompanion);
  const bytes = input.singleLink
    ? await withAnchoredFilePath(root, path.relative(root, target), read)
    : await read(target);
  assertAsset({ asset, bytes, size: bytes.length });
  return { bytes, mediaType };
}

async function readPresentationFile(
  file: string,
  asset: string,
  singleLink?: boolean,
  allowedHardLinkCompanion?: AllowedHardLinkCompanion,
): Promise<Uint8Array> {
  return readBoundedRegularBytes(file, MAX_PROJECT_PRESENTATION_ASSET_BYTES, {
    ...(singleLink ? { singleLink } : {}),
    ...(allowedHardLinkCompanion ? { allowedHardLinkCompanion } : {}),
  }).catch((error: unknown) => {
    if (error instanceof BoundedFileReadError) {
      if (error.reason === 'too-large') {
        throw new ProjectPresentationAssetError(
          'asset-too-large',
          `presentation.asset exceeds ${MAX_PROJECT_PRESENTATION_ASSET_BYTES} bytes`,
          { cause: error },
        );
      }
      if (error.reason === 'hard-linked') {
        throw new ProjectPresentationAssetError(
          'hard-linked',
          `presentation.asset has an unexpected hard link: ${asset}`,
          { cause: error },
        );
      }
    }
    throw new ProjectPresentationAssetError(
      'asset-not-a-file',
      `presentation.asset changed or is not a regular file: ${asset}`,
      { cause: error },
    );
  });
}

export async function validateProjectPresentationAsset(input: {
  root: string;
  presentation?: ProjectPresentation;
}): Promise<void> {
  const asset = input.presentation?.asset;
  if (asset === undefined) return;
  await readProjectPresentationAsset({ root: input.root, asset });
}
