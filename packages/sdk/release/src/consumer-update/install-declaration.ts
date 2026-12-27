import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type ConsumerInstallDeclaration,
  ConsumerInstallDeclarationSchema,
} from '../../../src/consumer-update/install.ts';

/**
 * Reads the ownership declaration of a first adoption. The file is the operator's
 * word about what the consumer owns, so an unreadable or malformed one stops the
 * update before any launch exists instead of being treated as "no declaration".
 */
export async function readConsumerInstallDeclaration(
  file: string,
): Promise<ConsumerInstallDeclaration> {
  const resolved = path.resolve(file);
  let text: string;
  try {
    text = await readFile(resolved, 'utf8');
  } catch (cause) {
    throw new Error(`consumer-update-install-declaration-unreadable: ${resolved}`, {
      cause,
    });
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (cause) {
    throw new Error(`consumer-update-install-declaration-not-json: ${resolved}`, {
      cause,
    });
  }
  return ConsumerInstallDeclarationSchema.parse(json);
}
