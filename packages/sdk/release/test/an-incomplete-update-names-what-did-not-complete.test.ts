import { expect, test } from 'bun:test';
import { gateAttestationNotice } from '../../src/consumer-update/gate-attestation-state.ts';
import type {
  ConsumerPassportMigration,
  ConsumerVocabularyDeclaration,
} from '../../src/consumer-update/passport-migration-record.ts';
import {
  actionRequiredDetail,
  alignmentNotice,
  incompleteUpdateDetail,
  passportNotice,
  withAlignmentNotice,
} from '../src/consumer-update/run-contract.ts';

/*
 * "Reported incomplete consumer checks" was all an operator got, and the same run repeated came
 * back green: the detail now names the follow-through command that failed and what it left.
 */
const result = (staleReferences: unknown[]) => ({ mode: 'applied', staleReferences });

test('an older worker that failed on stale references says so', () => {
  expect(incompleteUpdateDetail({ result: result([{}, {}]) })).toBe(
    'target applied the bound suite and reported 2 stale reference(s) to the replaced suite',
  );
});

test('a failed follow-through names its command and what did not run', () => {
  expect(
    incompleteUpdateDetail({
      result: result([]),
      followThrough: {
        status: 'failed',
        steps: [
          { command: 'bun run quality:plugins', exitCode: 0 },
          { command: 'bun run quality:evidence:update', exitCode: 2 },
        ],
        skipped: ['bun --no-install ./node_modules/.bin/devkit-verify .'],
      },
    }),
  ).toBe(
    'target applied the bound suite; `bun run quality:evidence:update` exited 2 and `bun --no-install ./node_modules/.bin/devkit-verify .` did not run: run bun run quality:evidence:update && bun --no-install ./node_modules/.bin/devkit-verify . in the consumer',
  );
});

/*
 * A consumer met `plugins … exited 1` and nothing else: the reason — a passport key the new suite
 * had removed — was in output nobody was shown. The command's own refusal leads the verdict now.
 */
test("a failed command's own refusal leads the verdict, its output follows and the command to run ends it", () => {
  const detail = incompleteUpdateDetail({
    result: result([]),
    followThrough: {
      status: 'failed',
      steps: [
        {
          command: 'bun run quality:plugins',
          exitCode: 1,
          outputTail:
            'reading .passport.json\nerror: .passport.json is not a repository declaration: rules.fieldOrder is removed\n    at parseWith\nerror: script "quality:plugins" exited with code 1',
        },
      ],
      skipped: ['bun run verify'],
    },
  });
  const lines = detail.split('\n');
  expect(lines[0]).toBe(
    '`bun run quality:plugins` exited 1: error: .passport.json is not a repository declaration: rules.fieldOrder is removed',
  );
  expect(lines[1]).toBe('its output ends:');
  expect(lines).toContain('  reading .passport.json');
  expect(lines.at(-1)).toBe(
    'target applied the bound suite; `bun run quality:plugins` exited 1 and `bun run verify` did not run: run bun run quality:plugins && bun run verify in the consumer',
  );
  /* A passport key the update removed before the command failed is said under the first line. */
  const withNotice = incompleteUpdateDetail(
    {
      result: result([]),
      followThrough: {
        status: 'failed',
        steps: [{ command: 'check', exitCode: 1, outputTail: 'error: x' }],
        skipped: [],
      },
    },
    '.passport.json: rules.fieldOrder removed, which the suite refuses (…)',
  ).split('\n');
  expect(withNotice[1]).toBe(
    '.passport.json: rules.fieldOrder removed, which the suite refuses (…)',
  );
  /* No line reads as a refusal: the last one stands for it. */
  expect(
    incompleteUpdateDetail({
      result: result([]),
      followThrough: {
        status: 'failed',
        steps: [{ command: 'check', exitCode: 2, outputTail: 'one\ntwo' }],
        skipped: [],
      },
    }).split('\n')[0],
  ).toBe('`check` exited 2: two');
});

test('a long output gives way from its front; the refusal and the command to run stay', () => {
  const outputTail = Array.from(
    { length: 20 },
    (_, index) => `${index} ${'z'.repeat(300)}`,
  )
    .concat('error: the refusal')
    .join('\n');
  const detail = incompleteUpdateDetail({
    result: result([]),
    followThrough: {
      status: 'failed',
      steps: [{ command: 'check', exitCode: 1, outputTail }],
      skipped: [],
    },
  });
  expect(detail.length).toBeLessThanOrEqual(4096);
  expect(detail.split('\n')[0]).toBe('`check` exited 1: error: the refusal');
  expect(detail).not.toContain('\n  0 z');
  expect(detail.endsWith('run check in the consumer')).toBe(true);
});

test('a passport key the update removes, or would remove under --align, is said in the verdict', () => {
  const passport: Omit<ConsumerPassportMigration, 'applied'> = {
    file: '.passport.json',
    removed: ['rules.fieldOrder'],
    note: 'rules.fieldOrder is removed: …; nothing here needs an entry of its own, so delete the key',
  };
  expect(passportNotice({ passport: { ...passport, applied: true } })).toBe(
    '; .passport.json: rules.fieldOrder removed, which the suite refuses (rules.fieldOrder is removed: …; nothing here needs an entry of its own, so delete the key)',
  );
  expect(
    withAlignmentNotice('verified target preview completed', {
      alignment: { applied: false, findings: [] },
      passport: { ...passport, applied: false },
    }),
  ).toBe(
    'verified target preview completed; .passport.json declares rules.fieldOrder, which the suite refuses and an update without --align will not apply over: add --align to the same command to have it removed',
  );
  /* The control: a passport the suite reads as written adds nothing. */
  expect(passportNotice({})).toBe('');
});

test('a vocabulary the update declares, would declare under --align, or leaves to the project is said in the verdict', () => {
  const owed: Omit<ConsumerVocabularyDeclaration, 'applied'> = {
    file: '.passport.json',
    declared: 'rules.vocabulary',
    readers: ['task-bodies'],
    vocabulary: 'ru',
    editable: true,
    ready: ['en', 'zh', 'ru'],
  };
  expect(passportNotice({ vocabulary: { ...owed, applied: true } })).toBe(
    '; .passport.json: rules.vocabulary "ru" declared, which the suite requires to read task bodies and which owns every label they carry',
  );
  expect(
    withAlignmentNotice('verified target preview completed', {
      alignment: { applied: false, findings: [] },
      vocabulary: { ...owed, applied: false },
    }),
  ).toBe(
    'verified target preview completed; .passport.json declares no rules.vocabulary, which the suite requires to read task bodies; every label they carry belongs to the ready vocabulary "ru", and an update without --align will not apply without it: add --align to the same command to have "rules": { "vocabulary": "ru" } written',
  );
  /* Labels of two vocabularies decide nothing: the command and the ready vocabularies are named. */
  const undecided = passportNotice({
    vocabulary: {
      ...owed,
      readers: ['task-bodies', 'epoch-journals'],
      vocabulary: null,
      editable: false,
      applied: false,
    },
  });
  expect(undecided).toContain('to read task bodies and epoch journals');
  expect(undecided).toContain('belong to no single ready vocabulary');
  expect(undecided).toContain(
    'declare "rules": { "vocabulary": "en" } or "rules": { "vocabulary": "zh" } or "rules": { "vocabulary": "ru" } in .passport.json',
  );
  expect(undecided).toContain('`devkit quality backlog --write`');
  /* Both migrations of one passport are said together, the removed key first. */
  expect(
    passportNotice({
      passport: { ...passportKey, applied: true },
      vocabulary: { ...owed, applied: true },
    }).split('; .passport.json'),
  ).toHaveLength(3);
});

const passportKey: Omit<ConsumerPassportMigration, 'applied'> = {
  file: '.passport.json',
  removed: ['rules.fieldOrder'],
  note: 'rules.fieldOrder is removed',
};

test('an update that leaves pins names each with its replacement and what to run after', () => {
  expect(
    actionRequiredDetail({
      result: {
        staleReferences: [
          {
            file: 'scripts/release/project-parity.test.ts',
            line: 34,
            name: 'fd6868ae',
            replacement: '30504fbc',
          },
          { file: 'project-config.ts', line: 9, name: 'stitchdevkit-0.204.2.tgz' },
        ],
        verification: {
          nextCommands: ['bun run quality:plugins', 'bun run devkit:verify'],
        },
      },
    }),
  ).toBe(
    [
      'target applied the bound suite; 2 pin(s) still name the replaced suite:',
      '  scripts/release/project-parity.test.ts:34 fd6868ae → 30504fbc',
      '  project-config.ts:9 stitchdevkit-0.204.2.tgz',
      'then: bun run quality:plugins && bun run devkit:verify',
    ].join('\n'),
  );
});

test('with many pins the list gives way and the commands to run still end the verdict', () => {
  const detail = actionRequiredDetail({
    result: {
      staleReferences: Array.from({ length: 200 }, (_, index) => ({
        file: `scripts/release/parity-${index}.test.ts`,
        line: index + 1,
        name: 'f'.repeat(64),
        replacement: 'e'.repeat(64),
      })),
      verification: {
        nextCommands: ['bun run quality:plugins', 'bun run devkit:verify'],
      },
    },
  });
  expect(detail.length).toBeLessThanOrEqual(4096);
  expect(detail).toContain('200 pin(s) still name the replaced suite');
  expect(detail).toMatch(/… and \d+ more/);
  expect(detail.endsWith('then: bun run quality:plugins && bun run devkit:verify')).toBe(
    true,
  );
});

/*
 * The rewrite of a project's own declarations is a flag of the command, so a preview without it
 * only reports and the update after it does the same. The verdict says so, instead of leaving
 * `applied: false` in the document to be read by someone who knows the flag exists.
 */
const findings = [{ name: 'dotenv' }, { name: 'dotenv' }, { name: 'zod' }];

test('a verdict says what happens to the declarations that differ from the pins, and what writes them', () => {
  expect(alignmentNotice({ applied: false, findings })).toBe(
    "; 3 manifest value(s) differ from the suite's pins and stay as declared (dotenv ×2, zod): add --align to the same command to have them written",
  );
  expect(alignmentNotice({ applied: true, findings })).toBe(
    "; 3 manifest value(s) aligned with the suite's pins (dotenv ×2, zod)",
  );
  /* The control: nothing differs, nothing is said. */
  expect(alignmentNotice({ applied: false, findings: [] })).toBe('');
  expect(
    withAlignmentNotice('verified target preview completed', {
      alignment: { applied: false, findings: [] },
    }),
  ).toBe('verified target preview completed');
});

test('the notice is one line under the first line of a list of pins, ahead of the part that gives way', () => {
  const pins = Array.from({ length: 400 }, (_, index) => ({
    file: `scripts/pin-${index}.test.ts`,
    line: index + 1,
    name: 'fd6868ae',
    replacement: '30504fbc',
  }));
  const detail = actionRequiredDetail(
    {
      result: {
        staleReferences: pins,
        verification: { nextCommands: ['bun run devkit:verify'] },
      },
    },
    'applied',
    alignmentNotice({ applied: false, findings }).slice(2),
  );
  const lines = detail.split('\n');
  expect(lines[1]).toContain('stay as declared (dotenv ×2, zod)');
  expect(detail.length).toBeLessThanOrEqual(4096);
  expect(lines.at(-1)).toBe('then: bun run devkit:verify');
});

test('a verdict that leaves the verification to the operator names the command that writes the attestation', () => {
  const stale =
    gateAttestationNotice({ path: '.devkit/gates.json', current: false }) ?? '';
  expect(stale).toContain('devkit verify');
  expect(
    actionRequiredDetail(
      {
        result: {
          staleReferences: [{ file: 'project-config.ts', line: 9, name: 'old.tgz' }],
          verification: { nextCommands: ['bun run devkit:verify'] },
        },
      },
      'applied',
      stale,
    ),
  ).toContain('devkit verify');
  /* The negative control: a current attestation, or none read, adds nothing. */
  expect(gateAttestationNotice({ path: '.devkit/gates.json', current: true })).toBeNull();
  expect(gateAttestationNotice(undefined)).toBeNull();
});
