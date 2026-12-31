import { z } from 'zod';
import {
  formatDocumentIdFinding,
  giveDocumentIds,
  inspectDocumentIds,
} from './document-id.ts';
import {
  DocumentIdFindingSchema,
  DocumentIdsReportSchema,
} from './document-id-schema.ts';
import { repositoriesOfMachine } from './project/machine.ts';

/** `devkit doc id --machine --json`: how far the numbers of every repository here are, and those that repeat. */
export const MachineDocumentIdsSchema = z.strictObject({
  schema: z.literal('machine-document-ids/v1'),
  repositories: z.array(
    z.strictObject({
      repository: z.string(),
      dir: z.string(),
      /** Documents and tasks that are not closed without a number. */
      without: z.number().int().nonnegative(),
      known: z.number().int().nonnegative(),
      closed: z.number().int().nonnegative(),
      passedOver: z.number().int().nonnegative(),
      /** Why it gets none, or `null`. */
      refused: z.string().nullable(),
      /** Its documents never carry a number, so none is missing. */
      isForbidden: z.boolean(),
    }),
  ),
  /** The file is named as `owner/repository:path`. */
  findings: z.array(DocumentIdFindingSchema),
});

/**
 * The numbers of every repository of this machine, read and never written. A repository with several checkouts is
 * read in one: the same document in two of them is no second document.
 */
export async function machineDocumentIdLines(
  cwd: string,
  json: boolean,
): Promise<{ lines: string[]; wrong: boolean }> {
  const found = [...(await repositoriesOfMachine([cwd]))]
    .flatMap(([name, [root]]) => (root === undefined ? [] : [{ name, root }]))
    .sort((left, right) => left.name.localeCompare(right.name));
  if (found.length === 0)
    throw new Error(
      'machine-repositories-unknown: no repository is found on this machine; `devkit projects` says why',
    );
  const repositories = await Promise.all(
    found.map(async ({ name, root }) => {
      const report = await giveDocumentIds({ root, write: false });
      return {
        repository: name,
        dir: root,
        without: report.given.length,
        known: report.known,
        closed: report.closed,
        passedOver: report.passedOver.length,
        refused: report.refused,
        isForbidden: report.isForbidden,
      };
    }),
  );
  const findings = await inspectDocumentIds(found);
  const wrong = findings.length > 0;
  if (json)
    return {
      lines: [
        JSON.stringify(
          MachineDocumentIdsSchema.parse({
            schema: 'machine-document-ids/v1',
            repositories,
            findings,
          }),
          null,
          2,
        ),
      ],
      wrong,
    };
  return {
    lines: [
      ...repositories.map(
        ({ repository, without, known, closed, passedOver, refused, isForbidden }) =>
          isForbidden
            ? `${repository}: no private working repository, its documents carry no number`
            : `${repository}: ${without} without a number, ${known} with one, ${closed} closed without, ${passedOver} cannot carry one${refused === null ? '' : `; not yet: ${refused}`}`,
      ),
      ...findings.map((finding) => `❌ ${formatDocumentIdFinding(finding)}`),
    ],
    wrong,
  };
}

/** What `devkit doc id` prints, and whether a number that is there is wrong. */
export async function documentIdLines(
  input: Parameters<typeof giveDocumentIds>[0],
  json: boolean,
): Promise<{ lines: string[]; wrong: boolean }> {
  const report = await giveDocumentIds(input);
  const wrong = report.findings.length > 0 || (input.write && report.refused !== null);
  if (json)
    return {
      lines: [JSON.stringify(DocumentIdsReportSchema.parse(report), null, 2)],
      wrong,
    };
  const { given, known, closed, passedOver, findings, refused, written } = report;
  const named = findings.map((finding) => `❌ ${formatDocumentIdFinding(finding)}`);
  if (report.isForbidden)
    return { lines: [`No number is given: ${refused}`, ...named], wrong };
  const lines = [
    ...given.map(({ file, id }) => (written ? `  ${id}  ${file}` : `  ${file}`)),
    `${given.length} document(s) ${written ? 'got a number' : 'have no number'}, ${known} had one`,
  ];
  if (refused !== null) lines.push(`Nothing was written: ${refused}`);
  else if (!written && given.length > 0)
    lines.push('Nothing was written: --write gives them');
  if (closed > 0)
    lines.push(`${closed} closed task(s) have none: one gets it when it is named here`);
  if (passedOver.length > 0)
    lines.push(
      `${passedOver.length} file(s) cannot carry one:`,
      ...passedOver.map(({ file, reason }) => `  ${file}: ${reason}`),
    );
  lines.push(...named);
  return { lines, wrong };
}
