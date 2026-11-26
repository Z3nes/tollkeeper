// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import fs from 'node:fs';
import path from 'node:path';
import {assertUnlinked} from '../security.ts';

type JobProof={exitCode:number;leftoverOwnProcesses:number;remainingAfterCleanup:number};
type DeliveryReport={outcome:string;code?:string|null;passed?:boolean;hostVerification?:{passed:boolean};
  reviewerVerdict?:string|null;coexistenceError?:string|null;launcherError?:string|null;deliverySha256?:string|null;
  diffPath?:string|null;job?:JobProof|null};

export const isCompletedOutcome=(outcome:string)=>['completed','completed_without_ceo_review','completed_by_finisher'].includes(outcome);

export function verifiedRunPassed(outcome:string,verified:boolean,job:JobProof|null,launcherError:string|null,observed:boolean):boolean {
  return isCompletedOutcome(outcome)&&verified&&observed&&!launcherError&&!!job&&
    job.exitCode===0&&job.leftoverOwnProcesses===0&&job.remainingAfterCleanup===0;
}

/** Read an older Job's Host result without rewriting the historical report. */
export function recoveredDelivery(run:string,report:DeliveryReport):boolean {
  if(report.outcome!=='failed'||report.code!=='GRANT_COMPLETED'||report.passed!==false||
    report.coexistenceError!=='NATIVE_DEMO_USER_PROCESS_CHANGED'||report.launcherError!==null||
    !report.deliverySha256||!report.diffPath||report.reviewerVerdict!=='approve'||report.hostVerification?.passed!==true||
    !verifiedRunPassed('completed',true,report.job??null,null,true))return false;
  try{
    const patch=path.join(run,'delivery.patch');
    assertUnlinked(patch);
    if(!fs.lstatSync(patch).isFile()||!fs.statSync(patch).size)return false;
    const file=path.join(run,'workflow.json');
    assertUnlinked(file);
    const workflow=JSON.parse(fs.readFileSync(file,'utf8')) as DeliveryReport;
    return workflow.outcome==='completed'&&workflow.code==='GRANT_COMPLETED'&&workflow.reviewerVerdict==='approve'&&
      workflow.hostVerification?.passed===true&&workflow.diffPath===report.diffPath&&workflow.deliverySha256===report.deliverySha256;
  }catch{return false;}
}
