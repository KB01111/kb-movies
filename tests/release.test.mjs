import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, nextReleaseVersion } from '../scripts/release-version.mjs';

test('release versions compare numerically', () => {
  assert.equal(compareVersions('0.9.9', '0.10.0'), -1);
  assert.equal(compareVersions('1.2.3', 'v1.2.3'), 0);
  assert.equal(compareVersions('2.0.0', '1.99.99'), 1);
});

test('a commit that already has a release tag keeps that version', () => {
  assert.equal(nextReleaseVersion({ current: '0.5.0', latest: '0.5.1', tagged: 'v0.5.1' }), '0.5.1');
});

test('an explicitly bumped package version is used as-is', () => {
  assert.equal(nextReleaseVersion({ current: '0.6.0', latest: 'v0.5.0' }), '0.6.0');
});

test('an already published package version bumps the patch automatically', () => {
  assert.equal(nextReleaseVersion({ current: '0.5.0', latest: 'v0.5.0' }), '0.5.1');
  assert.equal(nextReleaseVersion({ current: '0.5.1', latest: 'v0.5.1' }), '0.5.2');
  assert.equal(nextReleaseVersion({ current: '0.9.9', latest: 'v0.9.9' }), '0.9.10');
});

test('a stale package version bumps past the latest published release', () => {
  assert.equal(nextReleaseVersion({ current: '0.5.0', latest: 'v0.5.2' }), '0.5.3');
});

test('the first release uses the package version', () => {
  assert.equal(nextReleaseVersion({ current: '0.5.0' }), '0.5.0');
});

test('invalid package versions are rejected', () => {
  assert.throws(() => nextReleaseVersion({ current: 'five' }), /Invalid package version/);
});
