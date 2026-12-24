import { qualifiedTable } from '@pbl/events';
import { MigrationInterface, QueryRunner } from 'typeorm';

/** Every table whose `code` comes from `nextFinanceDocumentCode` */
const CODED_TABLES = [
  'financial_journals',
  'cashbook_entries',
  'customer_receivables',
  'supplier_payables',
  'customer_credit_authorizations',
  'payment_settlements',
  'refund_operations',
  'cod_receivables',
  'cod_settlement_batches',
  'financial_adjustments',
  'reconciliation_runs',
];

/**
 * Hand-written because it repairs data and changes no schema.
 *
 * Documents loaded straight into the tables did not move `finance_code_sequence`, so the next code was already taken:
 * the insert failed, the rollback took the counter back with it, and every later payment of that store failed the same
 * way. This moves each counter up to the highest code in use; a counter that is already higher stays.
 *
 * All tenants are read at once, and with FORCE ROW LEVEL SECURITY even the owner sees no row without a tenant. FORCE is
 * lifted and put back inside the migration's transaction, so no other session ever sees the tables without it.
 */
export class SyncFinanceCodeCounters1793700000000
  implements MigrationInterface
{
  name = 'SyncFinanceCodeCounters1793700000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const counters = qualifiedTable(queryRunner, 'finance_code_sequence');
    const sources = CODED_TABLES.map((name) =>
      qualifiedTable(queryRunner, name),
    );

    for (const table of [counters, ...sources]) {
      await queryRunner.query(
        `ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`,
      );
    }
    for (const table of sources) {
      await queryRunner.query(`
        INSERT INTO ${counters} AS c (tenant_id, seq_key, last_value, updated_at)
        SELECT tenant_id, substring(code FROM '^[A-Z]+'), max(substring(code FROM '[0-9]+$')::bigint), now()
        FROM ${table}
        WHERE code ~ '^[A-Z]{2,3}[0-9]{6,12}$'
        GROUP BY 1, 2
        ON CONFLICT (tenant_id, seq_key) DO UPDATE
        SET last_value = GREATEST(c.last_value, EXCLUDED.last_value), updated_at = now()
      `);
    }
    for (const table of [counters, ...sources]) {
      await queryRunner.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
    }
  }

  /** Nothing to undo: a lower counter would only bring the collisions back */
  async down(): Promise<void> {}
}
