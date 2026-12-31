import { resolve } from 'node:path';
import { gitQuery } from './git-query.ts';
import { findClientRightsByHand } from './semantic-client-rights.ts';
import { isProductSource, type SemanticFinding } from './semantic-policy.ts';
import { findShadowedContractTypes } from './semantic-shadowed-contract-types.ts';
import {
  findUnusedExports,
  type WorkspaceModuleFinding,
} from './semantic-unused-exports.ts';
import { WorkspaceModules } from './semantic-workspace-modules.ts';

/** The repository a scan runs in: Git's top level of `cwd`, or `cwd` itself outside a checkout. */
export async function repositoryRoot(cwd: string): Promise<string> {
  const top = await gitQuery(cwd, ['rev-parse', '--show-toplevel'], 64 * 1024);
  const text = top === null ? '' : new TextDecoder().decode(top).trim();
  return text.length > 0 ? text : resolve(cwd);
}

/**
 * The rules that judge a module by the rest of the repository (`unused-export`,
 * `shadowed-contract-type`, `client-rights-by-hand`), over the scanned files, read once for all.
 */
export async function findWorkspaceModuleFindings(input: {
  root: string;
  files: readonly string[];
}): Promise<SemanticFinding[]> {
  const workspace = await WorkspaceModules.read(resolve(input.root), input.files);
  /* Outside a checkout the rest of the repository is unknown, so nothing can be said unused. */
  if (workspace === null) return [];
  const unused = findUnusedExports(workspace, input.files);
  const shadowed = findShadowedContractTypes(workspace, input.files);
  const as =
    (rule: SemanticFinding['rule']) =>
    (finding: WorkspaceModuleFinding): SemanticFinding => ({
      rule,
      severity: 'error',
      ...finding,
    });
  return [
    ...unused.unused.map(as('unused-export')),
    ...unused.idleExemptions.map(as('unused-export')),
    ...shadowed.shadowed.map(as('shadowed-contract-type')),
    ...shadowed.idleExemptions.map(as('shadowed-contract-type')),
    ...findClientRightsByHand(workspace, input.files, isProductSource).map(
      as('client-rights-by-hand'),
    ),
  ];
}
