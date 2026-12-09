const test = require('node:test');
const assert = require('node:assert/strict');
const { parsePhaseAudits, run } = require('../scripts/update-readme');

test('README auto-updater parses audited phases in numeric order', () => {
  const phases = parsePhaseAudits();
  assert.ok(phases.length >= 3, 'Expected at least Phases 0, 1, and 2 audit reports');
  for (let i = 1; i < phases.length; i += 1) {
    assert.ok(
      phases[i].phaseNum > phases[i - 1].phaseNum,
      `Phases must be sorted numerically (${phases[i - 1].phaseNum} < ${phases[i].phaseNum})`
    );
  }
});

test('README.md is synchronized with the latest phase metadata', () => {
  const result = run({ checkOnly: true, quiet: true });
  assert.equal(
    result.ok,
    true,
    'README.md is out of date with repository metadata. Run "npm run readme:update".'
  );
});
