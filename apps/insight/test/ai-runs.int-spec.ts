/** The AI runs against a real Postgres: who may read a run, the daily limit, history, failures. The model is a fake. */
import { HttpException } from '@nestjs/common';
import { RequestContext } from '@pbl/common';
import { databaseOptions, initializeDatabase } from '@pbl/events';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { uniqueSchema, useDatabase } from '../../../libs/events/test/it-env';
import { CreateAiRun1793600000000 } from '../src/migrations/1793600000000-create-ai-run';
import type { AiAgent, AiAgentRequest } from '../src/modules/ai/ai-agent';
import { AiRunEntity } from '../src/modules/ai/ai-run.entity';
import { AiRunsService } from '../src/modules/ai/ai-runs.service';

const TENANT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TENANT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ME = '99999999-9999-4999-8999-999999999999';
const OTHER = '88888888-8888-4888-8888-888888888888';

describe('AI runs (real Postgres, fake model)', () => {
  const schema = uniqueSchema('insight_ai_it');
  let dataSource: DataSource;
  let service: AiRunsService;
  const done = (summary: string) => ({
    answer: {
      title: 'T',
      summary,
      findings: ['F'],
      suggestions: [],
      blocks: [],
      sources: [],
    },
    inputTokens: 10,
    outputTokens: 2,
  });
  const agent = { enabled: true, answer: jest.fn() };
  const as = <T>(tenantId: string, work: () => Promise<T>) =>
    RequestContext.run({ tenantId, requestId: 'it' }, work);
  const chat = (question: string, conversationId?: string) => ({
    kind: 'chat' as const,
    question,
    conversationId,
    branches: [],
  });
  const settled = async (tenant: string, account: string, id: string) => {
    for (let i = 0; i < 50; i++) {
      const run = await as(tenant, () => service.get(account, id));
      if (run.status !== 'running') return run;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('still running');
  };
  const ask = async (question: string, conversationId?: string) => {
    const run = await as(TENANT_A, () =>
      service.start(ME, null, chat(question, conversationId)),
    );
    return settled(TENANT_A, ME, run.id);
  };

  beforeAll(async () => {
    useDatabase(schema);
    dataSource = await initializeDatabase(
      databaseOptions({
        entities: [AiRunEntity],
        migrations: [CreateAiRun1793600000000],
      }),
    );
    service = new AiRunsService(dataSource, agent as unknown as AiAgent);
  });
  afterAll(async () => {
    await dataSource.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await dataSource.destroy();
  });
  beforeEach(async () => {
    await dataSource.query(`DELETE FROM "${schema}"."ai_run"`);
    agent.enabled = true;
    agent.answer.mockReset().mockResolvedValue(done('S'));
    delete process.env.AI_DAILY_LIMIT;
  });

  it('answers in the background and stores the answer and the tokens', async () => {
    const run = await ask('Doanh thu hôm nay?');
    expect(run).toMatchObject({
      status: 'done',
      question: 'Doanh thu hôm nay?',
      result: { summary: 'S' },
    });
    const row = await dataSource
      .getRepository(AiRunEntity)
      .findOneByOrFail({ id: run.id });
    expect(row).toMatchObject({ inputTokens: 10, outputTokens: 2 });
  });

  it('shows a run to nobody but the account and store that asked', async () => {
    const { id } = await ask('Q');
    await expect(as(TENANT_A, () => service.get(OTHER, id))).rejects.toThrow(
      HttpException,
    );
    await expect(as(TENANT_B, () => service.get(ME, id))).rejects.toThrow(
      HttpException,
    );
  });

  it('sends the last six answered turns of my conversation only', async () => {
    const conversationId = randomUUID();
    for (let i = 1; i <= 7; i++) await ask(`Q${i}`, conversationId);
    await ask('ngoài lề', randomUUID());
    await ask('Q8', conversationId);
    const request = agent.answer.mock.calls.at(-1)![0] as AiAgentRequest;
    expect(request.history.map((turn) => turn.question)).toEqual([
      'Q2',
      'Q3',
      'Q4',
      'Q5',
      'Q6',
      'Q7',
    ]);
    expect(request.history[0].answer).toContain('S');

    // someone else who names my conversation gets none of it
    const theirs = await as(TENANT_A, () =>
      service.start(OTHER, null, chat('Q9', conversationId)),
    );
    await settled(TENANT_A, OTHER, theirs.id);
    expect(agent.answer.mock.calls.at(-1)![0].history).toEqual([]);
  });

  it('stops a store at its daily limit, and only that store', async () => {
    process.env.AI_DAILY_LIMIT = '2';
    await ask('1');
    await ask('2');
    await expect(
      as(TENANT_A, () => service.start(OTHER, null, chat('3'))),
    ).rejects.toMatchObject({ status: 429 });
    await expect(
      as(TENANT_B, () => service.start(ME, null, chat('1'))),
    ).resolves.toBeTruthy();

    // yesterday's runs do not count
    await dataSource.query(
      `UPDATE "${schema}"."ai_run" SET "created_at" = now() - interval '25 hours'`,
    );
    await expect(ask('3')).resolves.toBeTruthy();
  });

  it('is 503 without an API key and stores nothing', async () => {
    agent.enabled = false;
    await expect(
      as(TENANT_A, () => service.start(ME, null, chat('Q'))),
    ).rejects.toMatchObject({ status: 503 });
    expect(await dataSource.getRepository(AiRunEntity).count()).toBe(0);
  });

  it('marks a run failed when the model fails, without its message', async () => {
    agent.answer.mockRejectedValue(new Error('secret detail'));
    const run = await ask('Q');
    expect(run.status).toBe('failed');
    expect(JSON.stringify(run)).not.toContain('secret');
  });

  it('calls a run that a restart left behind failed after two minutes', async () => {
    agent.answer.mockReturnValue(new Promise(() => undefined));
    const { id } = await as(TENANT_A, () => service.start(ME, null, chat('Q')));
    expect((await as(TENANT_A, () => service.get(ME, id))).status).toBe(
      'running',
    );
    await dataSource.query(
      `UPDATE "${schema}"."ai_run" SET "created_at" = now() - interval '3 minutes'`,
    );
    expect((await as(TENANT_A, () => service.get(ME, id))).status).toBe(
      'failed',
    );
  });

  it('asks its own question for a branch analysis', async () => {
    const run = await as(TENANT_A, () =>
      service.start(ME, ['b1'], {
        kind: 'branch',
        from: '2026-12-22',
        to: '2026-12-28',
        branches: [{ id: 'b1', name: 'Quận 1' }],
      }),
    );
    await settled(TENANT_A, ME, run.id);
    expect(agent.answer).toHaveBeenCalledWith(
      expect.objectContaining({
        question: expect.stringContaining('2026-12-22'),
        scope: ['b1'],
        history: [],
        branches: [{ id: 'b1', name: 'Quận 1' }],
      }),
    );
  });

  it('can be undone and redone', async () => {
    await dataSource.undoLastMigration();
    await dataSource.runMigrations();
    expect(await dataSource.getRepository(AiRunEntity).count()).toBe(0);
  });
});
