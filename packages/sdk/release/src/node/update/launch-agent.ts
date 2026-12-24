import path from 'node:path';
import { shellQuote } from '../../../../src/shell-quote.ts';
import { DEVKIT_BUNDLE_IDENTIFIER } from '../../host-apps/macos-bundle/paths.ts';
import { NodeUpdateAbsolutePathSchema } from './contract.ts';
import {
  NODE_UPDATE_CALENDAR_MINUTES,
  NODE_UPDATE_LAUNCHD_LABEL,
} from './scheduler-policy.ts';

function assertBundleIdentifierToken(value: string): string {
  if (
    value.length === 0 ||
    value.includes('/') ||
    value.includes('\\') ||
    /\s/.test(value)
  ) {
    throw new Error(
      `Invalid associatedBundleIdentifiers entry: ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/** A plist string value: the XML characters that carry syntax meaning are escaped. */
export function xml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** launchd has no shell startup files. Bun, SSH and rsync use this explicit PATH. */
export function nodeUpdateLaunchEnvironment(homeDirectory: string, binRoot: string) {
  return {
    HOME: homeDirectory,
    PATH: [
      binRoot,
      path.join(homeDirectory, '.bun/bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ].join(':'),
  };
}

/** What the loaded job runs: the signed bundle launcher over the stable update launcher. */
export function nodeUpdateLaunchArguments(
  launcher: string,
  bundleExecutable?: string | null,
): string[] {
  return bundleExecutable ? [bundleExecutable, launcher] : [launcher];
}

/** The shell-only launcher form used prior to wrapping in the signed macOS bundle. */
export function previousShellNodeUpdateLaunchArguments(launcher: string): string[] {
  return [launcher];
}

/** The command a 0.226 agent was registered with, read to move it, never written. */
export function previousNodeUpdateLaunchArguments(binRoot: string): string[] {
  return [path.join(binRoot, 'devkit'), 'update', '--json'];
}

/** The launcher: deterministic from where `devkit` lives, with nothing in it an update changes. */
export function renderNodeUpdateLauncher(input: { binRoot: string }): string {
  NodeUpdateAbsolutePathSchema.parse(input.binRoot);
  return [
    '#!/bin/sh',
    '# Written by DevKit. The scheduled job runs this file, so launchd never holds a record of a',
    '# binary that an update replaces.',
    `exec ${shellQuote(path.join(input.binRoot, 'devkit'))} update --json`,
    '',
  ].join('\n');
}

/** Calendar triggers catch a missed interval on wake; the job is a oneshot. */
export function renderNodeUpdateLaunchAgent(input: {
  binRoot: string;
  homeDirectory: string;
  /**
   * The launcher, optional signed bundle launcher, log path, and associated bundle IDs;
   * absent renders the 0.226 form. When `bundleExecutable` is supplied, `AssociatedBundleIdentifiers`
   * defaults to `[DEVKIT_BUNDLE_IDENTIFIER]` unless `associatedBundleIdentifiers: null` is passed.
   */
  launcher?: {
    path: string;
    log: string;
    bundleExecutable?: string | null;
    associatedBundleIdentifiers?: readonly string[] | null;
  };
}): string {
  NodeUpdateAbsolutePathSchema.parse(input.binRoot);
  NodeUpdateAbsolutePathSchema.parse(input.homeDirectory);
  if (input.launcher?.bundleExecutable) {
    NodeUpdateAbsolutePathSchema.parse(input.launcher.bundleExecutable);
  }
  const associatedBundleIdentifiers =
    input.launcher?.bundleExecutable &&
    input.launcher.associatedBundleIdentifiers !== null
      ? (input.launcher.associatedBundleIdentifiers ?? [DEVKIT_BUNDLE_IDENTIFIER]).map(
          assertBundleIdentifierToken,
        )
      : null;
  if (associatedBundleIdentifiers !== null && associatedBundleIdentifiers.length === 0) {
    throw new Error('associatedBundleIdentifiers must not be empty when specified');
  }
  const environment = nodeUpdateLaunchEnvironment(input.homeDirectory, input.binRoot);
  const argumentsOf = input.launcher
    ? nodeUpdateLaunchArguments(input.launcher.path, input.launcher.bundleExecutable)
    : previousNodeUpdateLaunchArguments(input.binRoot);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    `<key>Label</key><string>${NODE_UPDATE_LAUNCHD_LABEL}</string>`,
    ...(associatedBundleIdentifiers !== null
      ? [
          '<key>AssociatedBundleIdentifiers</key><array>',
          ...associatedBundleIdentifiers.map((id) => `<string>${xml(id)}</string>`),
          '</array>',
        ]
      : []),
    '<key>ProgramArguments</key><array>',
    ...argumentsOf.map((argument) => `<string>${xml(argument)}</string>`),
    '</array>',
    ...(input.launcher
      ? [
          `<key>StandardOutPath</key><string>${xml(input.launcher.log)}</string>`,
          `<key>StandardErrorPath</key><string>${xml(input.launcher.log)}</string>`,
        ]
      : []),
    '<key>StartCalendarInterval</key><array>',
    ...NODE_UPDATE_CALENDAR_MINUTES.map(
      (minute) => `<dict><key>Minute</key><integer>${minute}</integer></dict>`,
    ),
    '</array>',
    // Do not recursively start another update while the installer holds admission.
    '<key>RunAtLoad</key><false/>',
    '<key>KeepAlive</key><false/>',
    '<key>ProcessType</key><string>Background</string>',
    '<key>LowPriorityIO</key><true/>',
    `<key>WorkingDirectory</key><string>${xml(input.homeDirectory)}</string>`,
    '<key>EnvironmentVariables</key><dict>',
    ...Object.entries(environment).map(
      ([key, value]) => `<key>${key}</key><string>${xml(value)}</string>`,
    ),
    '</dict>',
    // runNodeUpdate persists the bounded terminal receipt and failure diagnostic.
    '</dict></plist>',
    '',
  ].join('\n');
}

/**
 * The plists of this job DevKit writes or once wrote, by how each starts the update: `current`;
 * `moved`, through the bundle while it stood in `~/Applications`; `unassociated`, through the bundle
 * without naming it; `unwrapped`, with no bundle at all (a shell launcher, or the 0.226 binary).
 */
export function nodeUpdateLaunchAgentForms(input: {
  binRoot: string;
  homeDirectory: string;
  launcher: string;
  log: string;
  bundleExecutable: string | null;
  previousBundleExecutable: string | null;
}): Record<'current', string> &
  Record<'moved' | 'unassociated' | 'unwrapped', readonly string[]> {
  const { binRoot, homeDirectory, launcher, log } = input;
  const render = (
    bundleExecutable: string | null,
    associatedBundleIdentifiers?: null,
  ): string =>
    renderNodeUpdateLaunchAgent({
      binRoot,
      homeDirectory,
      launcher: {
        path: launcher,
        log,
        ...(bundleExecutable ? { bundleExecutable } : {}),
        ...(associatedBundleIdentifiers === null ? { associatedBundleIdentifiers } : {}),
      },
    });
  const places = [input.bundleExecutable, input.previousBundleExecutable].filter(
    (place) => place !== null,
  );
  return {
    current: render(input.bundleExecutable),
    moved: input.previousBundleExecutable ? [render(input.previousBundleExecutable)] : [],
    unassociated: places.map((place) => render(place, null)),
    unwrapped: input.bundleExecutable
      ? [render(null), renderNodeUpdateLaunchAgent({ binRoot, homeDirectory })]
      : [renderNodeUpdateLaunchAgent({ binRoot, homeDirectory })],
  };
}
