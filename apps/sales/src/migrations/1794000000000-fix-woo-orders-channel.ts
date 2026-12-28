import { qualifiedTable } from '@pbl/events';
import { MigrationInterface, QueryRunner } from 'typeorm';

/** `[order code, WooCommerce order id]`: both must match, so no Lazada order can be picked up */
const WOO_ORDERS = [
  ['HD-20261217-000001', '2358'],
  ['HD-20261219-000007', '2361'],
  ['HD-20261219-000012', '2362'],
  ['HD-20261219-000013', '2363'],
];

/**
 * Hand-written because it repairs data and changes no schema.
 *
 * Integration sent WooCommerce orders as MARKETPLACE until 2026-12-20 and as ONLINE since. These four were imported
 * before that, so the order list shows them as Lazada orders.
 *
 * With FORCE ROW LEVEL SECURITY even the owner sees no row without a tenant. FORCE is lifted and put back inside the
 * migration's transaction, so no other session ever sees the table without it.
 */
export class FixWooOrdersChannel1794000000000 implements MigrationInterface {
  name = 'FixWooOrdersChannel1794000000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await this.setChannel(queryRunner, 'MARKETPLACE', 'ONLINE');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await this.setChannel(queryRunner, 'ONLINE', 'MARKETPLACE');
  }

  private async setChannel(queryRunner: QueryRunner, from: string, to: string) {
    const orders = qualifiedTable(queryRunner, 'orders');
    await queryRunner.query(
      `ALTER TABLE ${orders} NO FORCE ROW LEVEL SECURITY`,
    );
    for (const [code, externalOrderId] of WOO_ORDERS) {
      await queryRunner.query(
        `UPDATE ${orders} SET channel_type = $1
          WHERE channel_type = $2 AND code = $3 AND external_order_id = $4`,
        [to, from, code, externalOrderId],
      );
    }
    await queryRunner.query(`ALTER TABLE ${orders} FORCE ROW LEVEL SECURITY`);
  }
}
