import { BranchScope, resolveScope } from '../../common/branch-scope';
import { enumerateDateRange } from '../../domain/insight-domain';
import type { InsightReportingService } from '../reporting/insight-reporting.service';

export type ColumnFormat = 'text' | 'money' | 'number' | 'percent';
export interface Column {
  key: string;
  label: string;
  format: ColumnFormat;
}
export type Row = Record<string, string | number | null>;
export interface NamedBranch {
  id: string;
  name: string;
}
export interface ReportContext {
  reporting: InsightReportingService;
  scope: BranchScope;
  branches: NamedBranch[];
}
export interface ReportArgs {
  from?: string;
  to?: string;
  branchId?: string | null;
  sortBy?: 'REVENUE' | 'UNITS' | 'PROFIT';
  limit?: number;
  daysWindow?: number;
}

/** Told to the model as the result of a call it may correct */
export class ReportArgsError extends Error {}

const MAX_DAYS = 366;
const MAX_DAILY_POINTS = 50;

/** The only fields that leave the service: no ids, no customer or staff data */
const COLUMNS: Record<string, [label: string, format: ColumnFormat]> = {
  branch: ['Chi nhánh', 'text'],
  period: ['Kỳ', 'text'],
  date: ['Thời gian', 'text'],
  channelType: ['Kênh bán', 'text'],
  skuCode: ['Mã SKU', 'text'],
  productName: ['Sản phẩm', 'text'],
  netSalesRevenue: ['Doanh thu thuần', 'money'],
  revenueSharePct: ['Tỷ trọng doanh thu', 'percent'],
  grossProfit: ['Lợi nhuận gộp', 'money'],
  grossMarginPct: ['Biên lãi gộp', 'percent'],
  discountTotal: ['Chiết khấu', 'money'],
  returnsAmount: ['Trả hàng', 'money'],
  completedOrderCount: ['Đơn hoàn tất', 'number'],
  cancelledOrderCount: ['Đơn hủy', 'number'],
  aov: ['Trung bình mỗi đơn', 'money'],
  unitsSold: ['Số lượng bán', 'number'],
  onHandQty: ['Tồn thực tế', 'number'],
  availableQty: ['Có thể bán', 'number'],
  lowStockThreshold: ['Mức tối thiểu', 'number'],
  shortfallQty: ['Cần nhập thêm', 'number'],
  unitsSoldInWindow: ['Đã bán trong kỳ', 'number'],
  inventoryValuation: ['Giá trị tồn', 'money'],
  skuCount: ['Số SKU', 'number'],
  totalOnHandQty: ['Tổng tồn', 'number'],
  totalValuation: ['Tổng giá trị tồn', 'money'],
};

export const columnsOf = (keys: string[]): Column[] =>
  keys.map((key) => ({
    key,
    label: COLUMNS[key][0],
    format: COLUMNS[key][1],
  }));

interface Report {
  label: string;
  description: string;
  params: (keyof ReportArgs)[];
  columns: string[];
  run: (
    reporting: InsightReportingService,
    input: ReportArgs & { branchId?: string; allowedBranchIds?: string[] },
  ) => Promise<object[]>;
}

const CHANNEL_NAMES: Record<string, string> = {
  POS: 'Bán tại quầy (POS)',
  IN_STORE: 'Bán tại quầy (POS)',
  LAZADA: 'Lazada',
  WOOCOMMERCE: 'WooCommerce',
  WEBSITE: 'Website',
  WEB: 'Website',
  TIKTOK_SHOP: 'TikTok Shop',
};

const SALES = ['netSalesRevenue', 'grossProfit', 'completedOrderCount'];
const MONTHLY_SUMS = [
  'netSalesRevenue',
  'grossProfit',
  'completedOrderCount',
  'cancelledOrderCount',
  'unitsSold',
];

export const REPORTS: Record<string, Report> = {
  overview: {
    label: 'Tổng quan kinh doanh',
    description:
      'Doanh thu, lợi nhuận, số đơn của kỳ và của kỳ liền trước cùng độ dài.',
    params: ['from', 'to', 'branchId'],
    columns: [
      'period',
      ...SALES,
      'grossMarginPct',
      'discountTotal',
      'returnsAmount',
      'cancelledOrderCount',
      'aov',
      'unitsSold',
    ],
    run: async (reporting, input) => {
      const { metrics } = await reporting.getDashboardOverview(input);
      const side = (name: string, field: 'current' | 'previous') => ({
        period: name,
        ...Object.fromEntries(
          Object.entries(metrics).flatMap(([key, value]) =>
            typeof value === 'object' && value !== null
              ? [[key, value[field]]]
              : [],
          ),
        ),
      });
      return [side('Kỳ này', 'current'), side('Kỳ trước', 'previous')];
    },
  },
  revenue_trend: {
    label: 'Xu hướng doanh thu',
    description:
      'Doanh thu, lợi nhuận, số đơn theo từng ngày; kỳ dài hơn 50 ngày thì theo tháng.',
    params: ['from', 'to', 'branchId'],
    columns: ['date', ...SALES, 'cancelledOrderCount', 'unitsSold'],
    run: async (reporting, input) => {
      const { data } = await reporting.getRevenueTrend(input);
      const days = enumerateDateRange(input.from!, input.to!).length;
      return days > MAX_DAILY_POINTS ? byMonth(data) : data;
    },
  },
  top_products: {
    label: 'Sản phẩm bán chạy',
    description: 'Sản phẩm bán được trong kỳ, xếp theo sortBy từ cao xuống.',
    params: ['from', 'to', 'branchId', 'sortBy', 'limit'],
    columns: [
      'skuCode',
      'productName',
      'unitsSold',
      'netSalesRevenue',
      'grossProfit',
      'grossMarginPct',
    ],
    run: async (reporting, input) =>
      (await reporting.getTopProducts(input)).data,
  },
  channels: {
    label: 'Doanh thu theo kênh bán',
    description: 'Bán tại quầy, website, sàn: doanh thu, tỷ trọng, số đơn.',
    params: ['from', 'to', 'branchId'],
    columns: [
      'channelType',
      ...SALES,
      'revenueSharePct',
      'cancelledOrderCount',
      'aov',
    ],
    run: async (reporting, input) =>
      (await reporting.getChannelBreakdown(input)).data.map((row) => ({
        ...row,
        channelType:
          CHANNEL_NAMES[String(row.channelType).toUpperCase()] ??
          row.channelType,
      })),
  },
  branch_comparison: {
    label: 'So sánh chi nhánh',
    description: 'Mọi chi nhánh người hỏi được xem, xếp theo doanh thu.',
    params: ['from', 'to'],
    columns: ['branch', ...SALES, 'grossMarginPct', 'revenueSharePct', 'aov'],
    run: async (reporting, input) =>
      (await reporting.getBranchComparison(input)).branches,
  },
  low_stock: {
    label: 'Hàng sắp hết',
    description: 'SKU có số lượng bằng hoặc dưới mức tối thiểu, tính đến nay.',
    params: ['branchId'],
    columns: [
      'branch',
      'skuCode',
      'productName',
      'onHandQty',
      'availableQty',
      'lowStockThreshold',
      'shortfallQty',
    ],
    run: async (reporting, input) =>
      (await reporting.getLowStockReport({ ...input, limit: 51 })).data,
  },
  slow_moving: {
    label: 'Hàng bán chậm',
    description:
      'SKU còn tồn nhưng bán được tối đa 2 sản phẩm trong daysWindow ngày gần nhất.',
    params: ['branchId', 'daysWindow'],
    columns: [
      'branch',
      'skuCode',
      'productName',
      'onHandQty',
      'unitsSoldInWindow',
      'inventoryValuation',
    ],
    run: async (reporting, input) =>
      (
        await reporting.getSlowMovingReport({
          ...input,
          maxUnitsSold: 2,
          limit: 51,
        })
      ).data,
  },
  inventory_valuation: {
    label: 'Giá trị tồn kho',
    description: 'Số SKU, số lượng và giá trị tồn của từng kho, tính đến nay.',
    params: ['branchId'],
    columns: ['branch', 'skuCount', 'totalOnHandQty', 'totalValuation'],
    run: async (reporting, input) =>
      (
        await reporting.getInventoryValuation({
          branchId: input.branchId,
          allowedBranchIds: input.allowedBranchIds,
        })
      ).warehouses,
  },
};

export const PARAM_SCHEMAS: Record<keyof ReportArgs, object> = {
  from: { type: 'string', description: 'Ngày đầu, YYYY-MM-DD' },
  to: { type: 'string', description: 'Ngày cuối, YYYY-MM-DD' },
  branchId: {
    type: ['string', 'null'],
    description: 'Mã chi nhánh trong danh sách; null là mọi chi nhánh',
  },
  sortBy: { type: 'string', enum: ['REVENUE', 'UNITS', 'PROFIT'] },
  limit: { type: 'integer', description: 'Số dòng, 1 đến 50' },
  daysWindow: { type: 'integer', description: 'Số ngày, 7 đến 180' },
};

/** Runs one report inside the caller's branch scope; `args` come from the model and are not trusted */
export async function runReport(
  context: ReportContext,
  name: string,
  args: ReportArgs,
): Promise<{
  label: string;
  columns: string[];
  rows: Row[];
  args: ReportArgs;
}> {
  const report = Object.hasOwn(REPORTS, name) ? REPORTS[name] : undefined;
  if (!report) throw new ReportArgsError('Không có báo cáo này.');
  if (report.params.includes('from')) checkPeriod(args.from, args.to);
  let scope: ReturnType<typeof resolveScope>;
  try {
    scope = resolveScope(context.scope, args.branchId);
  } catch {
    throw new ReportArgsError('Người hỏi không có quyền xem chi nhánh này.');
  }
  if (
    args.branchId &&
    !context.branches.some((branch) => branch.id === args.branchId)
  ) {
    throw new ReportArgsError('Mã chi nhánh không có trong danh sách.');
  }

  const items = (await report.run(context.reporting, {
    from: args.from,
    to: args.to,
    sortBy: args.sortBy,
    limit: args.limit,
    daysWindow: args.daysWindow,
    ...scope,
  })) as Record<string, unknown>[];
  const names = new Map(context.branches.map((b) => [b.id, b.name]));
  const rows = items.map((item) =>
    pick(report.columns, {
      ...item,
      branch: names.get(String(item.branchId)) ?? shortName(item.branchId),
    }),
  );
  if (name === 'branch_comparison') {
    const reported = new Set(items.map((item) => item.branchId));
    for (const branch of context.branches) {
      if (reported.has(branch.id)) continue;
      rows.push({
        ...Object.fromEntries(report.columns.map((key) => [key, 0])),
        grossMarginPct: null,
        aov: null,
        branch: branch.name,
      });
    }
  }
  return { label: report.label, columns: report.columns, rows, args };
}

const shortName = (id: unknown) =>
  id ? `Chi nhánh ${String(id).slice(0, 8)}` : 'Không rõ chi nhánh';

function pick(keys: string[], item: Record<string, unknown>): Row {
  return Object.fromEntries(
    keys.map((key) => {
      const value = item[key];
      if (value === null || value === undefined) return [key, null];
      return [key, COLUMNS[key][1] === 'text' ? String(value) : Number(value)];
    }),
  );
}

function checkPeriod(from?: string, to?: string): void {
  const valid = (day?: string) =>
    typeof day === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    !Number.isNaN(Date.parse(day)) &&
    new Date(day).toISOString().startsWith(day);
  if (!valid(from) || !valid(to)) {
    throw new ReportArgsError('Ngày phải có dạng YYYY-MM-DD.');
  }
  const days = (Date.parse(to!) - Date.parse(from!)) / 86_400_000 + 1;
  if (days < 1) throw new ReportArgsError('Ngày đầu phải trước ngày cuối.');
  if (days > MAX_DAYS) {
    throw new ReportArgsError(`Kỳ dài nhất là ${MAX_DAYS} ngày.`);
  }
}

function byMonth(data: { date: string }[]): Record<string, unknown>[] {
  const months = new Map<string, Record<string, number>>();
  for (const day of data as (Record<string, unknown> & { date: string })[]) {
    const month = day.date.slice(0, 7);
    const sums = months.get(month) ?? {};
    for (const key of MONTHLY_SUMS) {
      sums[key] = (sums[key] ?? 0) + Number(day[key] ?? 0);
    }
    months.set(month, sums);
  }
  return [...months].map(([date, sums]) => ({ date, ...sums }));
}
