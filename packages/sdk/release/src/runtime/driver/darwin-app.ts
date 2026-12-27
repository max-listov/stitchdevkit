import { z } from 'zod';
import type { runFiniteCommand } from '../../../../src/command.ts';
import type {
  RuntimeObservedIdentity,
  RuntimeTarget,
} from '../../contract/runtime-owner.ts';
import { hostOutputText, RUNTIME_HOST_OUTPUT_MAX_BYTES } from '../logs/host-output.ts';
import type { RuntimeTargetAdapter } from './drivers.ts';
import { startedAtFromEpochSeconds } from './start-time.ts';

type MacTarget = Extract<RuntimeTarget, { kind: 'macos-app' }>;
type Command = typeof runFiniteCommand;

async function processStart(command: Command, pid: number, signal: AbortSignal) {
  const result = await command({
    argv: ['/bin/ps', '-o', 'lstart=', '-p', String(pid)],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
    signal,
  });
  return result.exitCode === 0 ? hostOutputText(result, 'stdout').trim() : null;
}

async function attributedListeners(
  command: Command,
  port: number,
  rootPid: number,
  signal: AbortSignal,
) {
  const listeners = await command({
    argv: ['/usr/sbin/lsof', '-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
    signal,
  });
  if (listeners.exitCode !== 0) return [];
  const attributed: Array<{ pid: number; start: string }> = [];
  for (const value of hostOutputText(listeners, 'stdout')
    .trim()
    .split(/\s+/)
    .filter(Boolean)) {
    const pid = Number(value);
    let cursor = pid;
    let belongs = false;
    for (let depth = 0; depth < 32 && cursor > 1; depth += 1) {
      if (cursor === rootPid) {
        belongs = true;
        break;
      }
      const parent = await command({
        argv: ['/bin/ps', '-o', 'ppid=', '-p', String(cursor)],
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
        signal,
      });
      if (parent.exitCode !== 0) break;
      cursor = Number(hostOutputText(parent, 'stdout').trim());
    }
    const start = belongs ? await processStart(command, pid, signal) : null;
    if (start) attributed.push({ pid, start });
  }
  return attributed;
}

const BridgeResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.enum(['ready', 'reused']),
    pid: z.number().int().positive(),
    launchToken: z.string().min(1),
    bundleId: z.string().min(1),
    path: z.string().startsWith('/'),
  }),
  z.strictObject({ status: z.literal('stopped') }),
  z.strictObject({ status: z.enum(['failed', 'unknown']), reason: z.string().min(1) }),
]);

/**
 * Static JXA bridge. Values arrive as JSON argv; none are interpolated into source.
 *
 * Two JXA conventions govern every line here, and both differ from the one an
 * Objective-C or PyObjC reader brings with them. They are stated because getting
 * either wrong produces a runtime error no type can see, and because the second
 * one causes the system action to happen anyway.
 *
 * **A selector is written in camelCase, never with underscores.** JXA joins the
 * parts of `openApplicationAtURL:configuration:completionHandler:` into one
 * `openApplicationAtURLConfigurationCompletionHandler`; the underscore spelling is
 * PyObjC's and resolves to `undefined` here, which fails on every call without
 * ever having been reachable.
 *
 * **A zero-argument method is READ as a property, and the read performs it.**
 * `app.terminate` quits the application and evaluates to a boolean, so
 * `app.terminate()` quits it and then throws on calling a boolean — the effect
 * lands and the operation records a failure, which is the worse of the two errors:
 * a reader of the journal expects the target to be alive and it is not. The
 * consequence is not a spelling matter, so once a request of this kind has gone
 * out, no path below it may answer `failed`: what is not known after an effect is
 * `unknown`, and `unknown` is not "nothing happened".
 *
 * `test/a-jxa-bridge-written-in-the-right-dialect.test.ts` holds both rules as
 * mechanical checks over this source, because a Linux gate has no `osascript` and
 * a test that skips on Linux proves nothing where it runs.
 */
export const NSWORKSPACE_JXA = `
ObjC.import('AppKit'); ObjC.import('Foundation');
function text(v) { return ObjC.unwrap(v); }
function snapshot(app) {
  return { pid:Number(app.processIdentifier), launchToken:String(app.launchDate.timeIntervalSince1970),
    bundleId:text(app.bundleIdentifier), path:text(app.bundleURL.path) };
}
function exactApps(p) {
  var all=$.NSRunningApplication.runningApplicationsWithBundleIdentifier(p.bundleId);
  var out=[]; for (var i=0;i<all.count;i++) { var app=all.objectAtIndex(i); if (text(app.bundleURL.path)===p.applicationPath) out.push(app); }
  return out;
}
function run(argv) {
  try {
    var op=argv[0], p=JSON.parse(argv[1]), apps=exactApps(p);
    if (op==='inspect') return JSON.stringify(apps.length===0 ? {status:'stopped'} : Object.assign({status:'reused'},snapshot(apps[0])));
    if (op==='start') {
      if (apps.length>0 && !p.additional) { apps[0].activateWithOptions($.NSApplicationActivateIgnoringOtherApps); return JSON.stringify(Object.assign({status:'reused'},snapshot(apps[0]))); }
      if (p.additional && !p.supportsAdditionalInstances) return JSON.stringify({status:'failed',reason:'additional-instance-unsupported'});
      var url=$.NSURL.fileURLWithPath(p.applicationPath), bundle=$.NSBundle.bundleWithURL(url);
      if (!bundle || text(bundle.bundleIdentifier)!==p.bundleId) return JSON.stringify({status:'failed',reason:'bundle-mismatch'});
      var config=$.NSWorkspaceOpenConfiguration.configuration; config.activates=true; config.createsNewApplicationInstance=!!p.additional;
      var done=false, launched=null, failure=null;
      $.NSWorkspace.sharedWorkspace.openApplicationAtURLConfigurationCompletionHandler(url,config,function(app,error){ launched=app; failure=error; done=true; });
      var until=Date.now()+10000; while(!done && Date.now()<until) $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
      if (!done) return JSON.stringify({status:'unknown',reason:'launch-completion-timeout'});
      if (!launched) return JSON.stringify({status:'failed',reason:failure ? text(failure.localizedDescription) : 'launch-failed'});
      return JSON.stringify(Object.assign({status:'ready'},snapshot(launched)));
    }
    if (op==='stop') {
      var selected=null; for(var j=0;j<apps.length;j++) { var s=snapshot(apps[j]); if(s.pid===p.pid && s.launchToken===p.launchToken) selected=apps[j]; }
      if (!selected) return JSON.stringify({status:'failed',reason:'stale-native-identity'});
      if (p.force) return JSON.stringify({status:'failed',reason:'force-native-quit-unsupported'});
      var requested=selected.terminate;
      if (!requested) return JSON.stringify({status:'failed',reason:'native-quit-refused'});
      try {
        var deadline=Date.now()+p.timeoutMs; while(!selected.terminated && Date.now()<deadline) $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
        return JSON.stringify(selected.terminated ? {status:'stopped'} : {status:'unknown',reason:'native-quit-unconfirmed'});
      } catch (waitError) {
        return JSON.stringify({status:'unknown',reason:'quit-requested-then:'+String(waitError)});
      }
    }
    return JSON.stringify({status:'failed',reason:'unsupported-operation'});
  } catch (error) { return JSON.stringify({status:'failed',reason:String(error)}); }
}`;

export function createDarwinApplicationAdapter(input: {
  nodeId: string;
  bootId: () => Promise<string>;
  command: Command;
  osascript?: string;
  quitTimeoutMs?: number;
  fetch?: typeof fetch;
}): RuntimeTargetAdapter<MacTarget> {
  const invoke = async (
    operation: 'inspect' | 'start' | 'stop',
    payload: object,
    signal: AbortSignal,
  ): Promise<z.infer<typeof BridgeResultSchema>> => {
    const result = await input.command({
      argv: [
        input.osascript ?? '/usr/bin/osascript',
        '-l',
        'JavaScript',
        '-e',
        NSWORKSPACE_JXA,
        '--',
        operation,
        JSON.stringify(payload),
      ],
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
      signal,
    });
    if (result.exitCode !== 0)
      return {
        status: 'failed',
        reason: hostOutputText(result, 'stderr').trim() || 'NSWorkspace bridge failed',
      };
    const parsed = BridgeResultSchema.safeParse(
      JSON.parse(hostOutputText(result, 'stdout')),
    );
    return parsed.success
      ? parsed.data
      : {
          status: 'failed',
          reason: 'NSWorkspace bridge returned an invalid result',
        };
  };
  return {
    async observe({ target, signal }) {
      const result = await invoke('inspect', target, signal);
      if (result.status === 'stopped') return { status: 'stopped', identity: null };
      if ('reason' in result)
        return { status: 'unknown', identity: null, reason: result.reason };
      return {
        status: 'running',
        identity: {
          nodeId: input.nodeId,
          bootId: await input.bootId(),
          targetIdentity: `macos-app:${target.guiSessionUid}:${result.bundleId}:${result.path}`,
          startToken: `${result.pid}:${result.launchToken}`,
          managerInvocation: null,
          startedAt: startedAtFromEpochSeconds(result.launchToken),
        },
      };
    },
    async start({ action, target, signal }) {
      const result = await invoke('start', { ...target, additional: false }, signal);
      if (result.status === 'stopped')
        return {
          status: 'failed',
          identity: null,
          reason: 'native start returned stopped',
        };
      if ('reason' in result)
        return { status: result.status, identity: null, reason: result.reason };
      const identity: RuntimeObservedIdentity = {
        nodeId: input.nodeId,
        bootId: await input.bootId(),
        targetIdentity: `macos-app:${target.guiSessionUid}:${result.bundleId}:${result.path}`,
        startToken: `${result.pid}:${result.launchToken}`,
        managerInvocation: null,
        startedAt: startedAtFromEpochSeconds(result.launchToken),
      };
      if (action.readiness.kind === 'tcp' || action.readiness.kind === 'http') {
        if (action.port.kind !== 'fixed')
          return {
            status: 'failed',
            identity: null,
            reason: 'native network readiness requires an exact fixed port',
          };
        const deadline = Date.now() + action.readiness.timeoutMs;
        let listeners: Array<{ pid: number; start: string }> = [];
        while (!signal.aborted && Date.now() < deadline) {
          listeners = await attributedListeners(
            input.command,
            action.port.port,
            result.pid,
            signal,
          );
          if (listeners.length > 0) {
            if (action.readiness.kind === 'tcp') break;
            // tolerates: an endpoint that does not answer; it is not ready yet, the loop retries until its deadline and the timeout is what is reported.
            const response = await (input.fetch ?? fetch)(
              `http:${'//'}127.0.0.1:${action.port.port}${action.readiness.endpoint}`,
              { signal: AbortSignal.timeout(500) },
            ).catch(() => null);
            if (
              response &&
              action.readiness.statuses.includes(response.status) &&
              (action.readiness.bodyIncludes === undefined ||
                (await response.text()).includes(action.readiness.bodyIncludes))
            )
              break;
            listeners = [];
          }
          await Bun.sleep(50);
        }
        if (listeners.length === 0) {
          if (result.status === 'ready' && action.ownership === 'owned') {
            const cleanup = await invoke(
              'stop',
              {
                ...target,
                pid: result.pid,
                launchToken: result.launchToken,
                force: false,
                timeoutMs: input.quitTimeoutMs ?? 10_000,
              },
              new AbortController().signal,
            );
            if (cleanup.status === 'stopped')
              return {
                status: 'failed',
                identity: null,
                reason:
                  'native readiness was not attributed to the application or its child',
              };
          }
          return {
            status: 'unknown',
            identity,
            reason: 'native launch occurred but readiness or cleanup is unconfirmed',
          };
        }
        identity.managerInvocation = JSON.stringify(listeners);
      }
      return { status: result.status, identity, reason: null };
    },
    async stop({ target, identity, force, signal }) {
      const [pidText, launchToken] = identity.startToken.split(':', 2);
      if (identity.nodeId !== input.nodeId || identity.bootId !== (await input.bootId()))
        return {
          status: 'failed',
          identity: null,
          reason: 'stale-node-or-boot-identity',
        };
      const result = await invoke(
        'stop',
        {
          ...target,
          pid: Number(pidText),
          launchToken,
          force,
          timeoutMs: input.quitTimeoutMs ?? 10_000,
        },
        signal,
      );
      if (result.status === 'stopped' && identity.managerInvocation) {
        let rawListeners: unknown;
        try {
          rawListeners = JSON.parse(identity.managerInvocation);
        } catch {
          rawListeners = null;
        }
        const listeners = z
          .array(
            z.strictObject({
              pid: z.number().int().positive(),
              start: z.string().min(1),
            }),
          )
          .safeParse(rawListeners);
        if (!listeners.success)
          return {
            status: 'unknown',
            identity: null,
            reason: 'native child identity is unreadable after quit',
          };
        for (const listener of listeners.data) {
          if (
            (await processStart(input.command, listener.pid, signal)) === listener.start
          )
            return {
              status: 'unknown',
              identity: null,
              reason:
                'native application quit but its attributed server child is still alive',
            };
        }
      }
      return {
        status: result.status,
        identity: null,
        reason: 'reason' in result ? result.reason : null,
      };
    },
  };
}
