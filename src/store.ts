// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from './i18n/index.ts';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { digest, id, jsonSafe, confined, inside, safeRelative, SafeError, assertUnlinked } from './security.ts';
import type { Confirmation, ExecutionProvider, Role, Status, Usage } from './types.ts';

export const SCHEMA_VERSION=6;
// Optional, irreversible process-local scope for the deterministic smoke child.
// Ordinary Host processes are unchanged; no environment variable can set or clear it.
let boundStoreRoot:string|null=null;
export function bindStoreRootForProcess(root:string):void {
  if(!path.isAbsolute(root))throw new SafeError('STORE_ROOT_DENIED',t("errors.STORE_ROOT_DENIED"));
  const resolved=path.resolve(root);
  if(boundStoreRoot!==null&&boundStoreRoot!==resolved)throw new SafeError('STORE_ROOT_DENIED',t("errors.STORE_ROOT_DENIED.2"));
  boundStoreRoot=resolved;
}
const FINISHER_DDL=`
  CREATE TABLE IF NOT EXISTS finisher_handoffs (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, manifest_json TEXT NOT NULL, manifest_hash TEXT NOT NULL);
  CREATE TRIGGER IF NOT EXISTS handoff_no_update BEFORE UPDATE ON finisher_handoffs BEGIN SELECT RAISE(ABORT,'immutable handoff'); END;
  CREATE TRIGGER IF NOT EXISTS handoff_no_delete BEFORE DELETE ON finisher_handoffs BEGIN SELECT RAISE(ABORT,'immutable handoff'); END;
  CREATE TABLE IF NOT EXISTS finisher_runs (id TEXT PRIMARY KEY REFERENCES finisher_handoffs(id), status TEXT NOT NULL, ended_at TEXT, results_json TEXT);
  CREATE TABLE IF NOT EXISTS finisher_tasks (handoff_id TEXT NOT NULL REFERENCES finisher_handoffs(id),task_id TEXT NOT NULL REFERENCES tasks(id),
    status TEXT NOT NULL DEFAULT 'pending',result_json TEXT,PRIMARY KEY(handoff_id,task_id));
  CREATE TABLE IF NOT EXISTS execution_authority (singleton INTEGER PRIMARY KEY CHECK(singleton=1),mode TEXT NOT NULL, handoff_id TEXT REFERENCES finisher_handoffs(id));
  INSERT OR IGNORE INTO execution_authority VALUES(1,'primary',NULL);`;
/** v5: model/effort routing; v6 adds restricted handoffs without rewriting earlier attempts or audit rows. */
const ATTEMPT_ROUTING_COLUMNS=[['effort','TEXT'],['requested_model','TEXT'],['requested_effort','TEXT'],['confirmed_model','TEXT'],
  ['confirmed_effort','TEXT'],['confirmation_source','TEXT'],['routing_id','TEXT']] as const;
export interface RoutingRecord {
  role:Role; stepId:string; round:number; retry:number; actor:string;
  requested:{provider:string;model:string;effort:string}; provider:ExecutionProvider; model:string; effort:string;
  rationale:unknown; quota:unknown;
}
/** Consecutive hard-crashed resumes at the same checkpoint position before a task is blocked instead of retried. */
export const MAX_STALLED_RESUMES=3;
export interface TaskError { code:string; message:string; stage?:string; [key:string]:unknown; }
export interface MigrationResult {
  from:number; to:number; tasks:number;
  rebased:{taskId:string;from:string;to:string;status:string;presentAtCurrentRoot:boolean}[];
  unportable:{taskId:string;workspace:string}[];
  auditRowsBefore:number; auditHeadPreserved:boolean;
}
const isAbsoluteAnywhere=(value:string)=>path.win32.isAbsolute(value)||path.posix.isAbsolute(value);

/**
 * Root-independent form of a task workspace. Task workspaces are `workspaces/<taskId>` under whatever root the
 * project currently lives at, so a recorded absolute path from another drive or folder is rebased by its tail.
 * Returns null when the path cannot be expressed relative to the project (it is then left untouched and unusable
 * for resume). The result is only a label: every use is re-validated by `confined` against the current root.
 */
export function portableWorkspace(root:string,taskId:string,stored:string):string|null {
  if(!isAbsoluteAnywhere(stored))return stored;
  const canonical='workspaces/'+taskId;
  try{safeRelative(canonical);}catch{return null;}
  if(stored.replaceAll('\\','/').endsWith('/'+canonical))return canonical;
  if(!inside(root,stored))return null;
  const relative=path.relative(path.resolve(root),path.resolve(stored)).replaceAll('\\','/');
  return relative===''?'.':relative;
}

export class Store {
  readonly db: DatabaseSync;
  readonly root: string;
  private atomicDepth=0;
  /** Set when this open performed a schema/data migration. */
  migration: MigrationResult|null=null;
  constructor(root: string) {
    if(boundStoreRoot!==null&&path.resolve(root)!==boundStoreRoot)
      throw new SafeError('STORE_ROOT_DENIED',t("errors.STORE_ROOT_DENIED.3"));
    assertUnlinked(root);
    this.root = root;
    const dir = confined(root, '.state');
    fs.mkdirSync(dir, {recursive:true, mode:0o700});
    for (const suffix of ['','-wal','-shm']) assertUnlinked(path.join(dir, 'orchestrator.sqlite' + suffix));
    this.db = new DatabaseSync(path.join(dir, 'orchestrator.sqlite'));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, objective TEXT NOT NULL, mode TEXT NOT NULL,
        status TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT, duration_ms INTEGER, workspace TEXT NOT NULL, summary TEXT,
        workspace_origin TEXT, error_json TEXT, resume_marker TEXT, resume_count INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS attempts (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id),
        role TEXT NOT NULL, step_id TEXT NOT NULL, round INTEGER NOT NULL, retry INTEGER NOT NULL,
        provider TEXT NOT NULL, model TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT, duration_ms INTEGER,
        status TEXT NOT NULL, error_code TEXT, session_id TEXT, usage_json TEXT NOT NULL,
        ${ATTEMPT_ROUTING_COLUMNS.map(([name,ddl])=>name+' '+ddl).join(', ')});
      CREATE TABLE IF NOT EXISTS routing_decisions (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id),
        role TEXT NOT NULL, step_id TEXT NOT NULL, round INTEGER NOT NULL, retry INTEGER NOT NULL, actor TEXT NOT NULL,
        requested_provider TEXT NOT NULL, requested_model TEXT NOT NULL, requested_effort TEXT NOT NULL,
        provider TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
        rationale_json TEXT NOT NULL, quota_json TEXT NOT NULL, created_at TEXT NOT NULL,
        attempt_id TEXT, outcome TEXT, error_code TEXT);
      CREATE INDEX IF NOT EXISTS routing_task ON routing_decisions(task_id);
      CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id),
        attempt_id TEXT REFERENCES attempts(id), role TEXT NOT NULL, round INTEGER NOT NULL,
        created_at TEXT NOT NULL, payload_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS quota_snapshots (id TEXT PRIMARY KEY, task_id TEXT REFERENCES tasks(id),
        attempt_id TEXT REFERENCES attempts(id), phase TEXT NOT NULL, created_at TEXT NOT NULL, payload_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS actions (seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT,
        created_at TEXT NOT NULL, kind TEXT NOT NULL, detail_json TEXT NOT NULL, previous_hash TEXT NOT NULL, hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS model_checks (id TEXT PRIMARY KEY, task_id TEXT, attempt_id TEXT,
        created_at TEXT NOT NULL, payload_json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS attempt_task ON attempts(task_id);
      CREATE INDEX IF NOT EXISTS action_task ON actions(task_id);
      CREATE TABLE IF NOT EXISTS checkpoints (task_id TEXT PRIMARY KEY REFERENCES tasks(id), updated_at TEXT NOT NULL, payload_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS file_operations (task_id TEXT NOT NULL, operation_id TEXT NOT NULL, path TEXT NOT NULL, kind TEXT NOT NULL,
        before_hash TEXT, after_hash TEXT, status TEXT NOT NULL, PRIMARY KEY(task_id,operation_id));
      CREATE TABLE IF NOT EXISTS consumption_estimates (provider TEXT NOT NULL,model TEXT NOT NULL,role TEXT NOT NULL,
        percentage_points REAL NOT NULL,samples INTEGER NOT NULL,exclusive_measurement INTEGER NOT NULL,measured_at TEXT NOT NULL,
        PRIMARY KEY(provider,model,role));
      CREATE TABLE IF NOT EXISTS task_profiles (task_id TEXT PRIMARY KEY REFERENCES tasks(id),category TEXT NOT NULL,complexity TEXT NOT NULL,label_source TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS performance_outcomes (task_id TEXT NOT NULL REFERENCES tasks(id),round INTEGER NOT NULL,
        test_passed INTEGER NOT NULL,tests_total INTEGER NOT NULL,tests_passed INTEGER NOT NULL,
        review_passed INTEGER NOT NULL,PRIMARY KEY(task_id,round));`);
    const version=this.schemaVersion();
    if(version>SCHEMA_VERSION){this.db.close();throw new SafeError('SCHEMA_TOO_NEW',t("errors.SCHEMA_TOO_NEW"));}
    if(version<SCHEMA_VERSION){
      try{this.migration=this.migrate();}catch(e){this.db.close();throw e;}
    }
  }
  schemaVersion():number { return Number((this.db.prepare('PRAGMA user_version').get() as {user_version:number}).user_version); }

  /**
   * v3 -> v4 -> v5 -> v6. One IMMEDIATE transaction: either every change below is committed together with the new
   * user_version, or nothing is. Re-running is a no-op (version check inside the transaction; path rebasing only
   * touches absolute paths; columns are added only when absent).
   * Existing audit rows are never rewritten: old absolute paths stay in history, in `workspace_origin`, and in the
   * appended `migration.*` rows. The chain head from before the migration must still be in place before commit.
   */
  private migrate():MigrationResult {
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const from=this.schemaVersion();
      const taskCount=()=>Number((this.db.prepare('SELECT COUNT(*) n FROM tasks').get() as {n:number}).n);
      const head=this.db.prepare('SELECT seq,hash FROM actions ORDER BY seq DESC LIMIT 1').get() as {seq:number;hash:string}|undefined;
      const result:MigrationResult={from,to:SCHEMA_VERSION,tasks:taskCount(),rebased:[],unportable:[],auditRowsBefore:Number((this.db.prepare('SELECT COUNT(*) n FROM actions').get() as {n:number}).n),auditHeadPreserved:true};
      if(from>=SCHEMA_VERSION){this.db.exec('COMMIT');return result;}
      this.db.exec(FINISHER_DDL);
      if(head&&!this.verifyAudit().valid)throw new SafeError('MIGRATION_FAILED',t("errors.MIGRATION_FAILED"));
      const columns=new Set((this.db.prepare('PRAGMA table_info(tasks)').all() as {name:string}[]).map(c=>c.name));
      for(const [name,ddl] of [['workspace_origin','TEXT'],['error_json','TEXT'],['resume_marker','TEXT'],['resume_count','INTEGER NOT NULL DEFAULT 0']] as const)
        if(!columns.has(name))this.db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${ddl}`);
      // v4 -> v5 is additive only. Earlier attempts keep NULL: their effort was fixed at "low" and never recorded per attempt.
      const attemptColumns=new Set((this.db.prepare('PRAGMA table_info(attempts)').all() as {name:string}[]).map(c=>c.name));
      for(const [name,ddl] of ATTEMPT_ROUTING_COLUMNS)if(!attemptColumns.has(name))this.db.exec(`ALTER TABLE attempts ADD COLUMN ${name} ${ddl}`);
      const rows=this.db.prepare('SELECT id,status,workspace FROM tasks ORDER BY started_at,rowid').all() as {id:string;status:string;workspace:string}[];
      for(const t of rows){
        const portable=portableWorkspace(this.root,t.id,t.workspace);
        if(portable===t.workspace)continue;
        if(portable===null){
          this.db.prepare('UPDATE tasks SET workspace_origin=? WHERE id=?').run(t.workspace,t.id);
          this.appendAudit(t.id,'migration.workspace_unportable',{recorded:t.workspace,status:t.status});
          result.unportable.push({taskId:t.id,workspace:t.workspace});continue;
        }
        const present=portable!=='.'&&fs.existsSync(path.resolve(this.root,portable));
        this.db.prepare('UPDATE tasks SET workspace=?,workspace_origin=? WHERE id=?').run(portable,t.workspace,t.id);
        this.appendAudit(t.id,'migration.workspace_rebased',{from:t.workspace,to:portable,status:t.status,presentAtCurrentRoot:present});
        result.rebased.push({taskId:t.id,from:t.workspace,to:portable,status:t.status,presentAtCurrentRoot:present});
      }
      // A brand-new database has nothing to report; keep its audit log starting with real activity.
      if(from>0||rows.length>0)this.appendAudit(null,'migration.schema',{from,to:SCHEMA_VERSION,tasks:rows.length,rebased:result.rebased.length,unportable:result.unportable.length});
      this.db.exec('PRAGMA user_version='+SCHEMA_VERSION);
      // Validation before commit.
      if(taskCount()!==result.tasks)throw new SafeError('MIGRATION_FAILED',t("errors.MIGRATION_FAILED.2"));
      for(const r of result.rebased){
        const row=this.db.prepare('SELECT workspace,workspace_origin FROM tasks WHERE id=?').get(r.taskId) as {workspace:string;workspace_origin:string};
        if(row.workspace!==r.to||row.workspace_origin!==r.from||isAbsoluteAnywhere(row.workspace))throw new SafeError('MIGRATION_FAILED',t("errors.MIGRATION_FAILED.3"));
        if(row.workspace!=='.')safeRelative(row.workspace);
      }
      if(head){
        const still=this.db.prepare('SELECT hash FROM actions WHERE seq=?').get(head.seq) as {hash:string}|undefined;
        const earlier=Number((this.db.prepare('SELECT COUNT(*) n FROM actions WHERE seq<=?').get(head.seq) as {n:number}).n);
        result.auditHeadPreserved=still?.hash===head.hash&&earlier===result.auditRowsBefore;
        if(!result.auditHeadPreserved)throw new SafeError('MIGRATION_FAILED',t("errors.MIGRATION_FAILED.4"));
      }
      if(!this.verifyAudit().valid)throw new SafeError('MIGRATION_FAILED',t("errors.MIGRATION_FAILED.5"));
      if(this.schemaVersion()!==SCHEMA_VERSION)throw new SafeError('MIGRATION_FAILED',t("errors.MIGRATION_FAILED.6"));
      this.db.exec('COMMIT');
      return result;
    }catch(e){
      try{this.db.exec('ROLLBACK');}catch{/* already rolled back */}
      if(e instanceof SafeError)throw e;
      throw new SafeError('MIGRATION_FAILED',t("errors.MIGRATION_FAILED.7"));
    }
  }

  /** Appends one hash-chained row. The caller owns the surrounding transaction. */
  private appendAudit(taskId: string | null, kind: string, detail: unknown): void {
    const previous = this.db.prepare('SELECT hash FROM actions ORDER BY seq DESC LIMIT 1').get() as {hash:string} | undefined;
    const at = new Date().toISOString(); const data = jsonSafe(detail); const prev = previous?.hash ?? '';
    const hash = digest(JSON.stringify([taskId,at,kind,data,prev]));
    this.db.prepare('INSERT INTO actions(task_id,created_at,kind,detail_json,previous_hash,hash) VALUES(?,?,?,?,?,?)').run(taskId,at,kind,data,prev,hash);
  }
  audit(taskId: string | null, kind: string, detail: unknown): void {
    if(this.atomicDepth){this.appendAudit(taskId,kind,detail);return;}
    this.db.exec('BEGIN IMMEDIATE');
    try { this.appendAudit(taskId,kind,detail); this.db.exec('COMMIT'); }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  /** New host ledgers commit policy effects and their audit records together. No external work inside. */
  atomic<T>(operation:()=>T):T {
    if(this.atomicDepth)return operation();
    this.db.exec('BEGIN IMMEDIATE');this.atomicDepth++;
    try{const result=operation();this.db.exec('COMMIT');return result;}
    catch(e){this.db.exec('ROLLBACK');throw e;}
    finally{this.atomicDepth--;}
  }
  verifyAudit(): {valid:boolean; count:number} {
    const rows = this.db.prepare('SELECT * FROM actions ORDER BY seq').all() as Record<string,any>[];
    let previous = '';
    for (const r of rows) {
      if (r.previous_hash !== previous || r.hash !== digest(JSON.stringify([r.task_id,r.created_at,r.kind,r.detail_json,previous]))) return {valid:false,count:rows.length};
      previous = r.hash;
    }
    return {valid:true,count:rows.length};
  }
  /** The workspace is stored root-relative so the project folder can be moved without invalidating tasks. */
  createTask(taskId:string, objective:string, mode:string, workspace:string):void {
    const stored=portableWorkspace(this.root,taskId,workspace)??workspace;
    this.db.prepare('INSERT INTO tasks(id,objective,mode,status,started_at,workspace) VALUES(?,?,?,?,?,?)')
      .run(taskId,objective,mode,'running',new Date().toISOString(),stored);
    this.audit(taskId,'task.created',{mode,workspace:stored});
  }
  finishTask(taskId:string,status:Status,summary:string,error:TaskError|null=null):void {
    const row = this.task(taskId); const at = new Date().toISOString();
    const errorJson=error?jsonSafe({...error,at}):null;
    this.db.prepare('UPDATE tasks SET status=?,summary=?,ended_at=?,duration_ms=?,error_json=? WHERE id=?')
      .run(status,jsonSafe(summary).slice(1,-1),at,Date.parse(at)-Date.parse(row.started_at),errorJson,taskId);
    this.audit(taskId,'task.'+status,error?{summary,error}:{summary});
  }
  /** `routing` carries what was requested and what is being passed to the CLI for this attempt. */
  startAttempt(taskId:string, role:Role, stepId:string, round:number, retry:number, provider:ExecutionProvider, model:string, usage:Usage,
    routing:{effort:string;requestedModel:string;requestedEffort:string;routingId:string}|null=null):string {
    const attemptId=id();
    this.db.prepare('INSERT INTO attempts(id,task_id,role,step_id,round,retry,provider,model,started_at,status,usage_json,effort,requested_model,requested_effort,routing_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(attemptId,taskId,role,stepId,round,retry,provider,model,new Date().toISOString(),'running',jsonSafe(usage),
        routing?.effort??null,routing?.requestedModel??null,routing?.requestedEffort??null,routing?.routingId??null);
    if(routing)this.db.prepare('UPDATE routing_decisions SET attempt_id=? WHERE id=?').run(attemptId,routing.routingId);
    this.audit(taskId,'attempt.started',{attemptId,role,stepId,round,retry,provider,model,effort:routing?.effort??null,routingId:routing?.routingId??null});
    return attemptId;
  }
  /**
   * `confirmed` is what the CLI's own metadata reported, or null/none when it reported nothing. A missing confirmation
   * is stored as missing; the requested value is never copied into the confirmed columns.
   */
  finishAttempt(attemptId:string,status:string,usage:Usage,sessionId:string|null,errorCode:string|null,confirmed:Confirmation|null=null):void {
    const row=this.db.prepare('SELECT started_at, task_id, routing_id FROM attempts WHERE id=?').get(attemptId) as Record<string,string>;
    const at=new Date().toISOString();
    this.db.prepare('UPDATE attempts SET ended_at=?,duration_ms=?,status=?,usage_json=?,session_id=?,error_code=?,confirmed_model=?,confirmed_effort=?,confirmation_source=? WHERE id=?')
      .run(at,Date.parse(at)-Date.parse(row.started_at),status,jsonSafe(usage),sessionId,errorCode,confirmed?.model??null,confirmed?.effort??null,confirmed?.source??'none',attemptId);
    if(row.routing_id)this.db.prepare('UPDATE routing_decisions SET outcome=?,error_code=? WHERE id=?').run(status,errorCode,row.routing_id);
    this.audit(row.task_id,'attempt.'+status,{attemptId,errorCode,usage,confirmed:confirmed??{model:null,effort:null,source:'none'}});
  }
  /** One row per routing decision, including the ones made for retries and provider fallbacks. */
  routingDecision(taskId:string,r:RoutingRecord):string {
    const routingId=id();
    this.db.prepare('INSERT INTO routing_decisions(id,task_id,role,step_id,round,retry,actor,requested_provider,requested_model,requested_effort,provider,model,effort,rationale_json,quota_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(routingId,taskId,r.role,r.stepId,r.round,r.retry,r.actor,r.requested.provider,r.requested.model,r.requested.effort,r.provider,r.model,r.effort,
        jsonSafe(r.rationale),jsonSafe(r.quota),new Date().toISOString());
    this.audit(taskId,'routing.decision',{routingId,...r});
    return routingId;
  }
  report(taskId:string,attemptId:string|null,role:string,round:number,payload:unknown):void {
    this.db.prepare('INSERT INTO reports VALUES(?,?,?,?,?,?,?)').run(id(),taskId,attemptId,role,round,new Date().toISOString(),jsonSafe(payload));
    this.audit(taskId,'report.saved',{attemptId,role,round});
  }
  snapshot(taskId:string|null,attemptId:string|null,phase:string,payload:unknown):void {
    this.db.prepare('INSERT INTO quota_snapshots VALUES(?,?,?,?,?,?)').run(id(),taskId,attemptId,phase,new Date().toISOString(),jsonSafe(payload));
    this.audit(taskId,'quota.'+phase,{attemptId,payload});
  }
  modelCheck(taskId:string,attemptId:string,payload:unknown):void {
    this.db.prepare('INSERT INTO model_checks VALUES(?,?,?,?,?)').run(id(),taskId,attemptId,new Date().toISOString(),jsonSafe(payload));
  }
  task(taskId:string):Record<string,any> {
    const row=this.db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
    if (!row) throw new SafeError('TASK_NOT_FOUND',t("errors.TASK_NOT_FOUND"));
    return row;
  }
  checkpoint(taskId:string,payload:unknown):void {
    this.db.prepare('INSERT INTO checkpoints VALUES(?,?,?) ON CONFLICT(task_id) DO UPDATE SET updated_at=excluded.updated_at,payload_json=excluded.payload_json')
      .run(taskId,new Date().toISOString(),jsonSafe(payload));
  }
  /** Null when no checkpoint exists; CHECKPOINT_INVALID when one exists but cannot be read. */
  loadCheckpoint<T>(taskId:string):T|null {
    const row=this.db.prepare('SELECT payload_json FROM checkpoints WHERE task_id=?').get(taskId) as {payload_json:string}|undefined;
    if(!row)return null;
    try{return JSON.parse(row.payload_json);}catch{throw new SafeError('CHECKPOINT_INVALID',t("errors.CHECKPOINT_INVALID"));}
  }
  /** How many consecutive resumes already started from exactly this checkpoint position without finishing cleanly. */
  stalledResumes(taskId:string,marker:string):number {
    const row=this.task(taskId);
    return row.resume_marker===marker?Number(row.resume_count??0):0;
  }
  markRunning(taskId:string,marker:string):void {
    const count=this.stalledResumes(taskId,marker)+1;
    this.db.prepare("UPDATE tasks SET status='running', ended_at=NULL, resume_marker=?, resume_count=? WHERE id=?").run(marker,count,taskId);
    this.audit(taskId,'task.resumed',{marker,consecutiveResumesAtThisPosition:count});
  }
  /** Called when a run ends in an orderly way (any status); only hard crashes leave the counter standing. */
  clearResume(taskId:string):void {
    this.db.prepare('UPDATE tasks SET resume_marker=NULL, resume_count=0 WHERE id=?').run(taskId);
  }
  pending():Record<string,any>[] { return this.db.prepare("SELECT * FROM tasks WHERE status IN ('running','waiting_quota','interrupted') ORDER BY started_at").all(); }
  detail(taskId:string):Record<string,any> {
    let checkpoint:unknown;try{checkpoint=this.loadCheckpoint(taskId);}catch{checkpoint={unreadable:true};}
    return {task:this.task(taskId),attempts:this.db.prepare('SELECT * FROM attempts WHERE task_id=? ORDER BY started_at,rowid').all(taskId),
      reports:this.db.prepare('SELECT * FROM reports WHERE task_id=? ORDER BY rowid').all(taskId),
      quota:this.db.prepare('SELECT * FROM quota_snapshots WHERE task_id=? ORDER BY rowid').all(taskId),
      modelChecks:this.db.prepare('SELECT * FROM model_checks WHERE task_id=? ORDER BY rowid').all(taskId),
      routing:this.db.prepare('SELECT * FROM routing_decisions WHERE task_id=? ORDER BY rowid').all(taskId),
      authority:this.authority(),finisher:this.db.prepare(`SELECT h.id,h.created_at,h.manifest_hash,r.status run_status,r.ended_at,t.status task_status,t.result_json
        FROM finisher_tasks t JOIN finisher_handoffs h ON h.id=t.handoff_id JOIN finisher_runs r ON r.id=h.id WHERE t.task_id=? ORDER BY h.rowid`).all(taskId),checkpoint};
  }
  list():unknown[] { return this.db.prepare('SELECT id,mode,status,started_at,duration_ms,summary,error_json FROM tasks ORDER BY started_at DESC LIMIT 50').all(); }
  recover():void {
    for (const row of this.db.prepare("SELECT id FROM tasks WHERE status='running'").all()) {
      this.finishTask(String(row.id),'interrupted',t("store.1"),{code:'PROCESS_INTERRUPTED',message:'Process ended before the task finished.',stage:'recover'});
      this.db.prepare("UPDATE attempts SET status='interrupted', error_code='PROCESS_INTERRUPTED',ended_at=? WHERE task_id=? AND status='running'")
        .run(new Date().toISOString(),row.id!);
    }
  }
  close():void { this.db.close(); }
  authority():{mode:'primary'|'finisher'|'awaiting_ceo';handoffId:string|null} {
    const r=this.db.prepare('SELECT mode,handoff_id FROM execution_authority WHERE singleton=1').get() as any;
    return {mode:r.mode,handoffId:r.handoff_id};
  }
  handoff<T>(handoffId:string):T {
    const r=this.db.prepare('SELECT manifest_json,manifest_hash FROM finisher_handoffs WHERE id=?').get(handoffId) as any;
    if(!r||digest(r.manifest_json)!==r.manifest_hash)throw new SafeError('FINISHER_MANIFEST_INVALID',t("errors.FINISHER_MANIFEST_INVALID"));
    return JSON.parse(r.manifest_json);
  }
  /** The controller holds run.lock. Manifest, ownership and audit are committed together. */
  activateFinisher(manifest:{id:string;tasks:{taskId:string}[]}):void {
    this.db.exec('BEGIN IMMEDIATE');
    try{
      if(this.authority().mode!=='primary')throw new SafeError('FINISHER_ALREADY_ACTIVE',t("errors.FINISHER_ALREADY_ACTIVE"));
      const json=jsonSafe(manifest);
      this.db.prepare('INSERT INTO finisher_handoffs VALUES(?,?,?,?)').run(manifest.id,new Date().toISOString(),json,digest(json));
      this.db.prepare("INSERT INTO finisher_runs(id,status) VALUES(?,'active')").run(manifest.id);
      for(const t of manifest.tasks)this.db.prepare('INSERT INTO finisher_tasks(handoff_id,task_id) VALUES(?,?)').run(manifest.id,t.taskId);
      this.db.prepare("UPDATE execution_authority SET mode='finisher',handoff_id=? WHERE singleton=1").run(manifest.id);
      this.appendAudit(null,'finisher.activated',{handoffId:manifest.id,manifestHash:digest(json),tasks:manifest.tasks.map(t=>t.taskId),authority:'inherited-tasks-only'});
      this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  finisherTasks(handoffId:string):{task_id:string;status:string;result_json:string|null}[] {
    return this.db.prepare('SELECT task_id,status,result_json FROM finisher_tasks WHERE handoff_id=? ORDER BY rowid').all(handoffId) as any;
  }
  settleFinisherTask(handoffId:string,taskId:string,status:'completed'|'blocked'|'suspended',result:unknown):void {
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const changed=this.db.prepare("UPDATE finisher_tasks SET status=?,result_json=? WHERE handoff_id=? AND task_id=? AND status='pending'").run(status,jsonSafe(result),handoffId,taskId).changes;
      if(changed)this.appendAudit(taskId,'finisher.task_settled',{handoffId,status,result});
      this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  stopFinisher(handoffId:string):void {
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const a=this.authority();
      if(a.mode==='awaiting_ceo'&&a.handoffId===handoffId){this.db.exec('COMMIT');return;}
      if(a.mode!=='finisher'||a.handoffId!==handoffId||this.finisherTasks(handoffId).some(t=>t.status==='pending'))throw new SafeError('FINISHER_STATE_INVALID',t("errors.FINISHER_STATE_INVALID"));
      const results=this.finisherTasks(handoffId);
      this.db.prepare("UPDATE finisher_runs SET status='stopped',ended_at=?,results_json=? WHERE id=?").run(new Date().toISOString(),jsonSafe(results),handoffId);
      this.db.prepare("UPDATE execution_authority SET mode='awaiting_ceo' WHERE singleton=1").run();
      this.appendAudit(null,'finisher.stopped',{handoffId,results,executionOwnership:'released',newWork:'waiting_for_verified_original_ceo'});
      this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  restorePrimary(handoffId:string,evidence:unknown):void {
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const a=this.authority();
      if(a.mode!=='awaiting_ceo'||a.handoffId!==handoffId)throw new SafeError('FINISHER_STATE_INVALID',t("errors.FINISHER_STATE_INVALID.2"));
      this.db.prepare("UPDATE execution_authority SET mode='primary',handoff_id=NULL WHERE singleton=1").run();
      this.appendAudit(null,'finisher.ceo_restored',{handoffId,evidence});this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
}

export function acquireLock(root:string,kind:'run'|'controller'='run'):()=>void {
  const state=confined(root,'.state'); fs.mkdirSync(state,{recursive:true});
  const lock=confined(root,'.state/'+kind+'.lock');
  try { const fd=fs.openSync(lock,'wx'); fs.writeFileSync(fd,JSON.stringify({pid:process.pid})); fs.closeSync(fd); }
  catch (e:any) {
    if (e.code!=='EEXIST') throw e;
    let pid:number;
    try { pid=JSON.parse(fs.readFileSync(lock,'utf8')).pid; } catch { throw new SafeError('LOCK_INVALID',t("errors.LOCK_INVALID")); }
    try { process.kill(pid,0); throw new SafeError('BUSY',t("errors.BUSY")); }
    catch (cause:any) {
      if (cause.code!=='ESRCH') throw cause;
      fs.unlinkSync(lock); return acquireLock(root,kind);
    }
  }
  return ()=>{ assertUnlinked(lock); fs.unlinkSync(lock); };
}
