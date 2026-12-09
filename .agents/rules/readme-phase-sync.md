---
description: Keep README.md automatically synchronized after every implementation phase.
---

# Automatic README Synchronization After Every Phase

Whenever a development phase is completed (or whenever `docs/audits/phase-*-audit.md`, `database/migrations/`, `database/seeds/`, `src/modules/`, `src/routes/api.v1.js`, `.env.example`, `package.json`, or `tests/` are updated):

1. Run `node scripts/update-readme.js` (or `npm run readme:update` / `npm.cmd run readme:update` on Windows PowerShell).
2. Verify `README.md` is up to date using `node scripts/update-readme.js --check` as part of the phase audit checklist.
3. Preserve all `<!-- AUTO:*:START -->` and `<!-- AUTO:*:END -->` comment markers in `README.md` so automated section regeneration continues to work across all phases.
