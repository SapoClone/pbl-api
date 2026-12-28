import type OpenAI from 'openai';
import type { InsightReportingService } from '../reporting/insight-reporting.service';
import { AiAgent, AiAgentRequest } from './ai-agent';

const B1 = '1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a';
const B2 = '2b2b2b2b-2b2b-4b2b-8b2b-2b2b2b2b2b2b';
const B3 = '3c3c3c3c-3c3c-4c3c-8c3c-3c3c3c3c3c3c';

const usage = { input_tokens: 100, output_tokens: 20 };
const calls = (...list: [name: string, args: object][]) => ({
  status: 'completed',
  output: list.map(([name, args], i) => ({
    type: 'function_call',
    id: `fc_${i}`,
    call_id: `call_${i}`,
    name,
    arguments: JSON.stringify(args),
    status: 'completed',
  })),
  output_text: '',
  usage,
});
const final = (answer: object) => ({
  status: 'completed',
  output: [],
  output_text: JSON.stringify({
    title: 'T',
    summary: 'S',
    findings: [],
    suggestions: [],
    blocks: [],
    ...answer,
  }),
  usage,
});
const range = { from: '2026-12-22', to: '2026-12-28' };
const request = (over: Partial<AiAgentRequest> = {}): AiAgentRequest => ({
  question: 'So sánh các chi nhánh',
  history: [],
  scope: null,
  branches: [
    { id: B1, name: 'Quận 1' },
    { id: B2, name: 'Hà Nội' },
  ],
  signal: new AbortController().signal,
  ...over,
});

describe('AiAgent', () => {
  const branchRow = {
    branchId: B1,
    netSalesRevenue: 750000,
    grossProfit: 150000,
    grossMarginPct: '20.00',
    completedOrderCount: 3,
    aov: '250000.0000',
    revenueSharePct: '100.00',
  };
  const reporting = {
    getBranchComparison: jest.fn(async () => ({ branches: [branchRow] })),
    getTopProducts: jest.fn(async () => ({
      data: Array.from({ length: 80 }, (_, i) => ({
        skuCode: `SKU-${i}`,
        productName: `Áo ${i}`,
        netSalesRevenue: 1000 - i,
      })),
    })),
    getChannelBreakdown: jest.fn(async () => ({
      data: [{ channelType: 'pos' }, { channelType: 'instagram' }],
    })),
    getRevenueTrend: jest.fn(async () => ({
      data: [
        { date: '2026-10-30', netSalesRevenue: 100, completedOrderCount: 1 },
        { date: '2026-10-31', netSalesRevenue: 50, completedOrderCount: 1 },
        { date: '2026-12-01', netSalesRevenue: 7, completedOrderCount: 2 },
      ],
    })),
  };
  const create = jest.fn();
  const agent = new AiAgent(
    reporting as unknown as InsightReportingService,
    { responses: { create } } as unknown as OpenAI,
  );
  /** What the model was told the nth tool call returned */
  const toolOutputs = () =>
    create.mock.calls
      .at(-1)![0]
      .input.filter((i: { type?: string }) => i.type === 'function_call_output')
      .map((i: { output: string }) => JSON.parse(i.output));

  beforeEach(() => jest.clearAllMocks());

  it('fills tables with the report numbers, whatever the model says', async () => {
    create
      .mockResolvedValueOnce(calls(['branch_comparison', range]))
      .mockResolvedValueOnce(
        final({
          blocks: [
            {
              type: 'bar',
              title: 'Doanh thu',
              source: 'r1',
              labelColumn: 'branch',
              valueColumns: ['netSalesRevenue'],
            },
          ],
        }),
      );
    const { answer, inputTokens, outputTokens } = await agent.answer(request());
    expect(answer.blocks).toEqual([
      {
        type: 'bar',
        title: 'Doanh thu',
        columns: [
          { key: 'branch', label: 'Chi nhánh', format: 'text' },
          {
            key: 'netSalesRevenue',
            label: 'Doanh thu thuần',
            format: 'money',
          },
        ],
        rows: [
          { branch: 'Quận 1', netSalesRevenue: 750000 },
          { branch: 'Hà Nội', netSalesRevenue: 0 },
        ],
      },
    ]);
    expect(answer.sources).toEqual([
      { report: 'So sánh chi nhánh', ...range, branch: null },
    ]);
    expect([inputTokens, outputTokens]).toEqual([200, 40]);
  });

  it('drops a block whose result or columns do not exist', async () => {
    const block = {
      type: 'table',
      title: 'x',
      source: 'r1',
      labelColumn: 'branch',
      valueColumns: ['netSalesRevenue', 'bịa'],
    };
    create
      .mockResolvedValueOnce(calls(['branch_comparison', range]))
      .mockResolvedValueOnce(
        final({ blocks: [{ ...block, source: 'r9' }, block] }),
      );
    const { answer } = await agent.answer(request());
    expect(answer.blocks).toHaveLength(1);
    expect(answer.blocks[0].columns.map((c) => c.key)).toEqual([
      'branch',
      'netSalesRevenue',
    ]);
  });

  it('keeps every report inside the branches of the caller', async () => {
    create
      .mockResolvedValueOnce(
        calls(
          ['branch_comparison', range],
          [
            'top_products',
            { ...range, sortBy: 'REVENUE', limit: 10, branchId: B2 },
          ],
          [
            'top_products',
            { ...range, sortBy: 'REVENUE', limit: 10, branchId: B1 },
          ],
        ),
      )
      .mockResolvedValueOnce(final({}));
    await agent.answer(request({ scope: [B1] }));
    expect(reporting.getBranchComparison).toHaveBeenCalledWith(
      expect.objectContaining({ allowedBranchIds: [B1] }),
    );
    expect(reporting.getTopProducts).toHaveBeenCalledTimes(1);
    expect(reporting.getTopProducts).toHaveBeenCalledWith(
      expect.objectContaining({ branchId: B1, allowedBranchIds: [B1] }),
    );
    const [comparison, refused] = toolOutputs();
    expect(refused.error).toMatch(/quyền/);
    expect(JSON.stringify(comparison)).not.toContain('Hà Nội');
    expect(JSON.stringify(create.mock.calls[0][0])).not.toContain('Hà Nội');
  });

  it('names a branch it was not told about by a short id', async () => {
    reporting.getBranchComparison.mockResolvedValueOnce({
      branches: [{ ...branchRow, branchId: B3 }],
    });
    create
      .mockResolvedValueOnce(calls(['branch_comparison', range]))
      .mockResolvedValueOnce(final({}));
    await agent.answer(request());
    expect(toolOutputs()[0].rows[0].branch).toBe('Chi nhánh 3c3c3c3c');
  });

  it('sends at most 50 rows and says that it cut the list', async () => {
    create
      .mockResolvedValueOnce(
        calls([
          'top_products',
          { ...range, sortBy: 'REVENUE', limit: 80, branchId: null },
        ]),
      )
      .mockResolvedValueOnce(final({}));
    await agent.answer(request());
    expect(toolOutputs()[0].rows).toHaveLength(50);
    expect(toolOutputs()[0].truncated).toBe(true);
  });

  it('gives the sales channels readable names', async () => {
    create
      .mockResolvedValueOnce(calls(['channels', { ...range, branchId: null }]))
      .mockResolvedValueOnce(final({}));
    await agent.answer(request());
    expect(
      toolOutputs()[0].rows.map((r: { channelType: string }) => r.channelType),
    ).toEqual(['Bán tại quầy (POS)', 'instagram']);
  });

  it('adds a long trend up by month', async () => {
    create
      .mockResolvedValueOnce(
        calls([
          'revenue_trend',
          { from: '2026-10-01', to: '2026-12-28', branchId: null },
        ]),
      )
      .mockResolvedValueOnce(final({}));
    await agent.answer(request());
    expect(toolOutputs()[0].rows).toMatchObject([
      { date: '2026-10', netSalesRevenue: 150, completedOrderCount: 2 },
      { date: '2026-12', netSalesRevenue: 7, completedOrderCount: 2 },
    ]);
  });

  it.each([
    [{ from: '2026-12-28', to: '2026-12-22' }],
    [{ from: 'hôm qua', to: '2026-12-22' }],
    [{ from: '2020-01-01', to: '2026-12-22' }],
    [{ from: '2026-02-31', to: '2026-03-05' }],
  ])(
    'tells the model about a bad period %j instead of running it',
    async (p) => {
      create
        .mockResolvedValueOnce(calls(['branch_comparison', p]))
        .mockResolvedValueOnce(final({}));
      await agent.answer(request());
      expect(reporting.getBranchComparison).not.toHaveBeenCalled();
      expect(toolOutputs()[0].error).toBeTruthy();
    },
  );

  it('answers a call of an unknown tool with an error', async () => {
    create
      .mockResolvedValueOnce(calls(['drop_table', {}]))
      .mockResolvedValueOnce(final({}));
    await agent.answer(request());
    expect(toolOutputs()[0].error).toBeTruthy();
  });

  it('must answer in the sixth round: no further tool calls', async () => {
    create.mockImplementation(async (body: { tool_choice: string }) =>
      body.tool_choice === 'none'
        ? final({})
        : calls(['branch_comparison', range]),
    );
    await agent.answer(request());
    expect(create).toHaveBeenCalledTimes(6);
    create.mockReset();
  });

  it('sends earlier turns before the question and does not store at OpenAI', async () => {
    create.mockResolvedValueOnce(final({}));
    await agent.answer(
      request({ history: [{ question: 'Q0', answer: 'A0' }], question: 'Q1' }),
    );
    const [body, options] = create.mock.calls[0];
    expect(
      body.input.map((i: { role: string; content: string }) => [
        i.role,
        i.content,
      ]),
    ).toEqual([
      ['user', 'Q0'],
      ['assistant', 'A0'],
      ['user', 'Q1'],
    ]);
    expect(body.store).toBe(false);
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    ['not JSON', { ...final({}), output_text: 'xin chào' }],
    ['the wrong shape', { ...final({}), output_text: '{"title":1}' }],
    ['an incomplete answer', { ...final({}), status: 'incomplete' }],
    ['an empty answer (refusal)', { ...final({}), output_text: '' }],
  ])('fails on %s', async (_name, response) => {
    create.mockResolvedValueOnce(response);
    await expect(agent.answer(request())).rejects.toThrow();
  });
});
