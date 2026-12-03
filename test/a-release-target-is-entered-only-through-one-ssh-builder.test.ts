import { describe, expect, test } from 'bun:test';
import {
  isArrayLiteralExpression,
  isArrowFunction,
  isCallExpression,
  isFunctionExpression,
  isIdentifier,
  isNoSubstitutionTemplateLiteral,
  isObjectLiteralExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isShorthandPropertyAssignment,
  isSpreadElement,
  isStringLiteral,
  isTemplateExpression,
  isVariableDeclaration,
  type Node,
  type SourceFile,
} from 'typescript/unstable/ast';
import { type Finding, scanFixture, scanRepository } from './fixtures/syntax-scan.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const temp = temporaryRoots();

/*
 * DevKit enters every host it reaches over ssh — a release target, the node an epoch command
 * asks, the signed store a node updates from — through one builder,
 * `packages/sdk/release/src/transports/target-ssh.ts`. It is the only place that knows the
 * options: agent, X11 and credential forwarding refused, every port forwarding and the tun
 * device cleared, DevKit's own connection master under a private control path, and the target's
 * agent policy. An `ssh`, `scp`, `sftp` or `rsync` remote shell started anywhere else carries none
 * of them, and the machine's `~/.ssh/config` decides instead — `ForwardAgent yes` there hands the
 * agent to the host, and an operator's multiplexed master is joined with whatever it was opened
 * with.
 *
 * DevKit's own tools enter hosts the same way: a development build delivered to a node over ssh
 * (`scripts/dev-delivery`) is no less a session on somebody's machine.
 *
 * The guard reads the syntax tree of every package source and script (tests and their fixtures
 * aside: their stand-ins are not OpenSSH) and refuses, outside the builder, these shapes:
 *
 * - an executable (`command:`, `executable:`, `file:`) that names ssh, scp or sftp;
 * - an argv element that names one of them or the ssh host (`config.project.sshHost` as the first
 *   argument was the shape of all thirty-one launches before the builder), the executable as a
 *   literal (`'ssh'`, `'/usr/bin/ssh'`), or shell text that runs one (`['bash', '-c', 'ssh …']`);
 * - the first argument of `spawn`, `spawnSync`, `exec`, `execSync`, `execFile`, `execFileSync`
 *   or `fork` when it names one of them or is such shell text;
 * - a name bound in the same file to any of these values (`const client = executables.ssh`), read
 *   in those places as the value itself;
 * - rsync's remote shell: `--rsh`, `RSYNC_RSH`, or `-e` in an argv that names rsync;
 * - git's ssh: `GIT_SSH`, `GIT_SSH_COMMAND`, `core.sshCommand`, as a literal or a property name.
 *
 * It reads one file at a time and only values written in these places: a value that arrives
 * through a parameter, a destructured binding or another module is judged where it is written,
 * not where it is used. A call that goes through the builder reads its fields
 * (`remote.command`, `remote.args`), which name nothing of the kind.
 */

const BUILDER = 'packages/sdk/release/src/transports/target-ssh.ts';
/** Every TypeScript source that ships or runs as a tool: package sources and repository scripts. */
const SOURCES = /^(?:packages\/[^/]+(?:\/[^/]+)*\/src\/.+|scripts\/.+)\.ts$/u;
const TESTS = /(?:^|\/)(?:test|tests|fixtures)\/|\.test\.ts$/u;
/** A word of an identifier: `sshHost` is `ssh` and `Host`, `previousSha` holds no `ssh`. */
const IDENTIFIER_WORDS = /[A-Z]?[a-z0-9]+|[A-Z]+(?![a-z])/gu;
const SSH_WORDS = ['ssh', 'scp', 'sftp'];
const SSH_EXECUTABLE = /^(?:.*\/)?(?:ssh|scp|sftp)$/u;
/** Shell text that runs one of them: at the start, after a separator, `$(` or `exec`. */
const SSH_IN_SHELL = /(?:^|[;&|(`\n]|\bexec)\s*(?:[^\s'"]*\/)?(?:ssh|scp|sftp)(?=\s|$)/u;
const RSH = /^(?:--rsh(?:=.*)?|RSYNC_RSH)$/u;
/** rsync's `-e <command>`, alone, at the end of a bundle (`-ave`) or with its value (`-essh`). */
const RSYNC_E = /^-(?:[A-Za-z]*e|e.+)$/u;
const GIT_SSH = /^(?:GIT_SSH(?:_COMMAND|_VARIANT)?|core\.sshCommand)(?:=.*)?$/u;
const SPAWNERS = new Set([
  'spawn',
  'spawnSync',
  'exec',
  'execSync',
  'execFile',
  'execFileSync',
  'fork',
]);

const lineOf = (sourceFile: SourceFile, node: Node): number =>
  sourceFile.text.slice(0, node.getStart(sourceFile)).split('\n').length;

/** The literal text of a string or template, a substitution read as `${}`; `null` for anything else. */
function literalText(node: Node): string | null {
  if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (isTemplateExpression(node))
    return [
      node.head.text,
      ...node.templateSpans.map((span) => `\${}${span.literal.text}`),
    ].join('');
  return null;
}

const wordsOf = (name: string): string[] =>
  (name.match(IDENTIFIER_WORDS) ?? []).map((word) => word.toLowerCase());

/**
 * Whether a value starts ssh, scp or sftp or names the host: an identifier with one of them as a
 * word or bound to such a value, the executable as a literal, or shell text that runs one, read
 * through the operators and templates that compose a value. A call, an object or a function is a
 * value of its own and is judged where its own argv is.
 */
function namesSsh(
  node: Node,
  sourceFile: SourceFile,
  aliases: ReadonlySet<string>,
): boolean {
  if (isIdentifier(node)) {
    const name = node.getText(sourceFile);
    return aliases.has(name) || wordsOf(name).some((word) => SSH_WORDS.includes(word));
  }
  const text = isTemplateExpression(node) ? null : literalText(node);
  if (text !== null) return SSH_EXECUTABLE.test(text) || SSH_IN_SHELL.test(text);
  if (
    isCallExpression(node) ||
    isObjectLiteralExpression(node) ||
    isArrowFunction(node) ||
    isFunctionExpression(node)
  )
    return false;
  if (isTemplateExpression(node) && SSH_IN_SHELL.test(literalText(node) ?? ''))
    return true;
  let found = false;
  node.forEachChild((child) => {
    if (!found && namesSsh(child, sourceFile, aliases)) found = true;
    return undefined;
  });
  return found;
}

/** Names this file binds to an ssh value, followed through one binding after another. */
function sshAliases(sourceFile: SourceFile): Set<string> {
  const aliases = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    const visit = (node: Node): undefined => {
      if (
        isVariableDeclaration(node) &&
        isIdentifier(node.name) &&
        node.initializer &&
        !aliases.has(node.name.text) &&
        namesSsh(node.initializer, sourceFile, aliases)
      ) {
        aliases.add(node.name.text);
        grew = true;
      }
      node.forEachChild(visit);
      return undefined;
    };
    visit(sourceFile);
  }
  return aliases;
}

const calleeName = (node: Node): string | null =>
  isIdentifier(node)
    ? node.text
    : isPropertyAccessExpression(node)
      ? node.name.getText()
      : null;

const namesRsync = (node: Node, sourceFile: SourceFile): boolean =>
  isIdentifier(node)
    ? wordsOf(node.getText(sourceFile)).includes('rsync')
    : /^(?:.*\/)?rsync$/u.test(literalText(node) ?? '');

function inspect(file: string, sourceFile: SourceFile): Finding[] {
  const findings: Finding[] = [];
  const aliases = sshAliases(sourceFile);
  const names = (node: Node) => namesSsh(node, sourceFile, aliases);
  const found = (node: Node, reason: string) =>
    findings.push({ file, line: lineOf(sourceFile, node), reason });
  const rsyncShell = (elements: readonly Node[]) => {
    for (const element of elements)
      if (RSYNC_E.test(literalText(element) ?? ''))
        found(
          element,
          `an rsync remote shell written by hand; take it from ${BUILDER} (targetRsh)`,
        );
  };
  const visit = (node: Node): undefined => {
    if (
      isPropertyAssignment(node) &&
      ['command', 'executable', 'file'].includes(node.name.getText(sourceFile)) &&
      names(node.initializer)
    )
      found(
        node,
        `an ssh, scp or sftp executable started by hand; build it with ${BUILDER}`,
      );
    if (isArrayLiteralExpression(node)) {
      const elements = node.elements.map((element) =>
        isSpreadElement(element) ? element.expression : element,
      );
      for (const element of elements)
        if (names(element))
          found(
            element,
            `an argv names ssh, scp, sftp or the ssh host by hand; build it with ${BUILDER}`,
          );
      if (elements.some((element) => namesRsync(element, sourceFile)))
        rsyncShell(elements);
    }
    /* `{ command: rsync, args: [...] }`: the executable and its argv are two properties. */
    if (isObjectLiteralExpression(node)) {
      const property = (name: string) =>
        node.properties.find(
          (entry) =>
            isPropertyAssignment(entry) && entry.name.getText(sourceFile) === name,
        );
      const executable = property('command') ?? property('executable');
      const args = property('args');
      if (
        executable &&
        isPropertyAssignment(executable) &&
        namesRsync(executable.initializer, sourceFile) &&
        args &&
        isPropertyAssignment(args) &&
        isArrayLiteralExpression(args.initializer)
      )
        rsyncShell(
          args.initializer.elements.map((element) =>
            isSpreadElement(element) ? element.expression : element,
          ),
        );
    }
    if (isCallExpression(node)) {
      const callee = calleeName(node.expression);
      const first = node.arguments[0];
      /* An argv given as an array is judged element by element above. */
      if (
        callee !== null &&
        SPAWNERS.has(callee) &&
        first &&
        !isArrayLiteralExpression(first) &&
        names(first)
      )
        found(
          node,
          `${callee} starts ssh, scp or sftp by hand; build it with ${BUILDER}`,
        );
    }
    const text = literalText(node);
    if (text !== null && RSH.test(text))
      found(
        node,
        `an rsync remote shell written by hand; take it from ${BUILDER} (targetRsh)`,
      );
    if (text !== null && GIT_SSH.test(text))
      found(node, `git's ssh set by hand; it enters a host without ${BUILDER}`);
    if (
      (isPropertyAssignment(node) || isShorthandPropertyAssignment(node)) &&
      GIT_SSH.test(node.name.getText(sourceFile).replace(/^['"]|['"]$/gu, ''))
    )
      found(node, `git's ssh set by hand; it enters a host without ${BUILDER}`);
    node.forEachChild(visit);
    return undefined;
  };
  visit(sourceFile);
  return findings;
}

describe('a release target is entered only through one ssh builder', () => {
  test('the package sources and scripts start ssh, scp and rsync --rsh only through the builder', async () => {
    const { findings, scanned } = await scanRepository(
      (relative) =>
        SOURCES.test(relative) && !TESTS.test(relative) && relative !== BUILDER,
      inspect,
    );
    /* The scan read the places that enter a host; a scope that matched nothing would pass. */
    for (const file of [
      'packages/sdk/release/src/transports/portable-transport.ts',
      'packages/sdk/release/src/transports/artifact-delivery.ts',
      'packages/sdk/release/src/epochs/remote.ts',
      'packages/sdk/release/src/node/update/source-ssh.ts',
      'scripts/dev-delivery/ssh-node.ts',
      'scripts/status-run.ts',
    ])
      expect(scanned.has(file)).toBe(true);
    expect(
      findings.map((entry) => `${entry.file}:${entry.line}: ${entry.reason}`),
    ).toEqual([]);
  }, 120_000);

  test('negative control: each way of starting ssh by hand is found, with its line', async () => {
    /* Each line of the fixture with the number of findings it must give. */
    const lines: [string, number][] = [
      ['declare function runStageCommand(spec: object): unknown;', 0],
      ['declare function runFiniteCommand(spec: object): unknown;', 0],
      ['declare function spawn(file: string, args: string[]): unknown;', 0],
      ['declare function execFileSync(file: string, args: string[]): unknown;', 0],
      ['declare const Bun: { spawn(argv: string[]): unknown };', 0],
      ['declare const config: { project: { sshHost: string } };', 0],
      [
        'declare const input: { ssh: string; executables: { ssh: string; bash: string } };',
        0,
      ],
      ["runStageCommand({ command: input.ssh ?? 'ssh', args: ['true'] });", 1],
      ["runFiniteCommand({ argv: ['/usr/bin/scp', 'a', 'b'] });", 1],
      [
        "runStageCommand({ command: input.executables.bash, args: ['-c', 'x', input.executables.ssh] });",
        1,
      ],
      [
        "runStageCommand({ command: 'rsync', args: ['--rsh', 'remote-shell', 'a', 'b'] });",
        1,
      ],
      ["runStageCommand({ command: 'cat', args: [config.project.sshHost, 'file'] });", 1],
      [
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the source of a fixture file, whose template literal is the shape under test
        "runStageCommand({ command: 'scp', args: ['a', `${config.project.sshHost}:/tmp/`] });",
        2,
      ],
      [
        'declare const tool: { sshCommand: string; host: string; remoteCommand: string };',
        0,
      ],
      [
        "runFiniteCommand({ argv: [tool.sshCommand, '-o', 'BatchMode=yes', '--', tool.host, tool.remoteCommand] });",
        1,
      ],
      /* The bypasses an independent review found past the first version of this guard. */
      ["spawn(input.executables.ssh, ['host']);", 1],
      ['const client = input.executables.ssh;', 0],
      ["runStageCommand({ command: client, args: ['host'] });", 1],
      ["Bun.spawn([client, 'host']);", 1],
      [
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the source of a fixture file, whose template literal is the shape under test
        "runStageCommand({ command: 'bash', args: ['-c', `ssh ${config.project.sshHost} true`] });",
        1,
      ],
      ["const SCRIPT = 'cd /tmp && exec ssh host true';", 0],
      ["runStageCommand({ command: 'bash', args: ['-c', SCRIPT] });", 1],
      ["runStageCommand({ command: 'rsync', args: ['-e', 'ssh -A', 'a', 'b'] });", 2],
      [
        "runStageCommand({ command: 'rsync', args: ['-avze', 'remote-shell', 'a', 'b'] });",
        1,
      ],
      [
        "runStageCommand({ command: 'git', args: ['fetch'], env: { GIT_SSH_COMMAND: 'ssh -A' } });",
        1,
      ],
      [
        "runStageCommand({ command: 'git', args: ['-c', 'core.sshCommand=ssh -A', 'fetch'] });",
        1,
      ],
      ["execFileSync('/usr/bin/ssh', ['host']);", 1],
      ["runStageCommand({ command: 'sftp', args: ['host'] });", 1],
    ];
    const findings = await scanFixture(
      await temp('ssh-builder-guard-'),
      lines.map(([source]) => source).join('\n'),
      inspect,
    );
    expect(findings.map((entry) => entry.line)).toEqual(
      lines.flatMap(([, count], index) => Array<number>(count).fill(index + 1)),
    );
    expect(findings.find((entry) => entry.line === 11)?.reason).toContain('targetRsh');
  });

  test('the scope is every package source and script, and no test or fixture', () => {
    const scanned = (relative: string) =>
      SOURCES.test(relative) && !TESTS.test(relative) && relative !== BUILDER;
    for (const relative of [
      'scripts/dev-delivery/ssh-node.ts',
      'scripts/status-run.ts',
      'packages/sdk/src/command.ts',
      'packages/sdk/quality/src/gate.ts',
      'packages/sdk/release/src/transports/repair.ts',
    ])
      expect({ relative, scanned: scanned(relative) }).toEqual({
        relative,
        scanned: true,
      });
    for (const relative of [
      BUILDER,
      'test/dev-delivery-ssh-fixture.ts',
      'packages/sdk/release/test/fixtures/loopback-host.ts',
      'packages/sdk/release/test/remote-shell.test.ts',
      'scripts/release/fixtures/stand-in.ts',
      'docs/architecture/managed-deployment.md',
    ])
      expect({ relative, scanned: scanned(relative) }).toEqual({
        relative,
        scanned: false,
      });
  });

  test('positive control: a call that reads the builder answer is not a finding', async () => {
    const findings = await scanFixture(
      await temp('ssh-builder-guard-'),
      [
        'declare function runStageCommand(spec: object): unknown;',
        'declare function runFiniteCommand(spec: object): unknown;',
        'declare const remote: { command: string; args: string[]; descendants: { leave: string } };',
        'runStageCommand({ command: remote.command, args: remote.args, descendants: remote.descendants });',
        'runFiniteCommand({ argv: [remote.command, ...remote.args] });',
        "runStageCommand({ command: 'bash', args: ['-c', 'script', 'name', remote.command, ...remote.args] });",
        'declare const previousSha: string; declare const sha: string;',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the source of a fixture file, whose template literal is the shape under test
        "runStageCommand({ command: 'git', args: ['diff', `${previousSha}..${sha}`, '--'] });",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the source of a fixture file, whose template literal is the shape under test
        "const sources = [{ kind: 'ssh', detail: `${remote.command} over ssh` }, String('ssh')];",
      ].join('\n'),
      inspect,
    );
    expect(findings).toEqual([]);
  });
});
