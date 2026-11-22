// Build stamp shown in the Mini App's settings: "<major>.<minor>.<commit count>" plus the short commit
// hash. major.minor come from package.json (bump them by hand); the patch number grows with every
// commit, so nothing has to be bumped per release. Falls back to "dev" when git is unavailable.

import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);

function git(args) {
  try {
    return execSync(`git ${args}`, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
  } catch {
    return '';
  }
}

export function getBuildInfo() {
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  const [major = '0', minor = '0'] = String(pkg.version).split('.');
  const count = git('rev-list --count HEAD');
  const hash = git('rev-parse --short HEAD');
  if (!count || !hash) return { version: `${major}.${minor}.0`, commit: 'dev' };

  // Uncommitted changes mean the build is not exactly the commit it names.
  const dirty = git('status --porcelain') ? '-dirty' : '';
  return { version: `${major}.${minor}.${count}`, commit: hash + dirty };
}
