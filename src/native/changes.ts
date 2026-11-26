// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import { globMatch } from '../repository/inspection.ts';
import { SafeError, safeRelative } from '../security.ts';
import { aliasKey, assertPattern, assertProtectedPattern, pathNameProblem, repositoryMetadata } from './path-policy.ts';
import type { RepoFile } from '../repository/types.ts';

export type ChangeKind = 'create' | 'modify' | 'delete';
/**
 * Fixed precedence: unsafe-path (shape, safeRelative), protected-path (repository metadata, the grant's protected
 * paths and their look-alikes), unsafe-name (the shared Unicode and Windows-alias name policy), case-collision (two
 * final names that are, or look, the same entry), then delete-not-allowed / out-of-scope.
 */
export type RejectionReason = 'out-of-scope' | 'delete-not-allowed' | 'protected-path' | 'unsafe-path' | 'unsafe-name' | 'case-collision';
export interface Change {
  path: string; kind: ChangeKind; beforeSha256: string | null; afterSha256: string | null; bytes: number;
}
/**
 * `protectedPaths` (optional) are the grant's protected patterns, enforced again at delivery: a change they match, or a
 * change whose alias key they match, is rejected even inside an allowed pattern.
 */
export interface ChangeScope { paths: string[]; deletePaths: string[]; protectedPaths?: string[]; maxFiles: number; maxTotalBytes: number; }
export interface ChangeAssessment {
  accepted: Change[];
  rejected: (Change & { reason: RejectionReason })[];
  limitExceeded: 'files' | 'bytes' | null;
  ok: boolean;
}

const invalid = (): SafeError => new SafeError('CHANGE_INPUT_INVALID', t("errors.CHANGE_INPUT_INVALID"));

function manifestMap(files: RepoFile[]): Map<string, RepoFile> {
  if (!Array.isArray(files)) throw invalid();
  const entries = new Map<string, RepoFile>();
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || typeof file.sha256 !== 'string'
      || file.sha256.length !== 64 || !/^[0-9a-f]{64}$/.test(file.sha256) || !Number.isInteger(file.bytes) || file.bytes < 0
      || entries.has(file.path)) throw invalid();
    entries.set(file.path, file);
  }
  return entries;
}

/** Every final name, file or directory, under its alias key. Spellings are tagged so a file never matches a directory. */
type Names = Map<string, Set<string>>;
function finalNames(after: Iterable<string>): Names {
  const names: Names = new Map();
  const add = (spelling: string, tagged: string) => {
    const key = aliasKey(spelling), set = names.get(key) ?? new Set<string>();
    set.add(tagged); names.set(key, set);
  };
  for (const name of after) {
    add(name, 'f:' + name);
    const parts = name.split('/');
    for (let depth = 1; depth < parts.length; depth++) { const prefix = parts.slice(0, depth).join('/'); add(prefix, 'd:' + prefix); }
  }
  return names;
}

function rejection(change: Change, names: Names, scope: ChangeScope, protectedNames:ReadonlySet<string>): RejectionReason | null {
  try { safeRelative(change.path); } catch { return 'unsafe-path'; }
  // `GIT~1` is the 8.3 short name NTFS gives `.git` on volumes that generate short names.
  if (repositoryMetadata(change.path)) return 'protected-path';
  const key = aliasKey(change.path);
  if (protectedNames.has(key)||(scope.protectedPaths ?? []).some(pattern => globMatch(pattern, change.path) || globMatch(pattern, key))) return 'protected-path';
  if (pathNameProblem(change.path) !== null) return 'unsafe-name';
  // Include unchanged after entries: a changed path must not collide with any other final path, file or directory.
  const own = names.get(key);
  if (own && (own.size > 1 || !own.has('f:' + change.path))) return 'case-collision';
  // The same directory spelled two ways is one directory on a case-insensitive volume.
  const parts = change.path.split('/');
  for (let depth = 1; depth < parts.length; depth++) {
    const prefix = parts.slice(0, depth).join('/'), spellings = names.get(aliasKey(prefix));
    if (spellings && (spellings.size > 1 || !spellings.has('d:' + prefix)) && change.kind !== 'delete') return 'case-collision';
    if (spellings && spellings.size > 1) return 'case-collision';
  }
  if (change.kind === 'delete') {
    return scope.deletePaths.some(pattern => globMatch(pattern, change.path)) ? null : 'delete-not-allowed';
  }
  return scope.paths.some(pattern => globMatch(pattern, change.path)) ? null : 'out-of-scope';
}

export function assessChanges(before: RepoFile[], after: RepoFile[], scope: ChangeScope, protectedNames:ReadonlySet<string>=new Set()): ChangeAssessment {
  const protectedPaths = scope?.protectedPaths ?? [];
  if (!scope || !Array.isArray(scope.paths) || !Array.isArray(scope.deletePaths) || !Array.isArray(protectedPaths)
    || !scope.paths.every(pattern => typeof pattern === 'string') || !scope.deletePaths.every(pattern => typeof pattern === 'string')
    || !protectedPaths.every(pattern => typeof pattern === 'string')
    || scope.paths.length + scope.deletePaths.length + protectedPaths.length > 200
    || !Number.isInteger(scope.maxFiles) || scope.maxFiles <= 0
    || !Number.isInteger(scope.maxTotalBytes) || scope.maxTotalBytes <= 0) throw invalid();
  // The same pattern grammar the grant and the decision validator enforce: the classifier never interprets a pattern
  // those boundaries would have refused.
  try {
    for (const pattern of [...scope.paths, ...scope.deletePaths]) assertPattern(pattern);
    for (const pattern of protectedPaths) assertProtectedPattern(pattern);
  } catch { throw invalid(); }
  const previous = manifestMap(before), next = manifestMap(after);
  const names = finalNames(next.keys());

  const accepted: Change[] = [], rejected: ChangeAssessment['rejected'] = [];
  let totalBytes = 0;
  // Default string sorting is plain UTF-16 code-unit order, independent of locale and input order.
  const paths = [...new Set([...previous.keys(), ...next.keys()])].sort();
  for (const name of paths) {
    const oldFile = previous.get(name), newFile = next.get(name);
    if (oldFile && newFile && oldFile.sha256 === newFile.sha256) continue;
    const change: Change = {
      path: name, kind: !oldFile ? 'create' : !newFile ? 'delete' : 'modify',
      beforeSha256: oldFile?.sha256 ?? null, afterSha256: newFile?.sha256 ?? null, bytes: newFile?.bytes ?? 0,
    };
    totalBytes += change.bytes;
    const reason = rejection(change, names, scope, protectedNames);
    if (reason) rejected.push({ ...change, reason }); else accepted.push(change);
  }
  const limitExceeded = accepted.length + rejected.length > scope.maxFiles ? 'files'
    : totalBytes > scope.maxTotalBytes ? 'bytes' : null;
  return { accepted, rejected, limitExceeded, ok: rejected.length === 0 && limitExceeded === null };
}
