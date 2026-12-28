import { Column, Entity, PrimaryColumn } from 'typeorm';
import type { AiAnswer } from './ai-agent';

export const AI_RUN_KINDS = ['branch', 'chat'] as const;
export type AiRunKind = (typeof AI_RUN_KINDS)[number];
export type AiRunStatus = 'running' | 'done' | 'failed';

/** One question to the AI and its answer; readable only by the account that asked */
@Entity('ai_run')
export class AiRunEntity {
  @PrimaryColumn({ type: 'uuid', primaryKeyConstraintName: 'PK_ai_run_id' })
  id!: string;

  @Column({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string;

  @Column({ name: 'account_id', type: 'uuid' })
  accountId!: string;

  @Column({ name: 'conversation_id', type: 'uuid' })
  conversationId!: string;

  @Column({ type: 'varchar', length: 20 })
  kind!: AiRunKind;

  @Column({ type: 'text' })
  question!: string;

  @Column({ type: 'varchar', length: 20 })
  status!: AiRunStatus;

  @Column({ type: 'jsonb', nullable: true })
  result!: AiAnswer | null;

  @Column({ name: 'input_tokens', type: 'int', default: 0 })
  inputTokens!: number;

  @Column({ name: 'output_tokens', type: 'int', default: 0 })
  outputTokens!: number;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;

  @Column({ name: 'finished_at', type: 'timestamptz', nullable: true })
  finishedAt!: Date | null;
}
