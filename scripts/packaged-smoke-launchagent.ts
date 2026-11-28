import type { FileHandle } from 'node:fs/promises';
import { mkdir, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { commandText, runFiniteCommand } from 'stitchdevkit';
import { LAUNCHCTL } from '../packages/sdk/release/src/supervisor/launchctl-stage.ts';
import { parseLaunchdDomainServices } from '../packages/sdk/release/src/supervisor/launchd-service-state.ts';

export interface SmokeLaunchAgent {
  label: string;
  uid: number;
  plistFile: string;
}

export async function smokeLaunchctl(args: string[]) {
  const outcome = await runFiniteCommand({
    argv: [LAUNCHCTL, ...args],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 4 * 1024 * 1024 } },
    timeoutMs: 60_000,
  });
  if (outcome.exitCode === null)
    throw new Error(`launchctl terminated by ${outcome.signal}`);
  return {
    code: outcome.exitCode,
    stdout: commandText(outcome, 'stdout', { trim: false, invalid: 'replace' }),
    stderr: commandText(outcome, 'stderr', { trim: true, invalid: 'replace' }),
  };
}

/**
 * How long a job `bootout` was given may stay listed while it exits.
 *
 * launchd takes a running job down by signalling it and waiting up to its `ExitTimeOut`, twenty
 * seconds unless the plist says otherwise; until then the label is still in the domain. One
 * inventory right after `bootout` read that window as a leak once in 38 runs on a Mac. The label
 * is asked for again until it is gone or this much time has passed; an inventory that cannot be
 * read is not waited on.
 */
export interface SmokeAgentAbsence {
  waitMs: number;
  pause: () => Promise<void>;
}

const ABSENCE: SmokeAgentAbsence = {
  waitMs: 30_000,
  pause: () => Bun.sleep(250),
};

async function removeAgent(
  agent: SmokeLaunchAgent,
  command: typeof smokeLaunchctl,
  absence: SmokeAgentAbsence,
) {
  const errors: unknown[] = [];
  const domain = `gui/${agent.uid}`;
  try {
    const released = await command(['bootout', `${domain}/${agent.label}`]);
    const deadline = Date.now() + absence.waitMs;
    let inventory = await command(['print', domain]);
    let services = domainServices(inventory, domain);
    while (
      services?.some(({ label }) => label === agent.label) &&
      Date.now() < deadline
    ) {
      await absence.pause();
      inventory = await command(['print', domain]);
      services = domainServices(inventory, domain);
    }
    if (services === null || services.some(({ label }) => label === agent.label))
      throw new Error(
        `Smoke agent absence unproved: ${domain}/${agent.label}; plist=${agent.plistFile}; bootout=${released.code}; ${released.stderr}; ${inventory.stderr}`,
      );
  } catch (error) {
    errors.push(error);
  }
  try {
    await rm(agent.plistFile, { force: true });
  } catch (error) {
    errors.push(error);
  }
  if (errors.length)
    throw new AggregateError(
      errors,
      `smoke-launchagent-cleanup-failed: ${domain}/${agent.label}; plist=${agent.plistFile}`,
    );
}

/** The services of exactly this domain, or null when the inventory does not say. */
function domainServices(
  inventory: Awaited<ReturnType<typeof smokeLaunchctl>>,
  domain: string,
): ReturnType<typeof parseLaunchdDomainServices> | null {
  const observedDomain = /^[\t ]*(gui\/\d+)[\t ]*=[\t ]*\{/m.exec(inventory.stdout)?.[1];
  return inventory.code === 0 && observedDomain === domain
    ? parseLaunchdDomainServices(inventory.stdout)
    : null;
}

/** Ownership starts at exclusive acquisition and encloses every effect and failure. */
export async function withSmokeLaunchAgent<T>(
  agent: SmokeLaunchAgent,
  action: (agent: SmokeLaunchAgent) => Promise<T>,
  command: typeof smokeLaunchctl = smokeLaunchctl,
  writePlist: (file: FileHandle, contents: string) => Promise<void> = async (
    file,
    contents,
  ) => {
    await file.writeFile(contents);
  },
  absence: SmokeAgentAbsence = ABSENCE,
): Promise<T> {
  let owned = false;
  let outcome: PromiseSettledResult<T>;
  try {
    await mkdir(path.dirname(agent.plistFile), { recursive: true });
    const file = await open(agent.plistFile, 'wx', 0o600);
    owned = true;
    const writeErrors: unknown[] = [];
    try {
      await writePlist(
        file,
        `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${agent.label}</string>
<key>ProgramArguments</key><array><string>/bin/sleep</string><string>300</string></array>
<key>RunAtLoad</key><false/>
<key>KeepAlive</key><false/>
</dict></plist>
`,
      );
    } catch (error) {
      writeErrors.push(error);
    }
    try {
      await file.close();
    } catch (error) {
      writeErrors.push(error);
    }
    if (writeErrors.length === 1) throw writeErrors[0];
    if (writeErrors.length > 1)
      throw new AggregateError(writeErrors, 'smoke-launchagent-write-and-close-failed');
    const bootstrap = await command(['bootstrap', `gui/${agent.uid}`, agent.plistFile]);
    if (bootstrap.code !== 0)
      throw new Error(`Smoke bootstrap failed: ${bootstrap.stderr}`);
    outcome = { status: 'fulfilled', value: await action(agent) };
  } catch (error) {
    outcome = { status: 'rejected', reason: error };
  }
  if (owned) {
    try {
      await removeAgent(agent, command, absence);
    } catch (cleanup) {
      if (outcome.status === 'rejected')
        throw new AggregateError(
          [outcome.reason, cleanup],
          'smoke-launchagent-and-cleanup-failed',
          { cause: outcome.reason },
        );
      throw cleanup;
    }
  }
  if (outcome.status === 'rejected') throw outcome.reason;
  return outcome.value;
}
