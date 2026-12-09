const fs = require('node:fs');
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');
const README_PATH = path.join(ROOT_DIR, 'README.md');
const PACKAGE_JSON_PATH = path.join(ROOT_DIR, 'package.json');
const ENV_EXAMPLE_PATH = path.join(ROOT_DIR, '.env.example');
const AUDITS_DIR = path.join(ROOT_DIR, 'docs', 'audits');
const MIGRATIONS_DIR = path.join(ROOT_DIR, 'database', 'migrations');
const SEEDS_DIR = path.join(ROOT_DIR, 'database', 'seeds');
const MODULES_DIR = path.join(ROOT_DIR, 'src', 'modules');
const API_ROUTER_PATH = path.join(ROOT_DIR, 'src', 'routes', 'api.v1.js');
const TESTS_DIR = path.join(ROOT_DIR, 'tests');

function safeReadText(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function safeReaddir(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function parsePhaseAudits() {
  const entries = safeReaddir(AUDITS_DIR)
    .filter((entry) => entry.isFile() && /^phase-(\d+)-audit\.md$/i.test(entry.name))
    .map((entry) => {
      const match = entry.name.match(/^phase-(\d+)-audit\.md$/i);
      return {
        phaseNum: Number.parseInt(match[1], 10),
        filename: entry.name,
        fullPath: path.join(AUDITS_DIR, entry.name)
      };
    })
    .sort((a, b) => a.phaseNum - b.phaseNum);

  return entries.map((item) => {
    const content = safeReadText(item.fullPath);
    const titleMatch = content.match(/^#\s+(.+)$/m);
    const rawTitle = titleMatch ? titleMatch[1].trim() : `Phase ${item.phaseNum}`;
    const cleanTitle = rawTitle.replace(/^Phase\s+\d+\s+Audit\s+Report\s*[—–-]\s*/i, '').trim();

    const specMatch = content.match(/\*\*Spec Coverage:\*\*\s*(.+)/i);
    const dateMatch = content.match(/\*\*Audit Date:\*\*\s*(.+)/i);
    const resultMatch = content.match(/\*\*Audit Result:\*\*\s*(.+)/i);
    const nextPhaseMatch = content.match(/Cleared to (?:proceed to|execute)\s+\*\*(.+?)\*\*/i);

    return {
      phaseNum: item.phaseNum,
      title: cleanTitle,
      specCoverage: specMatch ? specMatch[1].trim() : 'Baseline / Spec Sec. 18',
      auditDate: dateMatch ? dateMatch[1].trim() : '—',
      auditResult: resultMatch ? resultMatch[1].replace(/\*\*/g, '').trim() : 'Recorded',
      nextPhase: nextPhaseMatch ? nextPhaseMatch[1].trim() : null,
      relativePath: `docs/audits/${item.filename}`
    };
  });
}

function parseEnvExample() {
  const raw = safeReadText(ENV_EXAMPLE_PATH);
  const lines = raw.split(/\r?\n/);
  const rows = [];
  let currentGroup = 'General';

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#')) {
      currentGroup = trimmed.replace(/^#+\s*/, '').trim();
      continue;
    }
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const defaultVal = trimmed.slice(eqIndex + 1).trim();
    rows.push({
      group: currentGroup,
      key,
      defaultVal: defaultVal === '' ? '*(empty)*' : `\`${defaultVal}\``
    });
  }
  return rows;
}

function discoverModules() {
  return safeReaddir(MODULES_DIR)
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const files = safeReaddir(path.join(MODULES_DIR, entry.name))
        .filter((f) => f.isFile())
        .map((f) => f.name)
        .sort();
      return { name: entry.name, files };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function discoverApiRoutes() {
  const raw = safeReadText(API_ROUTER_PATH);
  const routes = [];

  for (const match of raw.matchAll(/router\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g)) {
    routes.push({
      method: match[1].toUpperCase(),
      path: `/api/v1${match[2]}`
    });
  }
  for (const match of raw.matchAll(/router\.use\(\s*['"]([^'"]+)['"]/g)) {
    routes.push({
      method: 'MOUNT',
      path: `/api/v1${match[1]}`
    });
  }
  return routes;
}

function discoverFiles(dirPath, suffix) {
  return safeReaddir(dirPath)
    .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
    .map((entry) => entry.name)
    .sort();
}

function renderPhaseStatus(phases, pkg) {
  if (phases.length === 0) {
    return [
      `- **Version:** \`${pkg.version}\``,
      '- **Latest Completed Phase:** None recorded yet in `docs/audits/`'
    ].join('\n');
  }

  const latest = phases[phases.length - 1];
  const lines = [
    `- **Project Version:** \`v${pkg.version}\``,
    `- **Node.js Requirement:** \`${pkg.engines?.node || '>=20.0.0'}\``,
    `- **Latest Completed Phase:** **Phase ${latest.phaseNum}** — ${latest.title} (${latest.auditResult})`,
    `- **Completed Phases:** ${phases.length} audited phase(s) (\`Phase ${phases[0].phaseNum}\` through \`Phase ${latest.phaseNum}\`)`
  ];
  if (latest.nextPhase) {
    lines.push(`- **Next Cleared Phase:** ${latest.nextPhase}`);
  }
  return lines.join('\n');
}

function renderPhaseHistory(phases) {
  if (phases.length === 0) {
    return '_No phase audit reports found in `docs/audits/`._';
  }
  const header = [
    '| Phase | Summary | Spec Coverage | Audit Date | Result | Audit Report |',
    '|---|---|---|---|---|---|'
  ];
  const rows = phases.map(
    (p) =>
      `| Phase ${p.phaseNum} | ${p.title} | ${p.specCoverage} | ${p.auditDate} | ${p.auditResult} | [${path.basename(p.relativePath)}](${p.relativePath}) |`
  );
  return [...header, ...rows].join('\n');
}

function renderModulesAndRoutes(modules, apiRoutes) {
  const parts = [];

  parts.push('### Feature Modules (`src/modules/`)');
  if (modules.length === 0) {
    parts.push('_No modules found._');
  } else {
    parts.push('| Module | Files |');
    parts.push('|---|---|');
    for (const mod of modules) {
      parts.push(`| \`${mod.name}\` | ${mod.files.map((f) => `\`${f}\``).join(', ')} |`);
    }
  }

  parts.push('');
  parts.push('### Mounted API Routes (`src/routes/api.v1.js`)');
  if (apiRoutes.length === 0) {
    parts.push('_No API routes detected._');
  } else {
    parts.push('| Type | Endpoint |');
    parts.push('|---|---|');
    for (const r of apiRoutes) {
      parts.push(`| \`${r.method}\` | \`${r.path}\` |`);
    }
  }

  return parts.join('\n');
}

function renderMigrationsAndSeeds(migrations, seeds) {
  const parts = [];
  parts.push('### SQL Migrations (`database/migrations/`)');
  if (migrations.length === 0) {
    parts.push('_No migrations found._');
  } else {
    for (const file of migrations) {
      parts.push(`- [\`${file}\`](database/migrations/${file})`);
    }
  }

  parts.push('');
  parts.push('### Seed Scripts (`database/seeds/`)');
  if (seeds.length === 0) {
    parts.push('_No seed scripts found._');
  } else {
    for (const file of seeds) {
      parts.push(`- [\`${file}\`](database/seeds/${file})`);
    }
  }
  return parts.join('\n');
}

function renderEnvTable(envRows) {
  if (envRows.length === 0) {
    return '_No variables found in `.env.example`._';
  }
  const lines = [
    '| Section | Variable | Example Default |',
    '|---|---|---|'
  ];
  for (const row of envRows) {
    lines.push(`| ${row.group} | \`${row.key}\` | ${row.defaultVal} |`);
  }
  return lines.join('\n');
}

function renderScriptsAndTests(pkg, testFiles) {
  const parts = [];
  parts.push('### npm Scripts (`package.json`)');
  parts.push('| Command | Script |');
  parts.push('|---|---|');
  for (const [name, cmd] of Object.entries(pkg.scripts || {})) {
    parts.push(`| \`npm run ${name}\` | \`${cmd}\` |`);
  }

  parts.push('');
  parts.push('### Automated Test Suites (`tests/`)');
  if (testFiles.length === 0) {
    parts.push('_No test files found._');
  } else {
    for (const file of testFiles) {
      parts.push(`- [\`${file}\`](tests/${file})`);
    }
  }
  return parts.join('\n');
}

function replaceSection(content, sectionName, replacementBody) {
  const startMarker = `<!-- AUTO:${sectionName}:START -->`;
  const endMarker = `<!-- AUTO:${sectionName}:END -->`;
  const startIdx = content.indexOf(startMarker);
  const endIdx = content.indexOf(endMarker);

  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error(`Missing or malformed markers for section "${sectionName}" in README.md`);
  }

  const before = content.slice(0, startIdx + startMarker.length);
  const after = content.slice(endIdx);
  return `${before}\n${replacementBody.trim()}\n${after}`;
}

function buildUpdatedReadme(currentContent) {
  const pkg = JSON.parse(safeReadText(PACKAGE_JSON_PATH));
  const phases = parsePhaseAudits();
  const envRows = parseEnvExample();
  const modules = discoverModules();
  const apiRoutes = discoverApiRoutes();
  const migrations = discoverFiles(MIGRATIONS_DIR, '.sql');
  const seeds = discoverFiles(SEEDS_DIR, '.js');
  const testFiles = discoverFiles(TESTS_DIR, '.test.js');

  let updated = currentContent.replace(/\r\n/g, '\n');
  updated = replaceSection(updated, 'PHASE_STATUS', renderPhaseStatus(phases, pkg));
  updated = replaceSection(updated, 'PHASE_HISTORY', renderPhaseHistory(phases));
  updated = replaceSection(updated, 'MODULES', renderModulesAndRoutes(modules, apiRoutes));
  updated = replaceSection(updated, 'MIGRATIONS', renderMigrationsAndSeeds(migrations, seeds));
  updated = replaceSection(updated, 'ENV_VARS', renderEnvTable(envRows));
  updated = replaceSection(updated, 'SCRIPTS', renderScriptsAndTests(pkg, testFiles));
  return updated;
}

function run({ checkOnly = false, quiet = false } = {}) {
  if (!fs.existsSync(README_PATH)) {
    throw new Error('README.md does not exist at project root.');
  }

  const originalRaw = fs.readFileSync(README_PATH, 'utf8');
  const normalizedOriginal = originalRaw.replace(/\r\n/g, '\n');
  const updated = buildUpdatedReadme(normalizedOriginal);
  const hasChanges = updated !== normalizedOriginal;

  if (checkOnly) {
    if (hasChanges) {
      if (!quiet) {
        console.error('README.md is out of date. Run "npm run readme:update" to sync it.');
      }
      return { changed: true, ok: false };
    }
    if (!quiet) {
      console.log('README.md is up to date.');
    }
    return { changed: false, ok: true };
  }

  if (hasChanges) {
    fs.writeFileSync(README_PATH, updated, 'utf8');
    if (!quiet) {
      console.log('README.md updated successfully.');
    }
  } else if (!quiet) {
    console.log('README.md is already up to date.');
  }

  return { changed: hasChanges, ok: true };
}

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  const checkOnly = args.has('--check');
  const quiet = args.has('--quiet');

  try {
    const result = run({ checkOnly, quiet });
    process.exit(result.ok ? 0 : 1);
  } catch (err) {
    console.error(`README update failed: ${err.message}`);
    process.exit(1);
  }
}

module.exports = {
  buildUpdatedReadme,
  parsePhaseAudits,
  parseEnvExample,
  discoverModules,
  discoverApiRoutes,
  run
};
