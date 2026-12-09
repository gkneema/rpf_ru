const bcrypt = require('bcryptjs');
const config = require('../../src/config/env');

const ROLES = [
  {
    code: 'super_admin',
    name: 'SA',
    description: 'System configuration, user accounts, role permissions, project settings, and maintenance.'
  },
  {
    code: 'overall_supervisor',
    name: 'Overall Project Supervisor',
    description: 'Oversee all counties, review and approve reports, monitor targets, and view consolidated dashboards.'
  },
  {
    code: 'county_supervisor',
    name: 'County Supervisor / Project Coordinator',
    description: 'Monitor assigned county activity and progress; review operational completeness where authorised.'
  },
  {
    code: 'master_trainer',
    name: 'Master Trainer',
    description: 'Manage county implementation records, submit county training reports, record school visits and cascading.'
  },
  {
    code: 'logistics_admin',
    name: 'Logistics Administrator',
    description: 'Manage event rooms, capacities, check-in, participant verification, attendance and room assignments.'
  },
  {
    code: 'me_officer',
    name: 'M&E Officer',
    description: 'Monitor indicator quality, review data completeness, generate reports and analyse implementation progress.'
  },
  {
    code: 'read_only_viewer',
    name: 'Read-only Viewer',
    description: 'View approved dashboards and reports without editing records.'
  }
];

const PERMISSIONS = [
  ['users:manage', 'users', 'Manage users, roles, and scope assignments'],
  ['settings:manage', 'admin', 'Manage project settings and configuration'],
  ['counties:manage', 'counties', 'Create, update, and assign master trainers to counties'],
  ['counties:view', 'counties', 'View county profiles and trainer history'],
  ['targets:manage', 'targets', 'Configure and revise project targets'],
  ['targets:view', 'targets', 'View project targets'],
  ['schools:view', 'schools', 'View central school register'],
  ['schools:write', 'schools', 'Create and update school records'],
  ['teachers:view', 'teachers', 'View central teacher register'],
  ['teachers:write', 'teachers', 'Create and update teacher records'],
  ['imports:run', 'imports', 'Bulk import schools and teachers'],
  ['training:view', 'training', 'View training events and invitations'],
  ['training:write', 'training', 'Create and manage training events and invitations'],
  ['logistics:manage', 'logistics', 'Manage event rooms, check-ins, substitutions, and transfers'],
  ['attendance:write', 'training', 'Record daily training attendance'],
  ['attendance:correct', 'training', 'Apply audited attendance or substitution corrections'],
  ['eligibility:view', 'training', 'View review training eligibility lists'],
  ['eligibility:override', 'training', 'Grant review eligibility exception overrides'],
  ['visits:view', 'visits', 'View school visit records and follow-ups'],
  ['visits:write', 'visits', 'Create and update school visits and follow-up actions'],
  ['visits:exception', 'visits', 'Authorize more than two visits for a school'],
  ['cascading:view', 'cascading', 'View curriculum cascading sessions and recipients'],
  ['cascading:write', 'cascading', 'Record curriculum cascading sessions and recipients'],
  ['reports:view', 'reports', 'View reports and review history'],
  ['reports:submit', 'reports', 'Create, edit draft, and submit/resubmit reports'],
  ['reports:approve', 'reports', 'Approve or return submitted reports for correction'],
  ['reports:reopen', 'reports', 'Reopen locked approved reports with amendment reason'],
  ['evidence:upload', 'evidence', 'Upload supporting evidence documents and photos'],
  ['evidence:download', 'evidence', 'Download authorized evidence files'],
  ['dashboard:view', 'dashboard', 'View official approved dashboards'],
  ['dashboard:view_provisional', 'dashboard', 'View provisional/pending operational metrics'],
  ['exports:run', 'exports', 'Export dashboards and registers to Excel/CSV and PDF'],
  ['audit:view', 'audit', 'View audit trail logs']
];

const ALL_PERM_CODES = PERMISSIONS.map((p) => p[0]);

const ROLE_PERMISSION_MAP = {
  super_admin: ALL_PERM_CODES,
  overall_supervisor: [
    'counties:view', 'targets:manage', 'targets:view',
    'schools:view', 'teachers:view', 'training:view',
    'attendance:correct', 'eligibility:view', 'eligibility:override',
    'visits:view', 'visits:exception', 'cascading:view',
    'reports:view', 'reports:approve', 'reports:reopen',
    'evidence:download', 'dashboard:view', 'dashboard:view_provisional',
    'exports:run', 'audit:view'
  ],
  county_supervisor: [
    'counties:view', 'targets:view', 'schools:view', 'teachers:view',
    'training:view', 'eligibility:view', 'visits:view', 'cascading:view',
    'reports:view', 'evidence:download',
    'dashboard:view', 'dashboard:view_provisional', 'exports:run'
  ],
  master_trainer: [
    'counties:view', 'targets:view',
    'schools:view', 'schools:write',
    'teachers:view', 'teachers:write', 'imports:run',
    'training:view', 'training:write', 'eligibility:view',
    'visits:view', 'visits:write',
    'cascading:view', 'cascading:write',
    'reports:view', 'reports:submit',
    'evidence:upload', 'evidence:download',
    'dashboard:view', 'dashboard:view_provisional', 'exports:run'
  ],
  logistics_admin: [
    'counties:view', 'schools:view', 'schools:write',
    'teachers:view', 'teachers:write',
    'training:view', 'training:write',
    'logistics:manage', 'attendance:write', 'attendance:correct',
    'eligibility:view', 'evidence:upload', 'evidence:download',
    'dashboard:view_provisional', 'exports:run'
  ],
  me_officer: [
    'counties:view', 'targets:view', 'schools:view', 'teachers:view',
    'training:view', 'eligibility:view', 'visits:view', 'cascading:view',
    'reports:view', 'evidence:download',
    'dashboard:view', 'dashboard:view_provisional', 'exports:run', 'audit:view'
  ],
  read_only_viewer: [
    'counties:view', 'targets:view', 'schools:view', 'teachers:view',
    'training:view', 'visits:view', 'cascading:view', 'reports:view',
    'dashboard:view', 'exports:run'
  ]
};

async function seed(pool) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    for (const r of ROLES) {
      await conn.execute(
        `INSERT INTO roles (code, name, description)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE name = VALUES(name), description = VALUES(description)`,
        [r.code, r.name, r.description]
      );
    }

    for (const [code, moduleName, description] of PERMISSIONS) {
      await conn.execute(
        `INSERT INTO permissions (code, module, description)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE module = VALUES(module), description = VALUES(description)`,
        [code, moduleName, description]
      );
    }

    const [roleRows] = await conn.execute('SELECT id, code FROM roles');
    const [permRows] = await conn.execute('SELECT id, code FROM permissions');
    const roleIdByCode = new Map(roleRows.map((r) => [r.code, r.id]));
    const permIdByCode = new Map(permRows.map((p) => [p.code, p.id]));

    for (const [roleCode, permCodes] of Object.entries(ROLE_PERMISSION_MAP)) {
      const roleId = roleIdByCode.get(roleCode);
      if (!roleId) continue;
      for (const permCode of permCodes) {
        const permId = permIdByCode.get(permCode);
        if (!permId) continue;
        await conn.execute(
          `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)`,
          [roleId, permId]
        );
      }
    }

    // Bootstrap initial SA user only when no users exist yet
    const [countRows] = await conn.execute('SELECT COUNT(*) AS cnt FROM users');
    if (Number(countRows[0].cnt) === 0) {
      const seedEmail = (process.env.SEED_ADMIN_EMAIL || 'admin@grantme.local').trim().toLowerCase();
      const seedPassword = process.env.SEED_ADMIN_PASSWORD || (config.isProduction ? '' : 'ChangeMe123!');
      if (seedPassword) {
        const hash = await bcrypt.hash(seedPassword, 12);
        const [uRes] = await conn.execute(
          `INSERT INTO users (full_name, email, password_hash, scope_type, is_active)
           VALUES ('SA', ?, ?, 'global', 1)`,
          [seedEmail, hash]
        );
        await conn.execute(
          `INSERT INTO user_roles (user_id, role_id, county_id, event_id, is_active)
           VALUES (?, ?, NULL, NULL, 1)`,
          [uRes.insertId, roleIdByCode.get('super_admin')]
        );
      }
    } else {
      await conn.execute(
        `UPDATE users SET full_name = 'SA' WHERE full_name = 'System Super Administrator'`
      );
    }

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = { seed, ROLES, PERMISSIONS, ROLE_PERMISSION_MAP };
