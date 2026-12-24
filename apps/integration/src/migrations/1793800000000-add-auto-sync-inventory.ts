import { qualifiedTable } from '@pbl/events';
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Hand-written because, next to the column, it sets the value of the rows that exist.
 *
 * Whether the shop follows the stock of the store by itself. Until now nothing was really sent to Lazada, so shops that
 * are already connected to Lazada start with the switch off: the store turns it on when the numbers are right.
 *
 * All tenants are updated at once, and with FORCE ROW LEVEL SECURITY even the owner sees no row without a tenant. FORCE
 * is lifted and put back inside the migration's transaction, so no other session ever sees the table without it.
 */
export class AddAutoSyncInventory1793800000000 implements MigrationInterface {
  name = 'AddAutoSyncInventory1793800000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const table = qualifiedTable(queryRunner, 'channel_connections');
    await queryRunner.query(
      `ALTER TABLE ${table} ADD COLUMN "auto_sync_inventory" boolean NOT NULL DEFAULT true`,
    );
    await queryRunner.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
    await queryRunner.query(
      `UPDATE ${table} SET "auto_sync_inventory" = false WHERE "provider" = 'LAZADA'`,
    );
    await queryRunner.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const table = qualifiedTable(queryRunner, 'channel_connections');
    await queryRunner.query(
      `ALTER TABLE ${table} DROP COLUMN "auto_sync_inventory"`,
    );
  }
}
