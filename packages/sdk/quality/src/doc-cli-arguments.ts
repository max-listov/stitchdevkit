import { DocumentMediaError } from './document-media-error.ts';
import type { DocumentMediaDiskOptions } from './document-media-files.ts';

export const DOC_USAGE = [
  'Usage: devkit doc <check|status|id|order|attach> [options]',
  '  devkit doc check [paths...] [--documentation-roots <a,b>] [--public-prefix <prefix>] [--public-root <dir>] [--json]',
  '  devkit doc status [paths...] [--documentation-roots <a,b>] [--json]',
  '  devkit doc id [paths...] [--write] [--documentation-roots <a,b>] [--json]',
  '  devkit doc order [paths...] [--write] [--documentation-roots <a,b>] [--json]',
  '  devkit doc attach <document.md> <media-file...> [--caption <text>] [--compare] [--json]',
].join('\n');

export const CHECK_USAGE =
  'Usage: devkit doc check [paths...] [--documentation-roots <a,b>] [--public-prefix <prefix>] [--public-root <dir>] [--json]';

export const STATUS_USAGE =
  'Usage: devkit doc status [paths...] [--documentation-roots <a,b>] [--json]\nLists the research, decisions and architecture of a repository by status, and the documents that do not say theirs.';

export const ID_USAGE = [
  'Usage: devkit doc id [paths...] [--write] [--documentation-roots <a,b>] [--json]',
  '       devkit doc id --machine [--json]',
  'Gives every document, and every task that is not closed, the number it keeps for good. Without --write it only',
  'says which files have none. A closed task gets one when it is named. A file that has a number keeps it.',
  '--machine reads every repository of this machine: how many documents of each have none, and a number that',
  'stands in two of them.',
].join('\n');

export const ORDER_USAGE = [
  'Usage: devkit doc order [paths...] [--write] [--documentation-roots <a,b>] [--json]',
  'Puts title first in every header, description second and id last, in closed tasks too.',
  'Lines are moved and none is changed: `updated` and the journal stay as they are. Without --write it only says',
  'which headers are out of order, and ends with 1 when one is.',
].join('\n');

export const ATTACH_USAGE =
  'Usage: devkit doc attach <document.md> <media-file...> [--caption <text>] [--compare] [--json]';

export function parseDocCheckArgs(
  args: readonly string[],
  command: 'check' | 'status' | 'id' | 'order' = 'check',
): {
  readonly help: boolean;
  readonly json: boolean;
  readonly documentationRoots?: string[];
  readonly publicMedia?: DocumentMediaDiskOptions;
  readonly targets: string[];
} {
  let help = false;
  let json = false;
  let documentationRoots: string[] | undefined;
  let publicPrefix: string | undefined;
  let publicRoot: string | undefined;
  const targets: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === undefined) continue;
    if (token === '--help' || token === '-h') {
      help = true;
    } else if (token === '--json') {
      json = true;
    } else if (token === '--documentation-roots') {
      const value = args[index + 1];
      if (!value || value.startsWith('-')) {
        throw new DocumentMediaError(
          'document-check-invalid-arg',
          '--documentation-roots requires a comma-separated value',
        );
      }
      documentationRoots = value
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      index += 1;
    } else if (token === '--public-prefix') {
      const value = args[index + 1];
      if (!value || value.startsWith('-')) {
        throw new DocumentMediaError(
          'document-check-invalid-arg',
          '--public-prefix requires a path prefix (for example /img/)',
        );
      }
      publicPrefix = value;
      index += 1;
    } else if (token === '--public-root') {
      const value = args[index + 1];
      if (!value || value.startsWith('-')) {
        throw new DocumentMediaError(
          'document-check-invalid-arg',
          '--public-root requires a directory path',
        );
      }
      publicRoot = value;
      index += 1;
    } else if (token.startsWith('-')) {
      throw new DocumentMediaError(
        'document-check-unknown-option',
        `doc ${command} does not accept ${token}`,
      );
    } else {
      targets.push(token);
    }
  }

  const publicMedia: DocumentMediaDiskOptions | undefined =
    publicPrefix !== undefined || publicRoot !== undefined
      ? {
          ...(publicPrefix !== undefined ? { publicPrefix } : {}),
          ...(publicRoot !== undefined ? { publicRoot } : {}),
        }
      : undefined;

  return {
    help,
    json,
    ...(documentationRoots !== undefined ? { documentationRoots } : {}),
    ...(publicMedia !== undefined ? { publicMedia } : {}),
    targets,
  };
}

export function parseDocAttachArgs(args: readonly string[]): {
  readonly help: boolean;
  readonly json: boolean;
  readonly caption?: string;
  readonly compare: boolean;
  readonly positionals: string[];
} {
  let help = false;
  let json = false;
  let caption: string | undefined;
  let compare = false;
  const positionals: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === undefined) continue;
    if (token === '--help' || token === '-h') {
      help = true;
    } else if (token === '--json') {
      json = true;
    } else if (token === '--compare') {
      compare = true;
    } else if (token === '--caption') {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('-')) {
        throw new DocumentMediaError(
          'document-attach-invalid-arg',
          '--caption requires a text value',
        );
      }
      caption = value;
      index += 1;
    } else if (token.startsWith('-')) {
      throw new DocumentMediaError(
        'document-attach-unknown-option',
        `doc attach does not accept ${token}`,
      );
    } else {
      positionals.push(token);
    }
  }

  return {
    help,
    json,
    ...(caption !== undefined ? { caption } : {}),
    compare,
    positionals,
  };
}
