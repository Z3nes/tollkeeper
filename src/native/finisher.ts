// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * Deterministic Host Finisher for the native grant loop (Roadmap Step 8).
 *
 * Ported from the legacy finisher principles (`src/finisher.ts`, `src/repository/finisher.ts`) into the
 * native grant architecture:
 * - Activates ONLY after the CEO has already planned and the Host has admitted bound tasks into the ledger.
 * - Triggers when the CEO becomes unavailable (quota ineligible/unreadable with no alternative, the same
 *   non-transient CEO failure twice, or the `--simulate-ceo-unavailable after-plan` testing aid).
 * - Freezes the exact set of already-admitted bound tasks (`grantSha256` + per-task `binding` hashes).
 * - Never starts a substitute CEO model, never creates new tasks, never changes task scope, and never widens
 *   the user's grant.
 * - Completes already-admitted tasks (Worker rounds, Host verification, independent Reviewer, bounded repair),
 *   then stops with `completed_by_finisher` if verified deliveries were accepted (or stops cleanly without
 *   claiming completion otherwise).
 */
import {createHash} from 'node:crypto';
import {SafeError,jsonSafe} from '../security.ts';
import type {NativeGrantState} from './grant-runner.ts';

const sha=(value:unknown)=>createHash('sha256').update(jsonSafe(value)).digest('hex');

export type NativeFinisherReason=
  |'CEO_UNAVAILABLE'
  |'CEO_QUOTA_UNAVAILABLE'
  |'CEO_REPEATED_FAILURE'
  |'CEO_SIMULATED_UNAVAILABLE';

export type SimulateCeoUnavailableMode='after-plan';

export interface NativeFinisherHandoff {
  version:1;
  grantId:string;
  grantSha256:string;
  reason:NativeFinisherReason;
  simulated:boolean;
  createdAt:string;
  /** Exact IDs of pending (queued / waiting_quota) tasks inherited at handoff time. */
  inheritedTaskIds:string[];
  /** Exact keys of all admitted tasks frozen at handoff time. */
  admittedTaskKeys:string[];
  /** Immutable map of taskId -> Host binding hash for every admitted task at handoff time. */
  admittedBindings:Record<string,string>;
  manifestSha256:string;
  newWork:false;
  authority:'existing-bound-tasks-only';
}

export interface FinisherReportSummary {
  active:boolean;
  reason:NativeFinisherReason;
  simulated:boolean;
  inheritedTaskIds:string[];
  admittedTaskKeys:string[];
  acceptedTaskKeys:string[];
  explanation:string;
}

/**
 * Builds an immutable Host Finisher handoff strictly from tasks the Host has already bound in the ledger.
 * Refuses to activate when no tasks were admitted yet.
 */
export function buildFinisherHandoff(
  state:NativeGrantState,
  grantId:string,
  reason:NativeFinisherReason,
  options:{simulated?:boolean;now?:number}={},
):NativeFinisherHandoff {
  if(!state.store.verifyAudit().valid){
    throw new SafeError('AUDIT_INVALID',t("errors.AUDIT_INVALID"));
  }
  const {hash:grantSha256}=state.grant(grantId);
  const tasks=state.tasks(grantId);
  if(!tasks.length){
    throw new SafeError('FINISHER_NO_ADMITTED_TASKS',t("errors.FINISHER_NO_ADMITTED_TASKS"));
  }
  const admittedBindings:Record<string,string>={};
  for(const t of tasks){
    state.verifyBinding(grantId,t.taskId);
    admittedBindings[t.taskId]=t.binding;
  }
  const inheritedTaskIds=tasks
    .filter(t=>t.state==='queued'||t.state==='waiting_quota')
    .map(t=>t.taskId);
  const admittedTaskKeys=tasks.map(t=>t.key);
  const core={
    grantId,
    grantSha256,
    reason,
    simulated:options.simulated===true,
    inheritedTaskIds,
    admittedTaskKeys,
    admittedBindings,
    newWork:false as const,
    authority:'existing-bound-tasks-only' as const,
  };
  return {
    version:1,
    ...core,
    createdAt:new Date(options.now??Date.now()).toISOString(),
    manifestSha256:sha(core),
  };
}

/**
 * Verifies before every task step executed under the Finisher that:
 * 1. The grant itself has not changed (`grantSha256`).
 * 2. No new tasks were added after Finisher took over.
 * 3. `taskId` is in the frozen inherited set and its binding still verifies identically.
 */
export function assertFinisherTaskScope(
  handoff:NativeFinisherHandoff,
  state:NativeGrantState,
  grantId:string,
  taskId:string,
):void {
  if(handoff.grantId!==grantId||handoff.newWork!==false||handoff.authority!=='existing-bound-tasks-only'){
    throw new SafeError('FINISHER_SCOPE_DENIED',t("errors.FINISHER_SCOPE_DENIED"));
  }
  const {hash:grantSha256}=state.grant(grantId);
  if(grantSha256!==handoff.grantSha256){
    throw new SafeError('FINISHER_SCOPE_DENIED',t("errors.FINISHER_SCOPE_DENIED.2"));
  }
  const tasks=state.tasks(grantId);
  const expectedIds=Object.keys(handoff.admittedBindings);
  if(tasks.length!==expectedIds.length||tasks.some(t=>handoff.admittedBindings[t.taskId]!==t.binding)){
    throw new SafeError('FINISHER_SCOPE_DENIED',t("errors.FINISHER_SCOPE_DENIED.3"));
  }
  if(!handoff.inheritedTaskIds.includes(taskId)){
    throw new SafeError('FINISHER_SCOPE_DENIED',t("errors.FINISHER_SCOPE_DENIED.4"));
  }
  state.verifyBinding(grantId,taskId);
}

/** Deterministic Host explanation in Turkish for console, report, overnight summary, and dashboard. */
export function formatFinisherExplanationTr(input:{
  reason:NativeFinisherReason;
  simulated:boolean;
  acceptedCount:number;
  totalAdmitted:number;
}):string {
  const simPrefix=input.simulated?t("finisher.1"):'';
  const cause=
    input.reason==='CEO_SIMULATED_UNAVAILABLE'
      ?t("finisher.2")
      :input.reason==='CEO_REPEATED_FAILURE'
        ?t("finisher.3")
        :input.reason==='CEO_QUOTA_UNAVAILABLE'
          ?t("finisher.4")
          :t("finisher.5");
  return t("finisher.6", { p0: simPrefix, p1: cause, p2: input.acceptedCount, p3: input.totalAdmitted });
}

export function formatSimulatedCeoBanner(mode:SimulateCeoUnavailableMode):string {
  return t("finisher.7", { p0: mode });
}
