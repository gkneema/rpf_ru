const DEFAULT_SETTINGS = [
  {
    key: 'project_title',
    value: 'Computing Curriculum Teacher Training Grant',
    type: 'string',
    description: 'Official grant display title used across dashboards and reports.'
  },
  {
    key: 'substitute_eligible_for_review',
    value: 'true',
    type: 'boolean',
    description: 'Allow registered substitutes with qualifying initial attendance to qualify for review training.'
  },
  {
    key: 'late_partial_qualifies',
    value: 'false',
    type: 'boolean',
    description: 'Count Late/Partial attendance status as qualifying attendance (false enforces strict Present rule).'
  },
  {
    key: 'default_review_qualifying_days',
    value: '1',
    type: 'integer',
    description: 'Default minimum qualifying initial training days required for review training eligibility.'
  },
  {
    key: 'max_school_visits_without_exception',
    value: '2',
    type: 'integer',
    description: 'Maximum standard visits allowed per school before an authorized supervisor exception is required.'
  },
  {
    key: 'allow_county_supervisor_prereview',
    value: 'true',
    type: 'boolean',
    description: 'Allow County Supervisors to record operational completeness notes prior to final approval.'
  },
  {
    key: 'retention_years',
    value: '7',
    type: 'integer',
    description: 'Minimum number of years historical grant records and audit logs are retained.'
  }
];

const DEFAULT_COUNTIES = [
  { code: 'CTY-01', name: 'Nairobi' },
  { code: 'CTY-02', name: 'Kiambu' },
  { code: 'CTY-03', name: 'Machakos' },
  { code: 'CTY-04', name: 'Kajiado' },
  { code: 'CTY-05', name: 'Nakuru' },
  { code: 'CTY-06', name: 'Kisumu' },
  { code: 'CTY-07', name: 'Mombasa' },
  { code: 'CTY-08', name: 'Uasin Gishu' },
  { code: 'CTY-09', name: 'Meru' },
  { code: 'CTY-10', name: 'Nyeri' }
];

const DEFAULT_SCHOOL_CATEGORIES = [
  { code: 'primary', name: 'Primary School' },
  { code: 'junior_secondary', name: 'Junior Secondary School' },
  { code: 'senior_secondary', name: 'Senior Secondary School' },
  { code: 'special_needs', name: 'Special Needs / Inclusive School' }
];

const DEFAULT_TARGETS = [
  {
    indicator_code: 'teachers_initial_trained',
    reporting_period: 'overall',
    target_value: 400,
    effective_date: '2026-01-01',
    notes: 'Baseline national initial training target across participating counties.'
  },
  {
    indicator_code: 'teachers_review_trained',
    reporting_period: 'overall',
    target_value: 400,
    effective_date: '2026-01-01',
    notes: 'Baseline national review training target for eligible teachers.'
  },
  {
    indicator_code: 'schools_visited',
    reporting_period: 'overall',
    target_value: null,
    effective_date: '2026-01-01',
    notes: 'Unconfirmed baseline target (Spec Sec. 18 #4); dashboards display N/A until configured.'
  },
  {
    indicator_code: 'teachers_cascaded',
    reporting_period: 'overall',
    target_value: 1200,
    effective_date: '2026-01-01',
    notes: 'Baseline curriculum cascading reach target.'
  }
];

async function seed(pool) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    for (const s of DEFAULT_SETTINGS) {
      await conn.execute(
        `INSERT IGNORE INTO project_settings (setting_key, setting_value, value_type, description)
         VALUES (?, ?, ?, ?)`,
        [s.key, s.value, s.type, s.description]
      );
    }

    // Seed 10 configurable counties only when table is empty so admin renames/edits are never overwritten
    const [countyCount] = await conn.execute('SELECT COUNT(*) AS cnt FROM counties');
    if (Number(countyCount[0].cnt) === 0) {
      for (const c of DEFAULT_COUNTIES) {
        await conn.execute(
          'INSERT INTO counties (code, name, is_active) VALUES (?, ?, 1)',
          [c.code, c.name]
        );
      }
    }

    // Seed default school categories only when table is empty
    const [catCount] = await conn.execute('SELECT COUNT(*) AS cnt FROM school_categories');
    if (Number(catCount[0].cnt) === 0) {
      for (const cat of DEFAULT_SCHOOL_CATEGORIES) {
        await conn.execute(
          'INSERT INTO school_categories (code, name, is_active) VALUES (?, ?, 1)',
          [cat.code, cat.name]
        );
      }
    }

    // Seed baseline project targets only when table is empty
    const [targetCount] = await conn.execute('SELECT COUNT(*) AS cnt FROM project_targets');
    if (Number(targetCount[0].cnt) === 0) {
      for (const t of DEFAULT_TARGETS) {
        await conn.execute(
          `INSERT INTO project_targets
           (indicator_code, county_id, school_category_id, reporting_period, target_value, effective_date, notes, is_active)
           VALUES (?, NULL, NULL, ?, ?, ?, ?, 1)`,
          [t.indicator_code, t.reporting_period, t.target_value, t.effective_date, t.notes]
        );
      }
    }

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = {
  seed,
  DEFAULT_SETTINGS,
  DEFAULT_COUNTIES,
  DEFAULT_SCHOOL_CATEGORIES,
  DEFAULT_TARGETS
};
