// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * Deterministic report of one native Worker run. Built only from Host-side facts: the collector's verdict, the Host's
 * manifests and classification, the Host's own command results, and identifiers. The same inputs always produce the
 * same bytes. No command text, command output, file content or path outside the workspace appears in it.
 */
import {createHash} from 'node:crypto';
import type {NativeSessionEvidence} from './exec-events.ts';
import type {ProcessAssessment} from './session.ts';
import type {Delivery,HostVerification} from './verification.ts';

export type NativeTaskStatus='accepted'|'rejected'|'session-failed'|'interrupted'|'blocked';
export interface NativeReportInput {
  taskId:string;mode:'live'|'rehearsal';createdAt:string;
  cli:{version:string;sha256:string;qualification:string};model:string;effort:string;
  workspace:{mode:'clone'|'snapshot';sourceState:string;baselineFiles:number;hasRepository:boolean}|null;
  session:NativeSessionEvidence|null;sessionDurationMs:number|null;processClosed:boolean|null;processes:ProcessAssessment|null;
  verification:HostVerification|null;delivery:Delivery|null;
  sourceUnchanged:boolean|null;workspaceRemoved:boolean;
  quota:{checked:boolean;eligible:boolean|null;reserveIntact:boolean|null};
  blockedCode:string|null;
  /** A Host error after the session slot was spent. It can only make the result worse. */
  internalError:string|null;sessionsSpent:number;
}
export interface NativeReport {
  version:1;kind:'native-worker-run';taskId:string;mode:'live'|'rehearsal';createdAt:string;status:NativeTaskStatus;
  /** True only for a live session whose result the Host accepted. A rehearsal is never a live acceptance. */
  liveAccepted:boolean;reasons:string[];
  cli:NativeReportInput['cli'];model:string;effort:string;workspace:NativeReportInput['workspace'];
  session:null|{outcome:string;reasons:string[];threadId:string|null;turnsCompleted:number;turnsFailed:number;durationMs:number|null;processClosed:boolean|null;
    usage:{inputTokens:number|null;cachedInputTokens:number|null;outputTokens:number|null;reasoningTokens:number|null};usageReported:boolean;
    commands:{total:number;succeeded:number;failed:number;open:number};fileChanges:{total:number;completed:number;failed:number;reportedOutsideWorkspace:number};
    agentMessages:number;transientErrors:number;unknownEvents:number;unknownItems:number;malformedLines:number};
  processes:ProcessAssessment|null;
  verification:null|{passed:boolean;reasons:string[];workspace:HostVerification['workspace'];repositoryUnchanged:boolean;
    accepted:{path:string;kind:string;afterSha256:string|null;bytes:number}[];rejected:{path:string;kind:string;reason:string}[];limitExceeded:string|null;
    commands:{id:string;expectExit:number;exitCode:number|null;passed:boolean}[];stableDuringVerification:boolean;filesAddedByVerification:number};
  delivery:null|{changesSha256:string;files:number;deletions:number;bytes:number};
  sourceUnchanged:boolean|null;workspaceRemoved:boolean;quota:NativeReportInput['quota'];sessionsSpent:number;
  /** Turkish, for the user. Derived from the fields above and nothing else. */
  summary:string[];
}
export function buildNativeReport(input:NativeReportInput):NativeReport {
  const e=input.session,v=input.verification,reasons:string[]=[];
  let status:NativeTaskStatus;
  if(input.blockedCode){status='blocked';reasons.push(input.blockedCode);}
  else if(!e){status='blocked';reasons.push('NO_SESSION');}
  else if(e.outcome==='interrupted'){status='interrupted';reasons.push(...e.reasons);}
  else if(e.outcome!=='completed'||input.processClosed!==true){status='session-failed';reasons.push(...e.reasons,...(input.processClosed===true?[]:['PROCESS_NOT_CLOSED']));}
  else if(!v||!v.passed||!input.delivery||input.sourceUnchanged!==true||(input.processes&&input.processes.unexpectedUnsandboxed.length>0)){
    status='rejected';reasons.push(...(v?v.reasons:['NOT_VERIFIED']),...(input.sourceUnchanged===true?[]:['SOURCE_CHANGED']),...(input.processes&&input.processes.unexpectedUnsandboxed.length?['UNSANDBOXED_PROCESS']:[]),...(v?.passed&&!input.delivery?['NO_DELIVERY']:[]));
  }else status='accepted';
  if(status==='accepted'&&input.mode==='live'&&input.quota.reserveIntact===false){status='rejected';reasons.push('QUOTA_RESERVE_BREACHED');}
  if(input.internalError){if(status==='accepted')status='rejected';reasons.push(input.internalError);}
  const sorted=[...new Set(reasons)].sort();
  const report:NativeReport={version:1,kind:'native-worker-run',taskId:input.taskId,mode:input.mode,createdAt:input.createdAt,status,liveAccepted:status==='accepted'&&input.mode==='live',reasons:sorted,
    cli:input.cli,model:input.model,effort:input.effort,workspace:input.workspace,
    session:e?{outcome:e.outcome,reasons:[...e.reasons].sort(),threadId:e.threadId,turnsCompleted:e.turnsCompleted,turnsFailed:e.turnsFailed,durationMs:input.sessionDurationMs,processClosed:input.processClosed,
      usage:{inputTokens:e.usage.inputTokens,cachedInputTokens:e.usage.cachedInputTokens,outputTokens:e.usage.outputTokens,reasoningTokens:e.usage.reasoningTokens},usageReported:e.usageReported,
      commands:{total:e.commands.length,succeeded:e.commands.filter(c=>c.completed&&c.exitCode===0).length,failed:e.commands.filter(c=>c.completed&&c.exitCode!==0).length,open:e.commands.filter(c=>!c.completed).length},
      fileChanges:{total:e.fileChanges.length,completed:e.fileChanges.filter(f=>f.status==='completed').length,failed:e.fileChanges.filter(f=>f.status==='failed').length,reportedOutsideWorkspace:e.fileChanges.reduce((n,f)=>n+f.outsideWorkspace,0)},
      agentMessages:e.agentMessages,transientErrors:e.transientErrors,unknownEvents:e.unknownEvents,unknownItems:e.unknownItems,malformedLines:e.malformedLines}:null,
    processes:input.processes,
    verification:v?{passed:v.passed,reasons:[...v.reasons].sort(),workspace:v.workspace,repositoryUnchanged:v.repositoryUnchanged,
      accepted:v.changes.accepted.map(c=>({path:c.path,kind:c.kind,afterSha256:c.afterSha256,bytes:c.bytes})),rejected:v.changes.rejected.map(c=>({path:c.path,kind:c.kind,reason:c.reason})),limitExceeded:v.changes.limitExceeded,
      commands:v.commands.map(c=>({id:c.id,expectExit:c.expectExit,exitCode:c.exitCode,passed:c.passed})),stableDuringVerification:v.stableDuringVerification,filesAddedByVerification:v.filesAddedByVerification}:null,
    delivery:input.delivery?{changesSha256:input.delivery.changesSha256,files:input.delivery.files,deletions:input.delivery.deletions,bytes:input.delivery.bytes}:null,
    sourceUnchanged:input.sourceUnchanged,workspaceRemoved:input.workspaceRemoved,quota:input.quota,sessionsSpent:input.sessionsSpent,summary:[]};
  const label:Record<NativeTaskStatus,string>={accepted:'Kabul edildi',rejected:'Reddedildi',['session-failed']:t("report.1"),'interrupted':'Kesildi',blocked:t("report.2")};
  report.summary=[
    'Durum: '+label[status]+(input.mode==='rehearsal'?t("report.3"):'')+(sorted.length?' — '+sorted.join(', '):''),
    'CLI: Codex '+input.cli.version+' ('+input.cli.qualification+'), model '+input.model+' / '+input.effort,
    ...(report.session?['Oturum: '+report.session.outcome+', '+report.session.commands.total+' komut ('+report.session.commands.failed+t("report.4")+report.session.fileChanges.completed+t("report.5")+
      (report.session.usage.inputTokens??'?')+t("report.6")+(report.session.usage.outputTokens??'?')+' token']:[]),
    ...(report.verification?[t("report.7")+(report.verification.passed?t("ui.98"):t("ui.99"))+', '+report.verification.accepted.length+' kabul / '+report.verification.rejected.length+' ret, komutlar '+
      report.verification.commands.filter(c=>c.passed).length+'/'+report.verification.commands.length]:[]),
    ...(report.delivery?['Teslim: '+report.delivery.files+' dosya, '+report.delivery.deletions+' silme, '+report.delivery.bytes+' bayt']:[]),
    t("report.8")+(input.sourceUnchanged===null?t("report.9"):input.sourceUnchanged?'evet':'HAYIR')+t("report.10")+(input.workspaceRemoved?'evet':t("overnight.15"))+'; harcanan oturum: '+input.sessionsSpent];
  return report;
}
/** Canonical bytes and their hash: what the audit ledger anchors. */
export function serializeNativeReport(report:NativeReport):{text:string;sha256:string} {
  const text=JSON.stringify(report,null,2)+'\n';return {text,sha256:createHash('sha256').update(text).digest('hex')};
}
