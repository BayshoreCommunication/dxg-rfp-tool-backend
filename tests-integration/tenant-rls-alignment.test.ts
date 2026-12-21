// ORG-105: with one organization per customer, Postgres row-level security is a real tenant
// boundary. Every check enumerates tables from the catalog, so a new table is covered (or fails)
// without editing this file. Behaviour is checked through the non-superuser app role, because
// superusers ignore row-level security.
import { TEST_APP_ROLE_URL } from './env';
import { ensureAppRole, ensureMigrated, ensureServices, seedTenant, setTenantGuc, type Tenant } from './setup';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, test } from 'node:test';
import { Pool, type PoolClient } from 'pg';
import { closePostgres, postgresPool } from '../config/postgres';

// Migration 064: DXG's corpus, readable by every organization once a platform is marked.
const PLATFORM_READ_TABLES = [
  'expert_rules', 'governed_assets', 'knowledge_fragment_embeddings', 'knowledge_import_batches',
  'knowledge_import_documents', 'knowledge_release_fragments', 'knowledge_releases', 'knowledge_source_fragments',
  'pricing_confidence_rules', 'pricing_modifiers', 'pricing_records', 'pricing_regional_factors',
];
// Global configuration rows (organization_id NULL) every organization reads; only migrations write them.
const GLOBAL_READ_TABLES = ['ai_kill_switches', 'ai_provider_policies'];
// Usage rates (migration 066): tenants read platform rows and their own, and write none.
// plan_enforcement (070): the switch of each plan check, platform rows read like the catalog.
// plan_version_prices (071): the Stripe price of a plan version, platform rows read like the catalog.
// billing_settings (072): the grace period after a failed payment, read like the catalog.
const RATE_TABLES = ['ai_model_prices', 'billing_settings', 'credit_rules', 'plan_enforcement', 'plan_version_prices', 'plan_versions', 'plans'];

// Migration 069: the staff catalog writer (a NOLOGIN role only migration 069's functions run as)
// may add and change platform rows of the catalog and rates, and nothing else.
const CATALOG_WRITER = '{rfpilot_catalog_writer}';
const CATALOG_WRITER_POLICIES: Record<string, { cmd: string; qual: string | null; check: string | null }[]> = {
  // Migration 070: the writer reads and changes a switch's mode; it never adds or removes one.
  plan_enforcement: [
    { cmd: 'SELECT', qual: '(organization_id IS NULL)', check: null },
    { cmd: 'UPDATE', qual: '(organization_id IS NULL)', check: '(organization_id IS NULL)' },
  ],
  // Migration 072: the writer changes a billing setting's value; it never adds or removes one.
  billing_settings: [
    { cmd: 'SELECT', qual: '(organization_id IS NULL)', check: null },
    { cmd: 'UPDATE', qual: '(organization_id IS NULL)', check: '(organization_id IS NULL)' },
  ],
  // Migration 071: the writer records a version's Stripe price; it never changes or removes one.
  plan_version_prices: [
    { cmd: 'SELECT', qual: '(organization_id IS NULL)', check: null },
    { cmd: 'INSERT', qual: null, check: '(organization_id IS NULL)' },
  ],
  plans: [
    { cmd: 'SELECT', qual: '(organization_id IS NULL)', check: null },
    { cmd: 'INSERT', qual: null, check: '(organization_id IS NULL)' },
    { cmd: 'UPDATE', qual: '(organization_id IS NULL)', check: '(organization_id IS NULL)' },
  ],
  plan_versions: [
    { cmd: 'SELECT', qual: '(organization_id IS NULL)', check: null },
    { cmd: 'INSERT', qual: null, check: '(organization_id IS NULL)' },
    { cmd: 'UPDATE', qual: '(organization_id IS NULL)', check: '(organization_id IS NULL)' },
    { cmd: 'DELETE', qual: "((organization_id IS NULL) AND (status = 'draft'::text))", check: null },
  ],
  credit_rules: [
    { cmd: 'SELECT', qual: '(organization_id IS NULL)', check: null },
    { cmd: 'INSERT', qual: null, check: '(organization_id IS NULL)' },
  ],
  ai_model_prices: [
    { cmd: 'SELECT', qual: '(organization_id IS NULL)', check: null },
    { cmd: 'INSERT', qual: null, check: '(organization_id IS NULL)' },
  ],
  catalog_changes: [
    { cmd: 'SELECT', qual: 'true', check: null },
    { cmd: 'INSERT', qual: null, check: 'true' },
  ],
};

const TENANT = '(organization_id = rfpilot.current_organization_id())';
const TENANT_OR_GLOBAL = '((organization_id IS NULL) OR (organization_id = rfpilot.current_organization_id()))';
const PLATFORM = '(organization_id = rfpilot.platform_organization_id())';

let appPool: Pool;
let a: Tenant;
let b: Tenant;
let tenantTables: string[];

const asTenant = async <T>(tenant: Tenant, work: (client: PoolClient) => Promise<T>): Promise<T> => {
  const client = await appPool.connect();
  try {
    await client.query('BEGIN');
    await setTenantGuc(client, tenant.organizationId, tenant.organizationMongoId);
    return await work(client);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
};

const seedRows = async (tenant: Tenant) => {
  const pool = postgresPool();
  const conversation = crypto.randomUUID();
  await pool.query('INSERT INTO rfpilot.conversations(id,organization_id,proposal_reference_id,owner_external_user_id) VALUES($1,$2,$3,$4)',
    [conversation, tenant.organizationId, tenant.proposalReferenceId, tenant.actorUserMongoId]);
  await pool.query("INSERT INTO rfpilot.conversation_messages(id,organization_id,conversation_id,ordinal,role,kind,content) VALUES($1,$2,$3,1,'user','note','private')",
    [crypto.randomUUID(), tenant.organizationId, conversation]);
  await pool.query('INSERT INTO rfpilot.guidance_reports(id,organization_id,proposal_reference_id,actor_external_user_id,proposal_version,overall_completeness,correlation_id) VALUES($1,$2,$3,$4,1,0.5,$5)',
    [crypto.randomUUID(), tenant.organizationId, tenant.proposalReferenceId, tenant.actorUserMongoId, crypto.randomUUID()]);
  await pool.query(`INSERT INTO rfpilot.pricing_records(id,organization_id,category,item_label,unit,amount_low_minor,amount_mid_minor,amount_high_minor,currency,status,created_by_external_user_id)
    VALUES($1,$2,'audio','Private line','per_day',1,2,3,'USD','approved',$3)`, [crypto.randomUUID(), tenant.organizationId, tenant.actorUserMongoId]);
  await pool.query("INSERT INTO rfpilot.audit_events(id,organization_id,actor_external_user_id,action,target_type,decision,correlation_id) VALUES($1,$2,$3,'rls_fixture','proposal','allowed',$4)",
    [crypto.randomUUID(), tenant.organizationId, tenant.actorUserMongoId, crypto.randomUUID()]);
  await pool.query(`INSERT INTO rfpilot.source_extraction_runs(id,organization_id,proposal_reference_id,vendor_submission_mongo_id,vendor_submission_version_mongo_id,source_kind,source_label,mime_type,source_checksum,policy_version,idempotency_key)
    VALUES($1,$2,$3,$4,$5,'cover_message','cover','text/plain',$6,'v1',$7)`,
    [crypto.randomUUID(), tenant.organizationId, tenant.proposalReferenceId, tenant.organizationMongoId, tenant.actorUserMongoId,
      crypto.randomBytes(32).toString('hex'), `rls-${crypto.randomUUID()}`]);
};

before(async () => {
  await ensureServices();
  ensureMigrated();
  await ensureAppRole();
  appPool = new Pool({ connectionString: TEST_APP_ROLE_URL, max: 2 });
  a = await seedTenant('RLS A');
  b = await seedTenant('RLS B');
  await seedRows(a);
  await seedRows(b);
  tenantTables = (await postgresPool().query<{ name: string }>(
    `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute att ON att.attrelid = c.oid AND att.attname = 'organization_id' AND NOT att.attisdropped
      WHERE n.nspname = 'rfpilot' AND c.relkind = 'r' ORDER BY 1`,
  )).rows.map((r) => r.name);
});

after(async () => {
  await appPool?.end();
  await closePostgres();
});

test('the app role is subject to row-level security', async () => {
  const role = (await appPool.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user')).rows[0];
  assert.deepEqual(role, { rolsuper: false, rolbypassrls: false });
});

test('every table with an organization forces row-level security', async () => {
  assert.ok(tenantTables.length > 100, `found ${tenantTables.length} tenant tables`);
  const unforced = (await postgresPool().query<{ name: string }>(
    `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'rfpilot' AND c.relname = ANY($1) AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`, [tenantTables],
  )).rows.map((r) => r.name);
  assert.deepEqual(unforced, []);
});

test('every policy is the tenant policy, the platform corpus read, or a global configuration read', async () => {
  const all = (await postgresPool().query<{ table: string; name: string; cmd: string; qual: string; check: string | null; roles: string }>(
    "SELECT tablename AS table, policyname AS name, cmd, qual, with_check AS check, roles::text AS roles FROM pg_policies WHERE schemaname = 'rfpilot' ORDER BY 1, 2",
  )).rows;
  // The catalog writer's policies apply to that role alone and only in their approved shapes.
  const writer = all.filter((p) => p.roles === CATALOG_WRITER);
  const writerUnexpected = writer.filter((p) => !(CATALOG_WRITER_POLICIES[p.table] ?? []).some((shape) =>
    shape.cmd === p.cmd && shape.qual === p.qual && shape.check === p.check));
  assert.deepEqual(writerUnexpected, [], 'a catalog writer policy outside the approved shapes');
  assert.equal(writer.length, Object.values(CATALOG_WRITER_POLICIES).flat().length, 'every approved catalog writer policy exists');
  const policies = all.filter((p) => p.roles !== CATALOG_WRITER);
  assert.deepEqual(policies.filter((p) => p.roles !== '{public}'), [], 'every other policy applies to every role');
  const unexpected = policies.filter((p) => {
    if (p.table === 'organizations') return !(
      (p.cmd === 'ALL' && p.qual === '((external_mongo_id)::text = (rfpilot.current_organization_mongo_id())::text)' && p.check === p.qual) ||
      (p.cmd === 'SELECT' && p.qual === 'is_platform') ||
      // Migration 070: a tenant reads its own row by its Postgres id too (the AI credit check).
      (p.cmd === 'SELECT' && p.qual === '(id = rfpilot.current_organization_id())' && p.check === null));
    if (p.cmd === 'ALL' && p.qual === TENANT && p.check === TENANT) return false;
    if (p.cmd === 'SELECT' && p.qual === PLATFORM && p.check === null && PLATFORM_READ_TABLES.includes(p.table)) return false;
    // Global rows are readable; writes stay with the tenant's own rows (migration 065).
    if (p.cmd === 'ALL' && p.qual === TENANT_OR_GLOBAL && p.check === TENANT && GLOBAL_READ_TABLES.includes(p.table)) return false;
    if (p.cmd === 'SELECT' && p.qual === TENANT_OR_GLOBAL && p.check === null && RATE_TABLES.includes(p.table)) return false;
    return true;
  });
  assert.deepEqual(unexpected, [], 'a policy outside the approved shapes widens what a tenant can read or write');
  const covered = new Set(policies.filter((p) => p.cmd === 'ALL' || (p.cmd === 'SELECT' && RATE_TABLES.includes(p.table))).map((p) => p.table));
  assert.deepEqual(tenantTables.filter((t) => !covered.has(t)), [], 'every tenant table has a tenant policy');
  assert.deepEqual(policies.filter((p) => p.qual === PLATFORM).map((p) => p.table).sort(), [...PLATFORM_READ_TABLES].sort());
});

test('a tenant sees no row of another organization in any table', async () => {
  const foreignRows = (orgA: string) => `organization_id IS DISTINCT FROM '${orgA}'::uuid`;
  const leaks: Record<string, number> = {};
  let exercised = 0;
  for (const [self, other] of [[a, b], [b, a]] as const) {
    for (const table of tenantTables) {
      // Rows that exist for someone else, counted as superuser; if none, this table proves nothing here.
      const present = Number((await postgresPool().query(`SELECT count(*) FROM rfpilot."${table}" WHERE ${foreignRows(self.organizationId)}`)).rows[0].count);
      if (!present) continue;
      if (self === a) exercised++;
      const allowed = GLOBAL_READ_TABLES.includes(table) || RATE_TABLES.includes(table) ? ' AND organization_id IS NOT NULL' : '';
      const visible = await asTenant(self, async (c) =>
        Number((await c.query(`SELECT count(*) FROM rfpilot."${table}" WHERE ${foreignRows(self.organizationId)}${allowed}`)).rows[0].count));
      if (visible) leaks[`${table} (as ${self === a ? 'A' : 'B'})`] = visible;
    }
    void other;
  }
  assert.deepEqual(leaks, {});
  // The seeded fixture alone covers these; run inside the suite, earlier tests' rows cover far more.
  assert.ok(exercised >= 9, `exercised ${exercised} of ${tenantTables.length} tables`);
  console.log(`# tenant RLS isolation exercised on ${exercised} of ${tenantTables.length} tables`);
});

test('a tenant cannot write a row into another organization or a global row', async () => {
  for (const [label, sql, params] of [
    ['users', 'INSERT INTO rfpilot.users(organization_id,external_mongo_id) VALUES($1,$2)', () => [b.organizationId, crypto.randomBytes(12).toString('hex')]],
    ['audit_events', "INSERT INTO rfpilot.audit_events(id,organization_id,action,target_type,decision,correlation_id) VALUES($1,$2,'forged','proposal','allowed',$3)", () => [crypto.randomUUID(), b.organizationId, crypto.randomUUID()]],
    ['guidance_reports', 'UPDATE rfpilot.guidance_reports SET organization_id=$1 WHERE organization_id=$2', () => [b.organizationId, a.organizationId]],
  ] as const) {
    await assert.rejects(asTenant(a, (c) => c.query(sql, params())), /row-level security/, label);
  }
  await assert.rejects(asTenant(a, (c) => c.query(
    "UPDATE rfpilot.ai_provider_policies SET model = 'tampered' WHERE organization_id IS NULL RETURNING id",
  ).then((r) => { if (r.rowCount === 0) throw new Error('no global policy to test against'); return r; })), /row-level security/, 'global AI policy');
});

test('the catalog writer functions run as the writer with a pinned search path, for editors only', async () => {
  const functions = (await postgresPool().query<{ name: string; definer: boolean; config: string | null; owner: string; acl: string | null }>(
    `SELECT p.proname AS name, p.prosecdef AS definer, array_to_string(p.proconfig, ',') AS config,
            pg_get_userbyid(p.proowner) AS owner, p.proacl::text AS acl
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'rfpilot' AND p.proname LIKE 'catalog\\_%' ORDER BY 1`,
  )).rows;
  assert.deepEqual(functions.map((f) => f.name), [
    'catalog_add_credit_rule', 'catalog_add_model_price', 'catalog_check_version', 'catalog_create_plan', 'catalog_discard_draft',
    'catalog_history', 'catalog_publish', 'catalog_record', 'catalog_record_move', 'catalog_record_stripe_price', 'catalog_save_draft', 'catalog_set_enforcement', 'catalog_set_grace_days',
    'catalog_update_plan',
  ]);
  for (const f of functions) {
    assert.equal(f.owner, 'rfpilot_catalog_writer', f.name);
    assert.equal(f.config, 'search_path=pg_catalog, pg_temp', f.name);
    // No grant to PUBLIC (an ACL entry starting "=") and none to anyone but the owner and editors.
    const grantees = (f.acl ?? '').replace(/[{}"]/g, '').split(',').filter(Boolean).map((entry) => entry.split('=')[0]);
    assert.ok(f.acl !== null, `${f.name} keeps the default PUBLIC execute`);
    assert.ok(!grantees.includes(''), `${f.name} is executable by PUBLIC`);
    const allowed = f.name === 'catalog_record' || f.name === 'catalog_check_version' ? ['rfpilot_catalog_writer'] : ['rfpilot_catalog_writer', 'rfpilot_catalog_editor'];
    assert.deepEqual([...new Set(grantees)].sort(), allowed.sort(), f.name);
    if (f.name !== 'catalog_check_version') assert.equal(f.definer, true, `${f.name} is SECURITY DEFINER`);
  }
  const grants = (await postgresPool().query<{ grant: string }>(
    `SELECT table_name || ':' || string_agg(privilege_type, ',' ORDER BY privilege_type) AS grant
       FROM information_schema.role_table_grants WHERE grantee = 'rfpilot_catalog_writer' AND table_schema = 'rfpilot'
      GROUP BY table_name ORDER BY table_name`,
  )).rows.map((r) => r.grant);
  assert.deepEqual(grants, [
    'ai_model_prices:INSERT,SELECT', 'billing_settings:SELECT,UPDATE', 'catalog_changes:INSERT,SELECT', 'credit_rules:INSERT,SELECT',
    'plan_enforcement:SELECT,UPDATE', 'plan_version_prices:INSERT,SELECT', 'plan_versions:DELETE,INSERT,SELECT,UPDATE',
    'plans:DELETE,INSERT,SELECT,UPDATE',
  ], 'the writer can touch these eight platform tables and nothing else');
});
