import path from 'node:path';

export interface NginxDirective {
  name: string;
  args: string[];
  children: NginxDirective[] | null;
  file: string;
}

interface NginxTree {
  directives: NginxDirective[];
  unresolved: string[];
}

interface NginxToken {
  value: string;
  start: number;
  end: number;
  separator: boolean;
}

function tokens(text: string): NginxToken[] {
  const result: NginxToken[] = [];
  let value = '';
  let start = 0;
  let quote: string | null = null;
  let escaped = false;
  let comment = false;
  let active = false;
  const flush = (end: number) => {
    if (active) result.push({ value, start, end, separator: false });
    value = '';
    active = false;
  };
  for (let index = 0; index < text.length; index++) {
    const character = text[index] ?? '';
    if (comment) {
      if (character === '\n') comment = false;
      continue;
    }
    if (escaped) {
      value += character;
      escaped = false;
      continue;
    }
    if (character === '\\') {
      if (!active) start = index;
      active = true;
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = null;
      else value += character;
      continue;
    }
    if (character === '"' || character === "'") {
      if (!active) start = index;
      active = true;
      quote = character;
    } else if (character === '#') {
      flush(index);
      comment = true;
    } else if (/\s/.test(character)) flush(index);
    else if (character === ';' || character === '{' || character === '}') {
      flush(index);
      result.push({ value: character, start: index, end: index + 1, separator: true });
    } else {
      if (!active) start = index;
      active = true;
      value += character;
    }
  }
  if (quote || escaped) throw new Error('unterminated nginx quote or escape');
  flush(text.length);
  return result;
}

interface NginxFileDirective {
  directive: NginxDirective;
  start: number;
  end: number;
  depth: number;
  arguments: Array<{ value: string; start: number; end: number }>;
}

function parseFile(
  text: string,
  file: string,
  record?: (value: NginxFileDirective) => void,
): NginxDirective[] {
  const stream = tokens(text);
  let cursor = 0;
  const parse = (nested: boolean, depth = 0): NginxDirective[] => {
    const result: NginxDirective[] = [];
    while (cursor < stream.length) {
      const initial = stream[cursor++];
      const name = initial?.value;
      if (initial?.separator && name === '}') {
        if (!nested) throw new Error('unexpected nginx closing brace');
        return result;
      }
      if (name === undefined || initial?.separator) {
        throw new Error('nginx directive name missing');
      }
      const args: string[] = [];
      const argumentsWithOffsets: NginxFileDirective['arguments'] = [];
      let terminated = false;
      while (cursor < stream.length) {
        const current = stream[cursor++];
        const token = current?.value;
        if (current?.separator && (token === ';' || token === '{')) {
          const directive = {
            name,
            args,
            file,
            children: token === '{' ? parse(true, depth + 1) : null,
          };
          result.push(directive);
          if (initial && current)
            record?.({
              directive,
              start: initial.start,
              end: stream[cursor - 1]?.end ?? current.end,
              depth,
              arguments: argumentsWithOffsets,
            });
          terminated = true;
          break;
        }
        if (!current || current.separator)
          throw new Error('unterminated nginx directive');
        args.push(current.value);
        argumentsWithOffsets.push(current);
      }
      if (!terminated) throw new Error('unterminated nginx directive');
    }
    if (nested) throw new Error('unclosed nginx block');
    return result;
  };
  return parse(false);
}

/** Uses the same grammar as observation; offsets allow reviewed edits that preserve unrelated bytes. */
export function nginxFileDirectives(text: string, file: string): NginxFileDirective[] {
  const result: NginxFileDirective[] = [];
  parseFile(text, file, (value) => result.push(value));
  return result.sort((left, right) => left.start - right.start);
}

function includeMatches(pattern: string, candidate: string): boolean {
  const expression = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^/]*');
  return new RegExp(`^${expression}$`).test(candidate);
}

/** The nginx -T sections are an include catalog, not a second concatenated tree. */
export function parseEffectiveNginxConfig(
  text: string,
  closure?: { file: string; contents: string },
): NginxTree {
  if (Buffer.byteLength(text) > 16 * 1024 * 1024) {
    throw new Error('effective nginx configuration exceeds 16 MiB');
  }
  const configText = text.replace(
    /^nginx: (?:the configuration file .* syntax is ok|configuration file .* test is successful)\r?\n?/gm,
    '',
  );
  const markers = [...configText.matchAll(/^# configuration file (.+):\r?$/gm)];
  const files = new Map<string, NginxDirective[]>();
  const unresolved: string[] = [];
  if (markers.length === 0) {
    files.set('<fragment>', parseFile(configText, '<fragment>'));
  } else {
    for (const [index, marker] of markers.entries()) {
      const file = marker[1];
      if (!file || marker.index === undefined)
        throw new Error('nginx section lacks file');
      const contents = configText.slice(
        marker.index + marker[0].length,
        markers[index + 1]?.index,
      );
      if (files.has(file)) throw new Error(`duplicate nginx -T section: ${file}`);
      files.set(file, parseFile(contents, file));
    }
  }
  const mainRoot = files.keys().next().value;
  if (closure) files.set(closure.file, parseFile(closure.contents, closure.file));
  const root = closure?.file ?? mainRoot;
  if (!root) return { directives: [], unresolved: ['configuration empty'] };
  const included = new Set<string>();
  let expansions = 0;
  const expand = (directives: NginxDirective[], ancestors: string[]): NginxDirective[] =>
    directives.flatMap((directive) => {
      if (++expansions > 100_000 || ancestors.length > 32) {
        throw new Error('nginx include expansion limit exceeded');
      }
      if (directive.name !== 'include') {
        return [
          {
            ...directive,
            children: directive.children ? expand(directive.children, ancestors) : null,
          },
        ];
      }
      const declared = directive.args[0];
      if (
        !declared ||
        directive.args.length !== 1 ||
        declared.includes('$') ||
        declared.includes('?') ||
        declared.includes('[')
      ) {
        unresolved.push(`unsupported include in ${directive.file}`);
        return [directive];
      }
      const pattern = path.isAbsolute(declared)
        ? declared
        : path.resolve(path.dirname(mainRoot ?? root), declared);
      const candidates = [...files.keys()]
        .filter((file) => includeMatches(pattern, file))
        .sort();
      if (candidates.length === 0) {
        // nginx accepts a mask with no matches. A fragment alone has no include
        // catalog, so only -T sections can establish an empty expansion.
        if (markers.length > 0 && declared.includes('*')) return [];
        unresolved.push(`unresolved include ${declared}`);
        return [directive];
      }
      return candidates.flatMap((file) => {
        if (ancestors.includes(file)) throw new Error(`recursive nginx include: ${file}`);
        included.add(file);
        return expand(files.get(file) ?? [], [...ancestors, file]);
      });
    });
  const directives = expand(files.get(root) ?? [], [root]);
  // Synthetic drivers may emit independent fragments rather than a complete -T tree.
  for (const [file, contents] of files) {
    if (!closure && file !== root && !included.has(file)) {
      unresolved.push(`unreferenced configuration section ${file}`);
      directives.push(...expand(contents, [file]));
    }
  }
  return { directives, unresolved };
}

export function nginxDescendants(
  directives: NginxDirective[],
  name: string,
): NginxDirective[] {
  return directives.flatMap((directive) => [
    ...(directive.name === name ? [directive] : []),
    ...(directive.children ? nginxDescendants(directive.children, name) : []),
  ]);
}
