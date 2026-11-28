import type {
  RuntimeAction,
  RuntimeDefinition,
  RuntimeObservedIdentity,
} from '../../contract/runtime-owner.ts';

export interface RuntimeEffectDriver {
  observe(
    action: RuntimeAction,
  ): Promise<
    | { status: 'running'; identity: RuntimeObservedIdentity }
    | { status: 'stopped'; identity: null }
    | { status: 'unknown'; identity: null; reason: string }
  >;
  start(input: {
    action: RuntimeAction;
    definition: RuntimeDefinition;
    definitionId: string;
    operationId: string;
    actionId: string;
    signal: AbortSignal;
  }): Promise<{
    status: 'ready' | 'reused' | 'unknown' | 'failed';
    identity: RuntimeObservedIdentity | null;
    reason: string | null;
  }>;
  stop(input: {
    action: RuntimeAction;
    identity: RuntimeObservedIdentity;
    force: boolean;
    signal: AbortSignal;
  }): Promise<{
    status: 'stopped' | 'unknown' | 'failed';
    reason: string | null;
  }>;
}
