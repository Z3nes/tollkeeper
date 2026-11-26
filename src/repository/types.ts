// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import type { Effort,ExecutionProvider,Role,TestCase } from '../types.ts';
export interface RepoFile {path:string;sha256:string;bytes:number;}
export interface RepositorySummary {
  fileCount:number;totalBytes:number;languages:string[];frameworks:string[];buildSystems:string[];testFrameworks:string[];
  manifests:string[];configuration:string[];documentation:string[];scriptNames:string[];truncated:boolean;excluded:number;sourceDigest:string;
}
export interface Inspection {summary:RepositorySummary;files:RepoFile[];}
export interface SourceRegistration {id:string;root:{kind:'project-relative'|'absolute';path:string};owner:string;inspection:Inspection;}
export type RepoOperation={kind:'create'|'replace'|'delete';path:string;expectedHash:string|null;content:string}|
  {kind:'patch';path:string;expectedHash:string;edits:{before:string;after:string}[]};
export interface RepoRoute {provider:ExecutionProvider;model:string;effort:Effort;pool?:string;}
export interface RepoTaskScope {
  paths:string[];deletePaths:string[];commandIds:string[];models:RepoRoute[];maxRepairRounds:number;maxModelCalls:number;maxTaskMs?:number;verification:'tests-required'|'build-only';
}
export interface RepoPlan {summary:string;supported:boolean;reason:string;category:string;complexity:'low'|'medium'|'high';risk:'low'|'medium'|'high';
  assignments:Record<'worker'|'tester'|'reviewer',RepoRoute>;workItems:{id:string;instructions:string;paths:string[];acceptance:string[]}[];}
export interface RepoWorker {summary:string;operations:RepoOperation[];risks:string[];}
export interface RepoTester {summary:string;commands:string[];limitations:string[];cases?:TestCase[];}
export interface CommandSpec {id:string;kind:'build'|'test';executable:string;args:string[];cwd:string;timeoutMs:number;report?:{format:'junit';path:string};}
export interface ExecutionProfile {id:string;family:'node'|'java'|'unreal'|'custom';image:string;commands:CommandSpec[];
  memoryMb:number;cpus:number;pids:number;maxOutputBytes:number;isolation:'docker-linux'|'quickjs-wasm';}
export interface BuildEvidence {commandId:string;kind:'build'|'test';status:'passed'|'failed'|'timeout'|'cancelled'|'unsupported';
  exitCode:number|null;durationMs:number;outputBytes:number;tests:number|null;failed:number|null;sourceDigest:string;runner:'docker-linux'|'quickjs-wasm'|'fixture';code:string|null;}
export interface RepositoryCheckpoint {version:1;round:number;phase:string;calls:Record<string,unknown>;sessions:string[];
  evidence:Record<string,BuildEvidence[]>;cooldowns:Partial<Record<ExecutionProvider,string>>;finisherId:string|null;}
export type RepositoryRole=Role;
