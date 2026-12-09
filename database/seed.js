const fs = require('node:fs/promises');
const path = require('node:path');
const { getPool, closePool } = require('../src/config/db');

async function runSeeds({ seedsDir = path.join(__dirname, 'seeds') } = {}) {
  const files = (await fs.readdir(seedsDir))
    .filter((f) => f.endsWith('.js'))
    .sort();

  const pool = getPool();
  const executed = [];
  for (const file of files) {
    const mod = require(path.join(seedsDir, file));
    if (typeof mod.seed === 'function') {
      await mod.seed(pool);
      executed.push(file);
    }
  }
  return { executed };
}

if (require.main === module) {
  runSeeds()
    .then(async ({ executed }) => {
      console.log(`Seeds complete. Executed: ${executed.length}`);
      await closePool();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('Seed failed:', err.message);
      await closePool();
      process.exit(1);
    });
}

module.exports = { runSeeds };
