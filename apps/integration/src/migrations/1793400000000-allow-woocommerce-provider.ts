import { qualifiedTable } from '@pbl/events';
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * WooCommerce joins Shopee and Lazada as a marketplace provider: the connection table's provider check accepts it.
 * `down` puts the two-provider check back, so it must not run while a WooCommerce connection exists.
 */
export class AllowWooCommerceProvider1793400000000
  implements MigrationInterface
{
  name = 'AllowWooCommerceProvider1793400000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const table = qualifiedTable(queryRunner, 'channel_connections');
    await queryRunner.query(
      `ALTER TABLE ${table} DROP CONSTRAINT "CHK_channel_connections_provider"`,
    );
    await queryRunner.query(
      `ALTER TABLE ${table} ADD CONSTRAINT "CHK_channel_connections_provider" CHECK ("provider" IN ('SHOPEE', 'LAZADA', 'WOOCOMMERCE'))`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const table = qualifiedTable(queryRunner, 'channel_connections');
    await queryRunner.query(
      `ALTER TABLE ${table} DROP CONSTRAINT "CHK_channel_connections_provider"`,
    );
    await queryRunner.query(
      `ALTER TABLE ${table} ADD CONSTRAINT "CHK_channel_connections_provider" CHECK ("provider" IN ('SHOPEE', 'LAZADA'))`,
    );
  }
}
