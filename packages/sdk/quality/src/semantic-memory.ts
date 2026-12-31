import path from 'node:path';
import { z } from 'zod';
import type { CheckMemory } from './check-memory.ts';
import type { StrictSignalsProfile } from './passport-rules-schema.ts';
import { findSemanticFindings, type SemanticFinding } from './semantic-policy.ts';
import { SEMANTIC_RULES, type SemanticRuleId } from './semantic-rule-registry.ts';
import { findWorkspaceModuleFindings } from './semantic-workspace-findings.ts';
import { digestOf } from './tree-files.ts';

const RULES = new Set<string>(SEMANTIC_RULES.map(({ id }) => id));
/** Findings as they are kept: the file from the root, because another checkout has another one. */
const KeptFindingsSchema: z.ZodType<SemanticFinding[]> = z.array(
  z.object({
    rule: z.custom<SemanticRuleId>((rule) => typeof rule === 'string' && RULES.has(rule)),
    severity: z.enum(['error', 'warning', 'unchecked']),
    file: z.string(),
    line: z.number(),
    snippet: z.string(),
    detail: z.string().optional(),
  }),
);

/** The findings of the scan, from the files that changed and from the memory of the others. */
export async function rememberedFindings(
  memory: CheckMemory,
  input: {
    root: string;
    files: readonly string[];
    strictSignals: StrictSignalsProfile | undefined;
  },
): Promise<SemanticFinding[]> {
  const { root, files, strictSignals } = input;
  const nameOf = (file: string) => path.relative(root, file);
  const contentOf = (file: string) => memory.tree.files.get(nameOf(file))?.content;
  const way = [
    JSON.stringify(strictSignals ?? null),
    /* A file is judged by the packages above it: their names, their commands and the kind of their modules. */
    digestOf(
      ...[...memory.tree.files].flatMap(([name, { content }]) =>
        path.basename(name) === 'package.json' ? [`${name} ${content}`] : [],
      ),
    ),
  ];
  const isClean = await memory.cleanFiles('semantic', way);
  const read = files.filter((file) => {
    const content = contentOf(file);
    return content === undefined || !isClean(nameOf(file), content);
  });
  const clean: [string, string][] = [];
  const own = findSemanticFindings(read, {
    root,
    ...(strictSignals === undefined ? {} : { strictSignals }),
    clean: (file) => {
      const content = contentOf(file);
      if (content !== undefined) clean.push([nameOf(file), content]);
    },
  });
  const everything = await memory.everything();
  const question = everything && [...everything, ...files.map(nameOf)];
  const before =
    question && (await memory.answer('workspace', question, KeptFindingsSchema));
  const across =
    before?.value.map((finding) => ({
      ...finding,
      file: path.join(root, finding.file),
    })) ?? (await findWorkspaceModuleFindings({ root, files }));
  if ((clean.length > 0 || before === null) && (await memory.isUnchanged('generated'))) {
    if (clean.length > 0) await memory.keepCleanFiles('semantic', way, clean);
    if (before === null && question !== null)
      await memory.keepAnswer(
        'workspace',
        question,
        across.map((finding) => ({ ...finding, file: nameOf(finding.file) })),
      );
  }
  return [...own, ...across];
}
