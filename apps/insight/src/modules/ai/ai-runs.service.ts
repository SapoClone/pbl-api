import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { TenantScopedRepository } from '@pbl/common';
import { randomUUID } from 'crypto';
import { DataSource, MoreThanOrEqual } from 'typeorm';
import { BranchScope } from '../../common/branch-scope';
import { toReportingDateBucket } from '../../domain/insight-domain';
import { InsightErrorCode } from '../../insight-errors';
import { AiAgent, AiAgentRequest } from './ai-agent';
import { AiRunEntity } from './ai-run.entity';
import type { StartAiRunReqDto } from './ai.dto';

const DEFAULT_DAILY_LIMIT = 50;
const HISTORY_TURNS = 6;
const RUN_TIMEOUT_MS = 90_000;
/** Still `running` after this: the process that answered it is gone */
const LOST_AFTER_MS = 120_000;

/** Runs questions to the AI in the background: a run can outlast the gateway's 30 seconds, so the web polls it */
@Injectable()
export class AiRunsService {
  private readonly logger = new Logger(AiRunsService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly agent: AiAgent,
  ) {}

  private get runs() {
    return TenantScopedRepository.forEntity(this.dataSource, AiRunEntity);
  }

  async start(accountId: string, scope: BranchScope, dto: StartAiRunReqDto) {
    if (!this.agent.enabled) {
      throw new ServiceUnavailableException({
        errorCode: InsightErrorCode.AI_NOT_CONFIGURED,
        message: 'Trợ lý AI chưa được bật.',
      });
    }
    const limit = Number(process.env.AI_DAILY_LIMIT) || DEFAULT_DAILY_LIMIT;
    const today = new Date(
      `${toReportingDateBucket(new Date())}T00:00:00+07:00`,
    );
    const used = await this.runs.count({
      where: { createdAt: MoreThanOrEqual(today) },
    });
    if (used >= limit) {
      throw new HttpException(
        {
          errorCode: InsightErrorCode.AI_DAILY_LIMIT,
          message: `Cửa hàng đã dùng hết ${limit} lượt hỏi AI hôm nay.`,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const run = new AiRunEntity();
    run.id = randomUUID();
    run.accountId = accountId;
    run.conversationId = dto.conversationId ?? randomUUID();
    run.kind = dto.kind;
    run.question =
      dto.kind === 'branch'
        ? `So sánh và phân tích các chi nhánh từ ${dto.from} đến ${dto.to}: chi nhánh nào tốt, chi nhánh nào cần chú ý, chênh lệch ở đâu, nên làm gì.`
        : dto.question!;
    run.status = 'running';
    const history = await this.history(accountId, run.conversationId);
    await this.runs.save(run);

    void this.execute(run.id, {
      question: run.question,
      history,
      scope,
      branches: dto.branches ?? [],
      signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
    });
    return {
      id: run.id,
      conversationId: run.conversationId,
      status: run.status,
    };
  }

  async get(accountId: string, id: string) {
    const run = await this.runs.findOneBy({ id, accountId });
    if (!run) {
      throw new NotFoundException({
        errorCode: InsightErrorCode.AI_RUN_NOT_FOUND,
        message: 'Không tìm thấy câu hỏi này.',
      });
    }
    const lost =
      run.status === 'running' &&
      Date.now() - run.createdAt.getTime() > LOST_AFTER_MS;
    return {
      id: run.id,
      conversationId: run.conversationId,
      kind: run.kind,
      question: run.question,
      status: lost ? ('failed' as const) : run.status,
      result: run.result,
      createdAt: run.createdAt,
    };
  }

  private async history(accountId: string, conversationId: string) {
    const turns = await this.runs.find({
      where: { accountId, conversationId, status: 'done' },
      order: { createdAt: 'DESC' },
      take: HISTORY_TURNS,
    });
    return turns.reverse().map((turn) => ({
      question: turn.question,
      answer: [turn.result!.summary, ...turn.result!.findings].join('\n'),
    }));
  }

  /** Never rejects: nobody waits for it */
  private async execute(id: string, request: AiAgentRequest): Promise<void> {
    try {
      const { answer, inputTokens, outputTokens } =
        await this.agent.answer(request);
      await this.runs.update(
        { id },
        {
          status: 'done',
          result: answer as object,
          inputTokens,
          outputTokens,
          finishedAt: new Date(),
        },
      );
    } catch (error) {
      // an OpenAI error message can quote the request or part of the key: log its kind only
      const { name, status } = error as { name?: string; status?: number };
      this.logger.error(`AI run ${id} failed: ${name} ${status ?? ''}`);
      await this.runs
        .update({ id }, { status: 'failed', finishedAt: new Date() })
        .catch(() => undefined);
    }
  }
}
