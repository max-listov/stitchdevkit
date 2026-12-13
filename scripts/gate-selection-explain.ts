#!/usr/bin/env bun
import path from 'node:path';
import {
  describeGateSelection,
  type GateSelection,
  type GateSelectionRules,
  resolveGateSelection,
} from './gate-selection.ts';
import { REPOSITORY_GATE_SELECTION_RULES } from './gate-selection-rules.ts';

/**
 * Why a gate run of this checkout would run what it runs, without running it: the selection the
 * gate prints before its stages (`→ gate selection: …`), its base, and what would make it whole.
 *
 * `bun scripts/gate-selection-explain.ts` prints it for an operator, `--json` for a program. The
 * gate decides by the same function (`resolveGateSelection`) and writes the same selection to the
 * file its stages read, so this is that decision, asked ahead.
 */
interface GateSelectionExplanation {
  readonly selection: GateSelection;
  /** What the change is counted from, or `null` for a whole run. */
  readonly base: Extract<GateSelection, { mode: 'selective' }>['source'] | null;
  readonly changed: number | null;
  readonly selected: number | null;
  readonly total: number | null;
  /** What would make this run whole instead. */
  readonly wholeIf: readonly string[];
}

export function explainGateSelection(
  selection: GateSelection,
  rules: GateSelectionRules,
): GateSelectionExplanation {
  const wholeIf = [
    'DEVKIT_GATE_SELECTION=full',
    `a change to the gate machinery since the base (${rules.machinery.join(', ')} and what they import under ${rules.machineryRoots.join(', ')})`,
    `${rules.versioned.join(', ')} changing in more than their version`,
    'a changed file no test imports or names (a document excepted)',
    'a release (DEVKIT_GATE_SELECTION=release) of a new minor version, or no release tag to compare with',
    "a recorded last whole green run that is another checkout's, of a format this version does not read, or unreadable",
  ];
  if (selection.mode === 'full')
    return { selection, base: null, changed: null, selected: null, total: null, wholeIf };
  return {
    selection,
    base: selection.source,
    changed: selection.changed.length,
    selected: selection.suite.length,
    total: selection.total,
    wholeIf,
  };
}

export function renderGateSelectionExplanation(
  explanation: GateSelectionExplanation,
): string {
  const { selection } = explanation;
  const lines = [describeGateSelection(selection)];
  if (selection.mode === 'selective') {
    const { source } = selection;
    lines.push(
      source.kind === 'release-tag'
        ? `  base: the release tag ${source.tag}`
        : `  base: the last whole green run, recorded ${source.recordedAt} (${source.receiptPath})`,
      `  changed since the base: ${selection.changed.length} file(s)`,
      `  selected: ${selection.suite.length} of ${selection.total} test files`,
    );
  }
  lines.push('  whole if:', ...explanation.wholeIf.map((reason) => `    - ${reason}`));
  return lines.join('\n');
}

if (import.meta.main) {
  /* The checkout this script belongs to, as `bun run gates` judges it. */
  const root = path.resolve(import.meta.dir, '..');
  const selection = await resolveGateSelection({
    root,
    rules: REPOSITORY_GATE_SELECTION_RULES,
  });
  const explanation = explainGateSelection(selection, REPOSITORY_GATE_SELECTION_RULES);
  console.log(
    Bun.argv.includes('--json')
      ? JSON.stringify(explanation, null, 2)
      : renderGateSelectionExplanation(explanation),
  );
}
