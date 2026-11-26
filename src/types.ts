// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

export type PrimaryProvider = 'codex' | 'claude';
export type AntigravityProvider = 'antigravity-gemini' | 'antigravity-claude';
export type NativeProvider = PrimaryProvider | AntigravityProvider;
export type Provider = PrimaryProvider | 'kimi';
export type QuotaProvider = Provider | AntigravityProvider;
export type ExecutionProvider = Provider | 'antigravity' | AntigravityProvider;
export type FutureProvider = ExecutionProvider | 'deepseek';
export const isAntigravityProvider = (p: unknown): p is AntigravityProvider =>
  p === 'antigravity-gemini' || p === 'antigravity-claude';
export const isNativeProvider = (p: unknown): p is NativeProvider =>
  p === 'codex' || p === 'claude' || isAntigravityProvider(p);
export type Role = 'ceo-plan' | 'worker' | 'tester' | 'reviewer' | 'ceo-decide' | 'ceo-resolve';
export type Status = 'running' | 'completed' | 'blocked' | 'failed' | 'cancelled' | 'interrupted' | 'waiting_quota' | 'waiting_ceo' | 'waiting_user_authority' | 'waiting_dependency';
export type ActionKind = 'read' | 'write' | 'delete' | 'test' | 'review' | 'command' | 'connect' | 'publish' | 'deploy' | 'git-push' | 'paid-api';
export interface Scope { workspace: string; explicitActions: ActionKind[]; }
export interface Usage {
  inputTokens: number | null; outputTokens: number | null;
  cachedInputTokens: number | null; cacheCreationTokens: number | null;
  reasoningTokens: number | null; costUsd: number | null;
  source: 'cli' | 'unavailable';
}
export interface QuotaWindow {
  id: string; usedPercent: number | null; resetsAt: string | null;
  windowMinutes: number | null; informational: boolean;
}
export interface QuotaSnapshot {
  provider: QuotaProvider; capturedAt: string; updatedAt: string | null;
  status: 'ok' | 'unavailable' | 'stale'; source: string | null; windows: QuotaWindow[];
  /** Required for Kimi. A quota ratio does not establish subscription entitlement or billing safety. */
  entitlement?: 'subscription' | 'free' | 'unknown'; billing?: 'subscription-only' | 'unknown';
}
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
/** The CEO's model and effort choice for one role. 'auto' leaves that part to the host routing policy. */
export interface Assignment { provider: Provider | 'auto'; model: string; effort: Effort | 'auto'; rationale: string; }
export interface WorkItem { id: string; instructions: string; acceptance: string[]; }
export interface Plan {
  summary: string; supported: boolean; reason: string;
  category:'library'|'data-transform'|'bugfix'|'documentation'|'other'; complexity:'low'|'medium'|'high';
  /** Optional: plans checkpointed before model/effort routing lack these and hold a bare provider per role. */
  risk?:'low'|'medium'|'high'; securitySensitive?:boolean; multiFile?:boolean;
  assignments: Record<'worker'|'tester'|'reviewer', Assignment | Provider | 'auto'>;
  workItems: WorkItem[];
}
export interface Change { operation: 'write' | 'delete'; path: string; content: string; }
export interface WorkerReport { summary: string; changes: Change[]; risks: string[]; }
export interface TestCase {
  name: string; module: string; exportName: string;
  argsJson: string; expectedJson: string; errorContains: string;
  errorMatch?:'contains'|'exact'; errorName?:string;
}
export interface TestDesign { summary: string; cases: TestCase[]; limitations: string[]; }
export interface TestEvidence {
  passed: boolean; total: number; passedCount: number;
  cases: { name: string; passed: boolean; detail: string; durationMs: number }[];
  durationMs: number; sourceDigest: string; runner: 'quickjs-wasm';
}
export interface ReviewReport {
  verdict: 'pass' | 'changes_requested'; summary: string;
  findings: { severity: 'low' | 'medium' | 'high' | 'critical'; path: string; detail: string }[];
}
export interface Decision { verdict: 'complete' | 'revise' | 'blocked'; summary: string; revisionInstructions: string; }
export interface BrokerRequest {
  id: string; kind: 'technical' | 'permission'; question: string;
  action: ActionKind; path: string;
}
export interface BrokerResolution { decision:'approve'|'deny'|'answer'; answer:string; }
export interface AgentEnvelope { kind:'report'|'request'; reportJson:string; request:BrokerRequest|null; }
export interface AgentRequest {
  taskId: string; attemptId: string; role: Role; model: string; effort: Effort; prompt: string;
  schema: Record<string, unknown>; cwd: string; timeoutMs: number; signal?: AbortSignal;
}
/**
 * What the CLI itself reported about the session in metadata events. Never derived from model-written text.
 * source 'none' means the CLI reported nothing: the setting was passed, but its application is unconfirmed.
 */
export interface Confirmation { model: string | null; effort: string | null; source: 'cli-metadata' | 'demo-fixture' | 'none'; }
export interface AgentResult { report: unknown; usage: Usage; sessionId: string | null; eventTypes: string[]; confirmed?: Confirmation; }
export interface ProviderAdapter {
  readonly provider: FutureProvider;
  invoke(request: AgentRequest): Promise<AgentResult>;
}
export const emptyUsage = (): Usage => ({ inputTokens: null, outputTokens: null, cachedInputTokens: null,
  cacheCreationTokens: null, reasoningTokens: null, costUsd: null, source: 'unavailable' });
