import { qualifiedTable } from '@pbl/events';
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A disconnected shop can be removed from the store's list. The row stays (order references and SKU mappings hang
 * off it, and a shop is unique per provider), it is only marked so that the list leaves it out.
 */
export class AddConnectionRemovedAt1793500000000 implements MigrationInterface {
  name = 'AddConnectionRemovedAt1793500000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const table = qualifiedTable(queryRunner, 'channel_connections');
    await queryRunner.query(
      `ALTER TABLE ${table} ADD COLUMN "removed_at" timestamptz`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const table = qualifiedTable(queryRunner, 'channel_connections');
    await queryRunner.query(`ALTER TABLE ${table} DROP COLUMN "removed_at"`);
  }
}
