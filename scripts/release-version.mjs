import { pathToFileURL } from 'node:url';

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

function parse(value) {
  const match = VERSION.exec(String(value ?? '').trim().replace(/^v/, ''));
  return match ? match.slice(1).map(Number) : null;
}

export function compareVersions(left, right) {
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) throw new Error(`Invalid version comparison: ${left} vs ${right}`);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

export function bumpPatch(value) {
  const version = parse(value);
  if (!version) throw new Error(`Invalid version: ${value}`);
  return `${version[0]}.${version[1]}.${version[2] + 1}`;
}

// A commit that already received a tag in an earlier workflow run keeps that
// version so a re-run cannot publish a second release. Otherwise an explicit
// version in package.json wins if it is higher than all reserved versions;
// otherwise move on to the next patch.
export function nextReleaseVersion({ current, latest = '', tagged = '' } = {}) {
  const taggedVersion = String(tagged ?? '').trim().replace(/^v/, '');
  if (VERSION.test(taggedVersion)) return taggedVersion;

  const currentVersion = String(current ?? '').trim().replace(/^v/, '');
  if (!VERSION.test(currentVersion)) throw new Error(`Invalid package version: ${current}`);

  const latestVersion = String(latest ?? '').trim().replace(/^v/, '');
  if (VERSION.test(latestVersion) && compareVersions(latestVersion, currentVersion) >= 0) {
    return bumpPatch(latestVersion);
  }
  return currentVersion;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = {};
  for (let index = 2; index < process.argv.length; index += 2) {
    const key = process.argv[index];
    if (!key.startsWith('--')) throw new Error(`Unexpected argument: ${key}`);
    args[key.slice(2)] = process.argv[index + 1] ?? '';
  }
  try {
    console.log(nextReleaseVersion(args));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
