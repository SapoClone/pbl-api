/**
 * Four WooCommerce orders were imported before integration sent them as ONLINE, so they are shown as Lazada orders.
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
import { CreateSalesTables1791800000000 } from '../src/migrations/1791800000000-create-sales-tables';
import { AddOrderIdempotency1791800000200 } from '../src/migrations/1791800000200-add-order-idempotency';
import { CreateCheckoutWorkflow1791800000300 } from '../src/migrations/1791800000300-create-checkout-workflow';
import { CreateM3SalesCore1791900000200 } from '../src/migrations/1791900000200-create-m3-sales-core';
import { FixWooOrdersChannel1794000000000 } from '../src/migrations/1794000000000-fix-woo-orders-channel';

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACTOR = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

describe('WooCommerce orders channel migration as the production database role (Postgres)', () => {
  const schema = uniqueSchema('sales_woo_it');
  const role = `${schema}_app`;
  let admin: DataSource;
  let roleDs: DataSource;
  const t = (name: string) => `"${schema}"."${name}"`;

  const order = (code: string, externalId: string | null, channel: string) =>
    admin.query(
      `INSERT INTO ${t('orders')}
         (id, tenant_id, code, branch_id, payment_method, total_amount, item_count, created_by, channel_type, external_order_id)
       VALUES (gen_random_uuid(), $1, $2, $3, 'cod', 1000, 1, $3, $4, $5)`,
      [TENANT, code, ACTOR, channel, externalId],
    );
  const channels = async () => {
    const rows: { code: string; channel_type: string }[] = await admin.query(
      `SELECT code, channel_type FROM ${t('orders')} ORDER BY code`,
    );
    return Object.fromEntries(rows.map((r) => [r.code, r.channel_type]));
  };

  beforeAll(async () => {
    useDatabase(schema);
    admin = await initializeDatabase(
      databaseOptions({
        entities: [...PRODUCER_ENTITIES, ...CONSUMER_ENTITIES],
        migrations: [
          ...PRODUCER_MIGRATIONS,
          ...CONSUMER_MIGRATIONS,
          CreateSalesTables1791800000000,
          AddOrderIdempotency1791800000200,
          CreateCheckoutWorkflow1791800000300,
          CreateM3SalesCore1791900000200,
        ],
      }),
    );
    await order('HD-20261217-000001', '2358', 'MARKETPLACE');
    await order('HD-20261219-000007', '2361', 'MARKETPLACE');
    await order('HD-20261219-000012', '2362', 'MARKETPLACE');
    await order('HD-20261219-000013', '2363', 'MARKETPLACE');
    await order('HD-20261227-000001', '535548129380318', 'MARKETPLACE');
    await order('HD-20261219-000099', '2361', 'MARKETPLACE');
    await order('HD-20261219-000001', null, 'POS');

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

  it('moves only the four orders to ONLINE, keeps row-level security forced, and can be undone', async () => {
    const before = await channels();

    await roleDs.transaction((em) =>
      new FixWooOrdersChannel1794000000000().up(em.queryRunner!),
    );
    expect(await channels()).toEqual({
      ...before,
      'HD-20261217-000001': 'ONLINE',
      'HD-20261219-000007': 'ONLINE',
      'HD-20261219-000012': 'ONLINE',
      'HD-20261219-000013': 'ONLINE',
    });
    const [rls] = await admin.query(
      `SELECT relrowsecurity AND relforcerowsecurity AS forced FROM pg_class WHERE oid = $1::regclass`,
      [t('orders')],
    );
    expect(rls.forced).toBe(true);

    await roleDs.transaction((em) =>
      new FixWooOrdersChannel1794000000000().down(em.queryRunner!),
    );
    expect(await channels()).toEqual(before);
  });
});
