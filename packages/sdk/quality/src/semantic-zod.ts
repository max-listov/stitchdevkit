import {
  memberName,
  type SemanticNode,
  semanticChildren,
  semanticNode,
} from './semantic-ast.ts';
import { zodProvenance } from './zod-provenance.ts';

const REPLACEMENTS: Readonly<Record<string, string>> = {
  nativeEnum: 'z.enum()',
  cuid: 'z.cuid2()',
  merge: '.extend(extension.shape)',
  passthrough: '.loose() or z.looseObject()',
  safe: '.int()',
  finite: 'remove .finite()',
  removeDefault: '.unwrap()',
  removeCatch: '.unwrap()',
  isOptional: 'safe-parse undefined and read .success',
  isNullable: 'safe-parse null and read .success',
};
const STRING_FORMATS = new Set([
  'email',
  'url',
  'uuid',
  'jwt',
  'emoji',
  'guid',
  'nanoid',
  'cuid',
  'cuid2',
  'ulid',
  'base64',
  'base64url',
  'xid',
  'ksuid',
  'ipv4',
  'ipv6',
  'cidrv4',
  'cidrv6',
  'e164',
  'uuidv4',
  'uuidv6',
  'uuidv7',
  'datetime',
  'date',
  'time',
  'duration',
]);

/** The provenance resolver, rather than the method's spelling, determines whether this is Zod. */
export function legacyZodCalls(
  program: SemanticNode,
): Array<{ node: SemanticNode; detail: string }> {
  const resolve = zodProvenance(program);
  const findings: Array<{ node: SemanticNode; detail: string }> = [];
  function visit(node: SemanticNode): void {
    if (node.type === 'CallExpression' && semanticNode(node.callee)) {
      const callee = node.callee;
      const method = memberName(callee);
      const receiver = resolve(callee.object);
      let replacement: string | undefined;
      if (
        receiver?.kind === 'namespace' &&
        (method === 'nativeEnum' || method === 'cuid')
      ) {
        replacement = REPLACEMENTS[method];
      } else if (receiver?.kind === 'schema' && method) {
        replacement = REPLACEMENTS[method];
        if (receiver.name === 'string' && STRING_FORMATS.has(method)) {
          replacement =
            method === 'cuid'
              ? 'z.cuid2()'
              : ['datetime', 'date', 'time', 'duration'].includes(method)
                ? `z.iso.${method}()`
                : `z.${method}()`;
        }
      } else {
        const factory = resolve(callee);
        if (
          factory?.kind === 'factory' &&
          (factory.name === 'nativeEnum' || factory.name === 'cuid')
        )
          replacement = REPLACEMENTS[factory.name];
      }
      if (replacement) findings.push({ node, detail: `Use ${replacement} with Zod v4.` });
    }
    for (const child of semanticChildren(node)) visit(child);
  }
  visit(program);
  return findings;
}
