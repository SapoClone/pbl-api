/**
 * Documents loaded straight into the tables (sample data) did not move `finance_code_sequence`: the next code already
 * existed, the transaction rolled back together with the counter, and every later document failed the same way.
 * Runs as the production kind of role: owner of the tables, not a superuser, subject to FORCE ROW LEVEL SECURITY.
 */
import {
  CONSUMER_ENTITIES,
  CONSUMER_MIGRATIONS,
  PRODUCER_ENTITIES,
  PRODUCER_MIGRATIONS,
  databaseOptions,
  initializeDatabase,
  provisionServiceRole,
} from '@pbl/events';
import { DataSource } from 'typeorm';
import { uniqueSchema, useDatabase } from '../../../libs/events/test/it-env';
import { nextFinanceDocumentCode } from '../src/infrastructure/persistence/finance-code.generator';
import { M5_FINANCE_ENTITIES } from '../src/infrastructure/persistence/finance.entities';
import { CreateM5FinanceCore1791900000200 } from '../src/migrations/1791900000200-create-m5-finance-core';
import { SyncFinanceCodeCounters1793700000000 } from '../src/migrations/1793700000000-sync-finance-code-counters';

const T1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const T2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

describe('finance code counters migration as the production database role (Postgres)', () => {
  const schema = uniqueSchema('fin_seq_it');
  const role = `${schema}_app`;
  let admin: DataSource;
  let roleDs: DataSource;
  const t = (name: string) => `"${schema}"."${name}"`;

  const journal = (tenant: string, code: string) =>
    admin.query(
      `INSERT INTO ${t('financial_journals')}
         (tenant_id, code, journal_type, source_type, source_id, idempotency_key, total_debit, total_credit, posted_by)
       VALUES ($1, $2, 'MANUAL', 'TEST', $2, $2, 1000, 1000, 'sample-data')`,
      [tenant, code],
    );
  const next = (tenant: string, prefix: 'JNL' | 'PT') =>
    roleDs.transaction(async (em) => {
      await em.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
      return nextFinanceDocumentCode(em, tenant, prefix);
    });

  beforeAll(async () => {
    useDatabase(schema);
    admin = await initializeDatabase(
      databaseOptions({
        entities: [
          ...M5_FINANCE_ENTITIES,
          ...PRODUCER_ENTITIES,
          ...CONSUMER_ENTITIES,
        ],
        migrations: [
          ...PRODUCER_MIGRATIONS,
          ...CONSUMER_MIGRATIONS,
          CreateM5FinanceCore1791900000200,
        ],
      }),
    );
    await journal(T1, 'JNL000001');
    await journal(T1, 'JNL000007');
    await journal(T1, 'JNL-DEMO-9');
    await journal(T2, 'JNL000002');
    await admin.query(
      `INSERT INTO ${t('finance_code_sequence')} (tenant_id, seq_key, last_value) VALUES ($1, 'JNL', 40)`,
      [T2],
    );

    await provisionServiceRole(admin, schema, role);
    const tables: { tablename: string }[] = await admin.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = $1`,
      [schema],
    );
    for (const { tablename } of tables) {
      await admin.query(`ALTER TABLE ${t(tablename)} OWNER TO "${role}"`);
    }
    roleDs = new DataSource({
      type: 'postgres',
      host: process.env.DATABASE_HOST,
      port: Number(process.env.DATABASE_PORT),
      username: role,
      password: role,
      database: 'pbl',
      schema,
    });
    await roleDs.initialize();
  });

  afterAll(async () => {
    await roleDs?.destroy();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.query(`DROP OWNED BY "${role}"`).catch(() => undefined);
    await admin.query(`DROP ROLE IF EXISTS "${role}"`);
    await admin.destroy();
  });

  it('continues after the highest existing code, never lowers a counter and keeps row-level security forced', async () => {
    await roleDs.transaction(async (em) => {
      await new SyncFinanceCodeCounters1793700000000().up(em.queryRunner!);
    });

    expect(await next(T1, 'JNL')).toBe('JNL000008');
    expect(await next(T2, 'JNL')).toBe('JNL000041');
    expect(await next(T1, 'PT')).toBe('PT000001');

    const unforced = await admin.query(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_policy p ON p.polrelid = c.oid
       WHERE n.nspname = $1 AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`,
      [schema],
    );
    expect(unforced).toEqual([]);
  });
});
