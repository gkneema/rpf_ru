const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const GIT_DIR = path.join(ROOT_DIR, '.git');
const HOOKS_DIR = path.join(ROOT_DIR, '.githooks');

if (!fs.existsSync(GIT_DIR) || !fs.existsSync(HOOKS_DIR)) {
  process.exit(0);
}

try {
  execFileSync('git', ['config', 'core.hooksPath', '.githooks'], {
    cwd: ROOT_DIR,
    stdio: 'ignore'
  });
} catch {
  // Non-fatal in environments without git CLI (e.g., production cPanel deployments)
}
