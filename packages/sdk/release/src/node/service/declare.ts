import path from 'node:path';
import type { ServiceDeclaration } from '@stitchwire/client/contracts';
import { writeFileAtomic } from 'stitchkit/files';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';

/**
 * Write the descriptor and the declaration that binds it, then list it.
 *
 * One function for the installer's path and the operator's command, because two
 * writers of the same pair of files is two chances to write them in a different
 * order — and the order is load-bearing: the node's wire agent refuses a
 * binding whose descriptor names another service, so a declaration listed
 * before its descriptor exists is a refusal on the next reload.
 */
export async function publishNodeServiceDeclaration(input: {
  descriptor: unknown;
  descriptorPath: string;
  /** Built by `wireDeclarationFile`, the one function that knows the document's shape. */
  declaration: ServiceDeclaration;
  declarationPath: string;
  register: (declarationPath: string) => Promise<{ status: 'listed' | 'already-listed' }>;
  /**
   * How a document reaches disk, when the caller already owns that answer.
   *
   * The installer fsyncs the directory it writes into and this command does not
   * need to; what neither may own is the order, which is why it lives here.
   */
  writeJson?: (target: string, value: unknown) => Promise<void>;
}): Promise<{
  service: string;
  path: string;
  sha256: string;
  callers: number;
  listing: 'listed' | 'already-listed';
}> {
  const writeJson = input.writeJson ?? writeRootOwnedJson;
  await writeJson(input.descriptorPath, input.descriptor);
  const body = `${JSON.stringify(input.declaration, null, 2)}\n`;
  await writeJson(input.declarationPath, input.declaration);
  const registration = await input.register(input.declarationPath);
  return {
    service: input.declaration.binding.service,
    path: input.declarationPath,
    sha256: sha256Hex(body),
    callers: input.declaration.callers.length,
    listing: registration.status,
  };
}

async function writeRootOwnedJson(target: string, value: unknown): Promise<void> {
  await mkdirExactMode(path.dirname(target), { mode: 0o755, recursive: true });
  await writeFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 });
}
