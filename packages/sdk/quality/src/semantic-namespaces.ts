import { type SemanticNode, semanticChildren, semanticNode } from './semantic-ast.ts';

function typeOnly(node: SemanticNode): boolean {
  if (node.type === 'TSTypeAliasDeclaration' || node.type === 'TSInterfaceDeclaration')
    return true;
  if (node.type === 'ExportNamedDeclaration') {
    return semanticNode(node.declaration)
      ? typeOnly(node.declaration)
      : node.exportKind === 'type';
  }
  return node.type === 'TSModuleDeclaration' && typeOnlyBody(node.body);
}

function typeOnlyBody(value: unknown): boolean {
  if (!semanticNode(value)) return false;
  if (value.type === 'TSModuleDeclaration') return typeOnly(value);
  return (
    value.type === 'TSModuleBlock' &&
    Array.isArray(value.body) &&
    value.body.every((member) => semanticNode(member) && typeOnly(member))
  );
}

/** Ambient context is inherited: a namespace nested in `declare global` has no own declare flag. */
export function runtimeNamespaces(
  program: SemanticNode,
  declarationFile = false,
): SemanticNode[] {
  const findings: SemanticNode[] = [];
  function visit(node: SemanticNode, ambient: boolean): void {
    const module = node.type === 'TSModuleDeclaration';
    const declared = ambient || node.declare === true || node.global === true;
    const namespace =
      module &&
      node.kind !== 'global' &&
      semanticNode(node.id) &&
      node.id.type === 'Identifier';
    if (namespace && (!declared || !typeOnlyBody(node.body))) findings.push(node);
    for (const child of semanticChildren(node)) visit(child, declared);
  }
  visit(program, declarationFile);
  return findings;
}
