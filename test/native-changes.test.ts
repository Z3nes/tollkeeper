// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import assert from 'node:assert/strict';
import { assessChanges } from '../src/native/changes.ts';
import { SafeError } from '../src/security.ts';
import type { ChangeScope } from '../src/native/changes.ts';
import type { RepoFile } from '../src/repository/types.ts';

const A = 'a'.repeat(64), B = 'b'.repeat(64), C = 'c'.repeat(64);
const file = (path: string, sha256 = A, bytes = 10): RepoFile => ({ path, sha256, bytes });
const scope = (overrides: Partial<ChangeScope> = {}): ChangeScope => ({
  paths: ['**'], deletePaths: ['**'], maxFiles: 100, maxTotalBytes: 10000, ...overrides,
});
const invalid = (error: unknown): boolean => error instanceof SafeError && error.code === 'CHANGE_INPUT_INVALID';

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

test('changes produce create, modify and delete records with exact hashes and after sizes', () => {
  const assessment = assessChanges(
    [file('same.mjs'), file('modify.mjs', A, 2), file('delete.mjs', C, 30)],
    [file('create.mjs', C, 12), file('modify.mjs', B, 20), file('same.mjs')], scope(),
  );
  assert.deepEqual(assessment, {
    accepted: [
      { path: 'create.mjs', kind: 'create', beforeSha256: null, afterSha256: C, bytes: 12 },
      { path: 'delete.mjs', kind: 'delete', beforeSha256: C, afterSha256: null, bytes: 0 },
      { path: 'modify.mjs', kind: 'modify', beforeSha256: A, afterSha256: B, bytes: 20 },
    ], rejected: [], limitExceeded: null, ok: true,
  });
});

test('changes depend on hashes, so unchanged hashes and empty manifests produce no changes', () => {
  const unchanged = { accepted: [], rejected: [], limitExceeded: null, ok: true };
  assert.deepEqual(assessChanges([], [], scope()), unchanged);
  assert.deepEqual(assessChanges([file('same.mjs', A, 1)], [file('same.mjs', A, 99)], scope()), unchanged);
  assert.deepEqual(assessChanges([file('.git/config')], [file('.git/config')], scope()), unchanged);
});

test('changes delegate unsafe paths to safeRelative before all other rules', () => {
  const paths = [
    'a/../b', '/absolute.mjs', 'C:/absolute.mjs', 'a\\b.mjs', '', './a.mjs', 'a//b.mjs',
    'a:stream', 'a\u0001b', 'trailing.', 'trailing ', 'NUL.mjs', '.git/../outside.mjs',
  ];
  const assessment = assessChanges([], paths.map(path => file(path)), scope({ paths: [] }));
  assert.equal(assessment.accepted.length, 0);
  assert.equal(assessment.rejected.length, paths.length);
  assert(assessment.rejected.every(change => change.reason === 'unsafe-path'));
  assert.equal(assessment.ok, false);
});

test('changes protect git segments and git control files at every depth even inside allowed globs', () => {
  const paths = [
    '.git/config', 'sub/.GIT/hooks/x', '.gitmodules', 'sub/.gitmodules',
    '.gitattributes', 'deep/nested/.GITATTRIBUTES',
  ];
  const assessment = assessChanges([], paths.map(path => file(path)), scope());
  assert.equal(assessment.rejected.length, paths.length);
  assert(assessment.rejected.every(change => change.reason === 'protected-path'));
  const deletion = assessChanges([file('.git/config')], [], scope());
  assert.equal(deletion.rejected[0].reason, 'protected-path');
});

test('changes do not add protection rules for adjacent names or unrelated file types', () => {
  const paths = ['.gitignore', 'sub/.gitkeep', 'sub/git/config', '.gitmodules-copy', 'notes.bin', '.env'];
  const assessment = assessChanges([], paths.map(path => file(path)), scope());
  assert.equal(assessment.accepted.length, paths.length);
  assert.equal(assessment.ok, true);
});

test('changes reject all changed members of a case collision, including collision with an unchanged entry', () => {
  const after = [file('Readme.md'), file('README.md')];
  const created = assessChanges([], after, scope({ paths: [] }));
  assert.deepEqual(created.rejected.map(change => [change.path, change.reason]), [
    ['README.md', 'case-collision'], ['Readme.md', 'case-collision'],
  ]);
  const unchangedPartner = assessChanges([file('Readme.md')], after, scope());
  assert.equal(unchangedPartner.rejected.length, 1);
  assert.equal(unchangedPartner.rejected[0].path, 'README.md');
  assert.equal(unchangedPartner.rejected[0].reason, 'case-collision');
  const modifiedPartner = assessChanges(after, [file('Readme.md', B), file('README.md')], scope());
  assert.equal(modifiedPartner.rejected[0].kind, 'modify');
  assert.equal(modifiedPartner.rejected[0].reason, 'case-collision');
});

test('changes check a deleted path against other case variants in the after manifest before delete permission', () => {
  const assessment = assessChanges([file('Readme.md')], [file('README.md')], scope({ deletePaths: [] }));
  assert.equal(assessment.rejected.length, 1);
  assert.equal(assessment.rejected[0].kind, 'delete');
  assert.equal(assessment.rejected[0].path, 'Readme.md');
  assert.equal(assessment.rejected[0].reason, 'case-collision');
});

test('changes prefer unsafe paths to protected paths and protected paths to case collisions', () => {
  const assessment = assessChanges([], [
    file('.git/../x'), file('.git/A'), file('.GIT/a'),
  ], scope({ paths: [] }));
  assert.equal(assessment.rejected.find(change => change.path === '.git/../x')?.reason, 'unsafe-path');
  assert.equal(assessment.rejected.find(change => change.path === '.git/A')?.reason, 'protected-path');
  assert.equal(assessment.rejected.find(change => change.path === '.GIT/a')?.reason, 'protected-path');
});

test('changes permit deletion only through deletePaths, independently of ordinary path scope', () => {
  const denied = assessChanges([file('src/remove.mjs')], [], scope({ paths: ['src/**'], deletePaths: [] }));
  assert.equal(denied.rejected[0].reason, 'delete-not-allowed');
  const allowed = assessChanges([file('src/remove.mjs')], [], scope({ paths: [], deletePaths: ['src/**'] }));
  assert.equal(allowed.ok, true);
  assert.equal(allowed.accepted[0].kind, 'delete');
  assert.equal(allowed.accepted[0].bytes, 0);
});

test('changes apply existing case-insensitive star, double-star and question-mark globs to creates and modifications', () => {
  const assessment = assessChanges(
    [file('src/nested/modify.mjs')],
    [file('src/create.mjs'), file('src/nested/modify.mjs', B), file('test/a.mjs'), file('other.txt')],
    scope({ paths: ['SRC/**/*.mjs', 'TEST/?.mjs'], deletePaths: [] }),
  );
  assert.deepEqual(assessment.accepted.map(change => change.path), ['src/create.mjs', 'src/nested/modify.mjs', 'test/a.mjs']);
  assert.equal(assessment.rejected[0].path, 'other.txt');
  assert.equal(assessment.rejected[0].reason, 'out-of-scope');
  const deniedModify = assessChanges([file('outside.mjs')], [file('outside.mjs', B)], scope({ paths: [] }));
  assert.equal(deniedModify.rejected[0].kind, 'modify');
  assert.equal(deniedModify.rejected[0].reason, 'out-of-scope');
  const deletePatternAlone = assessChanges([], [file('src/new.mjs')], scope({ paths: [], deletePaths: ['src/**'] }));
  assert.equal(deletePatternAlone.rejected[0].reason, 'out-of-scope');
});

test('changes count accepted, rejected and deleted files for limits with file-count precedence', () => {
  const before = [file('removed.mjs', A, 5000)];
  const after = [file('accepted.mjs', A, 8), file('outside.mjs', A, 9)];
  const limited = assessChanges(before, after, scope({
    paths: ['accepted.mjs'], deletePaths: ['removed.mjs'], maxFiles: 2, maxTotalBytes: 1,
  }));
  assert.equal(limited.accepted.length, 2);
  assert.equal(limited.rejected.length, 1);
  assert.equal(limited.limitExceeded, 'files');
  assert.equal(limited.ok, false);
});

test('changes include rejected bytes and full after sizes, exclude deleted sizes, and allow exact limits', () => {
  const before = [file('removed.mjs', A, 5000), file('changed.mjs', A, 1)];
  const after = [file('changed.mjs', B, 10), file('outside.mjs', A, 7)];
  const options = scope({ paths: ['changed.mjs'], maxFiles: 3, maxTotalBytes: 16 });
  assert.equal(assessChanges(before, after, options).limitExceeded, 'bytes');
  const boundary = assessChanges(before, after, { ...options, maxTotalBytes: 17 });
  assert.equal(boundary.limitExceeded, null);
  assert.equal(boundary.ok, false); // An in-limit rejection still prevents success.
  const allowed = assessChanges(before, after, scope({ maxFiles: 3, maxTotalBytes: 17 }));
  assert.equal(allowed.ok, true);
  const limitsOnly = assessChanges([], [file('one.mjs', A, 10)], scope({ maxTotalBytes: 9 }));
  assert.equal(limitsOnly.rejected.length, 0);
  assert.equal(limitsOnly.limitExceeded, 'bytes');
  assert.equal(limitsOnly.ok, false);
});

test('changes reject exact duplicate paths in either manifest even when entries are identical', () => {
  const duplicate = [file('same.mjs'), file('same.mjs')];
  assert.throws(() => assessChanges(duplicate, [], scope()), invalid);
  assert.throws(() => assessChanges([], duplicate, scope()), invalid);
  assert.throws(() => assessChanges([file('same.mjs'), file('same.mjs', B)], [], scope()), invalid);
});

test('changes reject malformed hashes in either manifest', () => {
  for (const sha256 of ['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), A + '\n']) {
    const malformed = [file('bad.mjs', sha256)];
    assert.throws(() => assessChanges(malformed, [], scope()), invalid);
    assert.throws(() => assessChanges([], malformed, scope()), invalid);
  }
});

test('changes reject negative, fractional and non-finite byte sizes in either manifest', () => {
  for (const bytes of [-1, 0.5, NaN, Infinity, -Infinity]) {
    const malformed = [file('bad.mjs', A, bytes)];
    assert.throws(() => assessChanges(malformed, [], scope()), invalid);
    assert.throws(() => assessChanges([], malformed, scope()), invalid);
  }
  assert.equal(assessChanges([], [file('empty.mjs', A, 0)], scope()).ok, true);
});

test('changes reject non-positive, fractional and non-finite limits', () => {
  for (const key of ['maxFiles', 'maxTotalBytes'] as const) {
    for (const value of [0, -1, 0.5, NaN, Infinity, -Infinity]) {
      assert.throws(() => assessChanges([], [], scope({ [key]: value })), invalid);
    }
  }
});

test('changes limit the combined number of scope patterns to 200', () => {
  assert.throws(() => assessChanges([], [], scope({ paths: Array(200).fill('src/**'), deletePaths: ['old/**'] })), invalid);
  assert.throws(() => assessChanges([], [], scope({ paths: [], deletePaths: Array(201).fill('old/**') })), invalid);
  assert.equal(assessChanges([], [], scope({ paths: Array(100).fill('src/**'), deletePaths: Array(100).fill('old/**') })).ok, true);
});

test('changes reject malformed manifest and scope shapes with the named input error', () => {
  for (const malformed of [null, {}, [null], [{ path: 1, sha256: A, bytes: 0 }], [{ path: 'a', sha256: 1, bytes: 0 }], [{ path: 'a', sha256: A, bytes: '1' }]]) {
    assert.throws(() => assessChanges(malformed as unknown as RepoFile[], [], scope()), invalid);
    assert.throws(() => assessChanges([], malformed as unknown as RepoFile[], scope()), invalid);
  }
  for (const malformed of [null, {}, { ...scope(), paths: 'src/**' }, { ...scope(), deletePaths: [1] }]) {
    assert.throws(() => assessChanges([], [], malformed as unknown as ChangeScope), invalid);
  }
});

test('changes sort accepted and rejected arrays in plain code-unit order regardless of input order', () => {
  const before = [file('z.mjs'), file('A.mjs'), file('deny/z.mjs'), file('deny/B.mjs')];
  const after = [file('z.mjs', B), file('A.mjs', B), file('_new.mjs'), file('deny/z.mjs', B), file('deny/B.mjs', B)];
  const options = scope({ paths: ['*.mjs'] });
  const expected = assessChanges(before, after, options);
  assert.deepEqual(expected.accepted.map(change => change.path), ['A.mjs', '_new.mjs', 'z.mjs']);
  assert.deepEqual(expected.rejected.map(change => change.path), ['deny/B.mjs', 'deny/z.mjs']);
  assert.deepEqual(assessChanges([...before].reverse(), [after[3], after[1], after[4], after[2], after[0]], options), expected);
});

test('changes never mutate deeply frozen manifests or scope and return independent records', () => {
  const before = deepFreeze([file('z.mjs'), file('removed.mjs')]);
  const after = deepFreeze([file('z.mjs', B), file('a.mjs', C)]);
  const options = deepFreeze(scope());
  const saved = structuredClone({ before, after, options });
  const assessment = assessChanges(before, after, options);
  assert.equal(assessment.ok, true);
  assessment.accepted[0].bytes = 123;
  assert.deepEqual({ before, after, options }, saved);
});

test('hardening: a directory spelled two ways in the final manifest rejects every change beneath it', () => {
  const created = assessChanges([], [file('Src/a.mjs'), file('src/b.mjs')], scope());
  assert.deepEqual(created.rejected.map(change => [change.path, change.reason]), [['Src/a.mjs', 'case-collision'], ['src/b.mjs', 'case-collision']]);
  const besideUnchanged = assessChanges([file('lib/Deep/keep.mjs')], [file('lib/Deep/keep.mjs'), file('lib/deep/new.mjs')], scope());
  assert.deepEqual(besideUnchanged.rejected.map(change => [change.path, change.reason]), [['lib/deep/new.mjs', 'case-collision']]);
  const nested = assessChanges([], [file('a/B/c/x.mjs'), file('a/b/c/y.mjs')], scope());
  assert.equal(nested.rejected.length, 2);
  assert.equal(assessChanges([], [file('src/a.mjs'), file('src/b.mjs'), file('srcs/c.mjs')], scope()).ok, true, 'a shared prefix is not a collision');
});

test('hardening: the NTFS short name of .git is a protected path at any depth and in any case', () => {
  for (const name of ['GIT~1/config', 'git~1/hooks/pre-commit', 'sub/Git~2/config']) {
    const assessment = assessChanges([], [file(name)], scope());
    assert.equal(assessment.rejected[0]?.reason, 'protected-path', name);
  }
  assert.equal(assessChanges([], [file('git~x/a'), file('git~1x/a')], scope()).ok, true, 'only the exact short-name shape is protected');
  // Any other 8.3 short-name shape is not repository metadata, but it can alias a different entry: an unsafe name.
  assert.deepEqual(assessChanges([], [file('mygit~1/a')], scope()).rejected.map(change => change.reason), ['unsafe-name']);
});
