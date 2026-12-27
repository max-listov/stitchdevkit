import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { type ProductDescription, ProductDescriptionSchema } from 'stitchkit/products';
import { z } from 'zod';
import { readBoundedRegularFile } from '../../../src/bounded-file.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
import { NodeCliUsageError } from '../node/release/cli-arguments.ts';
import { InstallableReleaseError } from './error.ts';
import {
  type ProductInstallerDeclaration,
  ProductInstallerDeclarationSchema,
} from './installer.ts';
import { InstallableReleaseDeclarationSchema } from './seal.ts';

const MAX_DOCUMENT_BYTES = 1024 * 1024;

export interface InstallableReleaseCli {
  readonly cwd: string;
  /** Where the keys and the credentials of a runner are. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export type CliOptions = Readonly<Record<string, string | number | boolean>>;

export function filePath(cwd: string, options: CliOptions, name: string): string {
  const value = options[name];
  if (typeof value !== 'string' || value === '')
    throw new NodeCliUsageError(`${name} is required`, null);
  return path.resolve(cwd, value);
}

/** What the module of a product exports: who it is, how it is installed and what its release holds. */
export async function readOwner(file: string): Promise<{
  readonly product: ProductDescription;
  readonly installer: ProductInstallerDeclaration | null;
  readonly release: unknown;
}> {
  // load-on-demand: the entry of the product is named on the command line.
  const module: unknown = await loadOnDemand(() => import(pathToFileURL(file).href));
  const { product, installer, release } = z
    .object({ product: z.unknown(), installer: z.unknown(), release: z.unknown() })
    .partial()
    .parse(module);
  const described = (
    installer === undefined
      ? ProductDescriptionSchema.transform((value) => ({
          product: value,
          installer: null,
        }))
      : ProductInstallerDeclarationSchema.transform((value) => ({
          product: value.product,
          installer: value,
        }))
  ).safeParse(installer ?? product);
  if (!described.success)
    throw new InstallableReleaseError(
      'installable-release-declaration-invalid',
      `${file} exports no ${installer === undefined ? 'product description' : 'installer that DevKit can write'}: ${z.prettifyError(described.error)}`,
    );
  return { ...described.data, release };
}

/** What the release holds: a JSON file the caller names, or the `release` the module exports. */
export async function readReleaseDeclaration(input: {
  readonly module: string;
  readonly exported: unknown;
  readonly file: string | null;
}) {
  if (input.file === null && input.exported === undefined)
    throw new NodeCliUsageError(
      `--release is required: ${input.module} exports no release`,
      null,
    );
  const declared = InstallableReleaseDeclarationSchema.safeParse(
    input.file === null
      ? input.exported
      : parseJsonOrNull(await readBoundedRegularFile(input.file, MAX_DOCUMENT_BYTES)),
  );
  if (!declared.success)
    throw new InstallableReleaseError(
      'installable-release-declaration-invalid',
      `${input.file ?? input.module}: ${z.prettifyError(declared.error)}`,
    );
  return declared.data;
}
