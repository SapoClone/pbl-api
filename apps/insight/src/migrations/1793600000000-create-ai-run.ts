import { enableTenantRlsPolicy, qualifiedTable } from '@pbl/events';
import { MigrationInterface, QueryRunner } from 'typeorm';

/** Written by hand like the other insight migrations: the generator cannot express the row-level security policy */
export class CreateAiRun1793600000000 implements MigrationInterface {
  name = 'CreateAiRun1793600000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const run = qualifiedTable(queryRunner, 'ai_run');
    await queryRunner.query(`
      CREATE TABLE ${run} (
        "id" uuid NOT NULL,
        "tenant_id" uuid NOT NULL,
        "account_id" uuid NOT NULL,
        "conversation_id" uuid NOT NULL,
        "kind" character varying(20) NOT NULL,
        "question" text NOT NULL,
        "status" character varying(20) NOT NULL,
        "result" jsonb,
        "input_tokens" integer NOT NULL DEFAULT 0,
        "output_tokens" integer NOT NULL DEFAULT 0,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "finished_at" TIMESTAMP WITH TIME ZONE,
        CONSTRAINT "PK_ai_run_id" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_ai_run_status" CHECK ("status" IN ('running', 'done', 'failed'))
      )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_ai_run_tenant_created" ON ${run} ("tenant_id", "created_at")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_ai_run_conversation" ON ${run} ("conversation_id", "created_at")`,
    );
    // not forced on the owner: insight filters by tenant in every query (see CreateNotifications1792000000200)
    await enableTenantRlsPolicy(queryRunner, run, undefined, false);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TABLE IF EXISTS ${qualifiedTable(queryRunner, 'ai_run')}`,
    );
  }
}
