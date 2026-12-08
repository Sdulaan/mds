import 'server-only';
import { query } from '@/lib/db';
import { CHEQUE_COLUMNS, CHEQUE_JOINS, chequeOrderBy, chequeWhere, creditedOn } from '@/lib/data/cheques';

/** When a customer cheque counts as credited (see creditedOn). */
const CREDITED_ON = creditedOn('t');
import { addMonths, currentMonthKey, formatDate, monthEnd, monthLabel, todayKey } from '@/lib/dates';
import { buildFilterLabel, parseChequeFilters } from '@/lib/filters';
import { formatAmount } from '@/lib/format';
import { STATUS_LABEL, type ChequeStatus, type TransactionType, type TransactionWithEntity } from '@/types';
import type { Column, ReportData, ReportDefinition, ReportParams, Row, Section } from './types';

// ─── Helpers ──────────────────────────────────────────────────────────────────

const num = (v: unknown) => parseFloat(String(v ?? 0)) || 0;
const sum = <T>(rows: T[], pick: (r: T) => unknown) => rows.reduce((s, r) => s + num(pick(r)), 0);
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

function groupBy<T>(rows: T[], key: (r: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    const list = map.get(k);
    if (list) list.push(r);
    else map.set(k, [r]);
  }
  return map;
}

/** Names of the selected entities for report subtitles ("A, B" or "5 selected"). */
async function entityNames(ids?: string[]): Promise<string | undefined> {
  if (!ids?.length) return undefined;
  const rows = await query('SELECT name FROM entities WHERE id = ANY($1::uuid[]) ORDER BY LOWER(name)', [ids]);
  if (rows.length === 0) return undefined;
  return rows.length <= 3 ? rows.map((r) => r.name).join(', ') : `${rows.length} selected`;
}

async function describe(p: ReportParams, extra: string[] = []): Promise<string> {
  const parts: string[] = [];
  if (p.from || p.to) parts.push(`${p.from ? formatDate(p.from) : 'Beginning'} – ${p.to ? formatDate(p.to) : 'Today'}`);
  if (p.month) parts.push(monthLabel(p.month));
  const name = await entityNames(p.entityIds);
  if (name) parts.push(name);
  if (p.bank) parts.push(p.bank);
  parts.push(...extra);
  return parts.length ? parts.join(' · ') : 'All records';
}

/** Cheques of one type matching extra SQL conditions. `$n` placeholders continue from params. */
async function fetchCheques(type: TransactionType, conditions: string[], params: unknown[], orderBy: string) {
  const all = [`t.transaction_type = '${type}'`, ...conditions];
  const rows = await query(`SELECT ${CHEQUE_COLUMNS} ${CHEQUE_JOINS} WHERE ${all.join(' AND ')} ORDER BY ${orderBy}`, params);
  return rows as TransactionWithEntity[];
}

/** Adds entity / bank / date-range conditions; `dateColumn` is what the range filters on. */
function standardConditions(p: ReportParams, dateColumn: string, params: unknown[]): string[] {
  const c: string[] = [];
  const add = (v: unknown) => (params.push(v), `$${params.length}`);
  if (p.entityIds?.length) c.push(`t.entity_id = ANY(${add(p.entityIds)}::uuid[])`);
  if (p.bank) c.push(`t.bank_name ILIKE ${add(p.bank)}`);
  if (p.from) c.push(`${dateColumn} >= ${add(p.from)}::date`);
  if (p.to) c.push(`${dateColumn} <= ${add(p.to)}::date`);
  return c;
}

const subtotal = (label: string, labelKey: string, amountKey: string, amount: number, extra: Record<string, string | number> = {}): Row => ({
  kind: 'subtotal',
  cells: { [labelKey]: label, [amountKey]: amount, ...extra },
});

/**
 * One section per entity: its cheques, a subtotal after each month (of the `monthKey` date),
 * and an entity total. Used by the "by customer" / "by creditor" reports.
 */
function entitySections(
  rows: TransactionWithEntity[],
  columns: Column[],
  toCells: (c: TransactionWithEntity) => Row['cells'],
  monthKey: 'cheque_date' | 'cleared_date' | null,
  labelKey = columns[0].key,
  monthOf: (r: TransactionWithEntity) => string | null = (r) => (monthKey ? r[monthKey] : null)
): Section[] {
  const sections: Section[] = [];
  for (const [, list] of groupBy(rows, (r) => r.entity_id)) {
    const out: Row[] = [];
    if (monthKey) {
      for (const [month, monthRows] of groupBy(list, (r) => (monthOf(r) ?? '').slice(0, 7))) {
        out.push(...monthRows.map((r) => ({ cells: toCells(r) })));
        out.push(subtotal(`${month ? monthLabel(month) : 'No date'} total (${monthRows.length})`, labelKey, 'amount', sum(monthRows, (r) => r.amount)));
      }
    } else {
      out.push(...list.map((r) => ({ cells: toCells(r) })));
    }
    out.push({ kind: 'total', cells: { [labelKey]: `Total — ${plural(list.length, 'cheque')}`, amount: sum(list, (r) => r.amount) } });
    sections.push({ title: list[0].entity_name + (list[0].entity_active ? '' : ' (inactive)'), columns, rows: out, blockKey: monthKey ?? undefined });
  }
  return sections;
}

function totalsSummary(rows: TransactionWithEntity[], countLabel: string, amountLabel: string, entityLabel?: string) {
  const summary = [
    { label: countLabel, value: rows.length.toLocaleString() },
    { label: amountLabel, value: formatAmount(sum(rows, (r) => r.amount)) },
  ];
  if (entityLabel) summary.push({ label: entityLabel, value: new Set(rows.map((r) => r.entity_id)).size.toLocaleString() });
  return summary;
}

const lastTwelveMonths = (): ReportParams => {
  const now = currentMonthKey();
  return { from: `${addMonths(now, -11)}-01`, to: monthEnd(now) };
};
const thisMonth = (): ReportParams => ({ from: `${currentMonthKey()}-01`, to: monthEnd(currentMonthKey()) });

/** Month-by-month count/amount table for a date column (used by the monthly summaries). */
async function monthlySummary(type: TransactionType, dateColumn: string, statusCondition: string, p: ReportParams, labels: [string, string]): Promise<ReportData> {
  const params: unknown[] = [];
  const conditions = [statusCondition, `${dateColumn} IS NOT NULL`, ...standardConditions(p, dateColumn, params)];
  const rows = await query(
    `SELECT TO_CHAR(${dateColumn}, 'YYYY-MM') AS month, COUNT(*)::int AS count, SUM(t.amount) AS amount
     FROM transactions t WHERE t.transaction_type = '${type}' AND ${conditions.join(' AND ')}
     GROUP BY 1 ORDER BY 1`,
    params
  );
  const total = sum(rows, (r) => r.amount);
  const count = rows.reduce((s, r) => s + r.count, 0);
  return {
    title: '',
    subtitle: await describe(p),
    summary: [
      { label: labels[0], value: count.toLocaleString() },
      { label: labels[1], value: formatAmount(total) },
    ],
    sections: [{
      columns: [
        { key: 'month', label: 'Month' },
        { key: 'count', label: labels[0], type: 'number' },
        { key: 'amount', label: labels[1], type: 'money' },
      ],
      rows: [
        ...rows.map((r) => ({ cells: { month: monthLabel(r.month), count: r.count, amount: num(r.amount) }, sortKeys: { month: r.month } })),
        { kind: 'total' as const, cells: { month: 'Total', count, amount: total } },
      ],
    }],
  };
}

/** Longest date range a daily summary lists. */
const MAX_DAILY_DAYS = 366;

/**
 * The period of a summary report: a whole month, or a from–to date range. Only one is ever
 * used (see ReportParams.mode). Status and balances are taken as at `end`.
 */
function summaryPeriod(p: ReportParams): { start: string; end: string; label: string } {
  const byDate = p.mode === 'date' || (!p.month && !!(p.from || p.to));
  if (!byDate) {
    const month = p.month ?? currentMonthKey();
    return { start: `${month}-01`, end: monthEnd(month), label: monthLabel(month) };
  }
  const end = p.to ?? todayKey();
  let start = p.from && p.from <= end ? p.from : `${end.slice(0, 7)}-01`;
  const earliest = new Date(Date.parse(end) - (MAX_DAILY_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
  if (start < earliest) start = earliest;
  return { start, end, label: `${formatDate(start)} – ${formatDate(end)}` };
}

/**
 * Every date of the period in order (0 on days without any), with the number and value of cheques
 * dated that day that were still pending at the end of the period. One section per month.
 */
async function dailyPendingSummary(type: TransactionType, p: ReportParams, labels: [string, string]): Promise<Omit<ReportData, 'title'>> {
  const { start, end, label } = summaryPeriod(p);
  const params: unknown[] = [start, end];
  const pending = type === 'CREDIT'
    ? `(${CREDITED_ON} IS NULL OR ${CREDITED_ON} > $2::date) AND (t.returned_date IS NULL OR t.returned_date > $2::date)`
    : `(t.cleared_date IS NULL OR t.cleared_date > $2::date) AND (t.cancelled_date IS NULL OR t.cancelled_date > $2::date)`;
  const extra = standardConditions({ entityIds: p.entityIds, bank: p.bank }, 't.cheque_date', params);
  const rows = await query(
    `SELECT d::date::text AS day, COUNT(t.id)::int AS count, COALESCE(SUM(t.amount), 0) AS amount
     FROM generate_series($1::date, $2::date, INTERVAL '1 day') AS d
     LEFT JOIN transactions t ON t.cheque_date = d::date AND t.transaction_type = '${type}' AND ${pending}
       ${extra.length ? `AND ${extra.join(' AND ')}` : ''}
     GROUP BY d ORDER BY d`,
    params
  );
  const count = rows.reduce((s, r) => s + r.count, 0);
  const total = sum(rows, (r) => r.amount);
  const columns: Column[] = [{ key: 'day', label: 'Date', type: 'date' }, { key: 'count', label: 'Cheques', type: 'number' }, { key: 'amount', label: 'Amount (LKR)', type: 'money' }];
  const sections: Section[] = [...groupBy(rows, (r) => String(r.day).slice(0, 7))].map(([month, list]) => ({
    title: monthLabel(month),
    month,
    columns,
    rows: [
      ...list.map((r) => ({ cells: { day: r.day, count: r.count, amount: num(r.amount) } })),
      { kind: 'total' as const, cells: { day: `${monthLabel(month)} total`, count: list.reduce((s, r) => s + r.count, 0), amount: sum(list, (r) => r.amount) } },
    ],
  }));
  return {
    subtitle: [label, await entityNames(p.entityIds), p.bank].filter(Boolean).join(' · '),
    summary: [
      { label: labels[0], value: count.toLocaleString() },
      { label: labels[1], value: formatAmount(total) },
      { label: 'Days with cheques', value: rows.filter((r) => r.count > 0).length.toLocaleString() },
    ],
    sections,
  };
}

// ─── Column sets ──────────────────────────────────────────────────────────────

const C = {
  chequeDate: { key: 'cheque_date', label: 'Cheque Date', type: 'date' },
  chequeNo: { key: 'cheque_number', label: 'Cheque No.' },
  bank: { key: 'bank_name', label: 'Bank' },
  grn: { key: 'grn_number', label: 'GRN No.' },
  status: { key: 'status', label: 'Status', type: 'status' },
  amount: { key: 'amount', label: 'Amount (LKR)', type: 'money' },
  customer: { key: 'entity_name', label: 'Customer' },
  creditor: { key: 'entity_name', label: 'Creditor' },
} satisfies Record<string, Column>;

const cells = (c: TransactionWithEntity, extra: Record<string, string | number | null> = {}) => ({
  cheque_date: c.cheque_date,
  cheque_number: c.cheque_number,
  bank_name: c.bank_name,
  grn_number: c.grn_number,
  status: c.status,
  amount: num(c.amount),
  entity_name: c.entity_name,
  ...extra,
});

// ─── Report definitions ──────────────────────────────────────────────────────

const PENDING_RECEIVABLE = `t.status IN ('IN_HAND', 'DEPOSITED')`;

/**
 * Creditor cheques that were still pending at the end of the report period (the "to" date):
 * issued by then and not cleared or cancelled by then. A cheque issued in March and cleared in
 * September is therefore outstanding in a March report, whenever that report is run.
 * Without a "to" date this is simply the current status.
 */
function pendingPayableAsOf(p: ReportParams, params: unknown[]): string {
  if (!p.to) return `t.status = 'PENDING'`;
  params.push(p.to);
  const d = `$${params.length}::date`;
  return `(t.cheque_date <= ${d} AND (t.cleared_date IS NULL OR t.cleared_date > ${d}) AND (t.cancelled_date IS NULL OR t.cancelled_date > ${d}))`;
}

/**
 * Customer cheques still in hand or deposited at the report's "to" date: not credited or returned
 * by then. A cheque received in March and credited in September stays pending in a March report,
 * but one deposited in March and credited in early April (a month-end bank delay) counts as
 * credited in March (see creditedOn).
 * Without a "to" date this is simply the current status.
 */
function pendingReceivableAsOf(p: ReportParams, params: unknown[]): string {
  if (!p.to) return PENDING_RECEIVABLE;
  params.push(p.to);
  const d = `$${params.length}::date`;
  return `((${CREDITED_ON} IS NULL OR ${CREDITED_ON} > ${d}) AND (t.returned_date IS NULL OR t.returned_date > ${d}))`;
}

/** JS twin of creditedOn: the month (as a date) a credited customer cheque counts in. */
const creditedMonthDate = (c: TransactionWithEntity): string | null =>
  c.cleared_date && c.deposited_date && c.deposited_date.slice(0, 7) < c.cleared_date.slice(0, 7) ? c.deposited_date : c.cleared_date;

/** In hand or deposited, as it stood on `date` (today when no date). */
const receivableStatusAt = (c: TransactionWithEntity, date?: string): ChequeStatus =>
  !date ? c.status : c.deposited_date && c.deposited_date <= date ? 'DEPOSITED' : 'IN_HAND';

/** Still pending at the end of the cheque's own month (for the month-by-month uncleared summary). */
const MONTH_END = `(date_trunc('month', t.cheque_date) + INTERVAL '1 month' - INTERVAL '1 day')::date`;
const PENDING_AT_CHEQUE_MONTH_END =
  `(t.cleared_date IS NULL OR t.cleared_date > ${MONTH_END}) AND (t.cancelled_date IS NULL OR t.cancelled_date > ${MONTH_END})`;

/**
 * Creditor balance pieces for entity `e` and a period $1–$2. Purchases stay on their GRN date at
 * the original amount; returns and cash payments count on their own dates.
 */
const OPENING_BALANCE = `(e.opening_balance
  + COALESCE((SELECT SUM(amount) FROM purchases p WHERE p.entity_id = e.id AND p.purchase_date < $1), 0)
  - COALESCE((SELECT SUM(r.amount) FROM purchase_returns r JOIN purchases p ON p.id = r.purchase_id WHERE p.entity_id = e.id AND r.return_date < $1), 0)
  - COALESCE((SELECT SUM(amount) FROM transactions t WHERE t.entity_id = e.id AND t.transaction_type = 'DEBIT' AND t.cleared_date < $1), 0)
  - COALESCE((SELECT SUM(amount) FROM cash_payments cp WHERE cp.entity_id = e.id AND cp.payment_date < $1), 0))`;
const RETURNS_IN_PERIOD = `COALESCE((SELECT SUM(r.amount) FROM purchase_returns r JOIN purchases p ON p.id = r.purchase_id
  WHERE p.entity_id = e.id AND r.return_date BETWEEN $1 AND $2), 0)`;
const CASH_IN_PERIOD = `COALESCE((SELECT SUM(amount) FROM cash_payments cp WHERE cp.entity_id = e.id AND cp.payment_date BETWEEN $1 AND $2), 0)`;

export const REPORTS: ReportDefinition[] = [
  // ── Receivables (SRS 1: Cheque Management System) ──────────────────────────
  {
    slug: 'cheques-in-hand',
    title: 'Cheques in Hand by Customer',
    group: 'Receivables',
    description: 'Customer cheques not credited or returned by the end of the selected period (or today), grouped by customer with cheque dates, numbers and monthly totals.',
    params: ['entity', 'dateRange', 'bank'],
    entityType: 'CUSTOMER',
    dateLabel: 'Cheque date',
    async build(p) {
      const params: unknown[] = [];
      const conditions = standardConditions(p, 't.cheque_date', params);
      const rows = await fetchCheques('CREDIT', [pendingReceivableAsOf(p, params), ...conditions], params, 'LOWER(e.name), t.cheque_date, t.cheque_number');
      return {
        title: this.title,
        subtitle: await describe(p),
        summary: totalsSummary(rows, 'Pending cheques', 'Pending amount', 'Customers'),
        sections: entitySections(rows, [C.chequeDate, C.chequeNo, C.bank, C.status, C.amount], (c) => cells(c, { status: receivableStatusAt(c, p.to) }), 'cheque_date'),
      };
    },
  },
  {
    slug: 'credited-cheques',
    title: 'Credited Cheques by Customer',
    group: 'Receivables',
    description: 'Customer cheques credited to the bank, grouped by customer with cheque dates, numbers and monthly totals.',
    params: ['dateRange', 'entity', 'bank'],
    entityType: 'CUSTOMER',
    dateLabel: 'Credited date',
    defaults: thisMonth,
    async build(p) {
      const params: unknown[] = [];
      // Filtered and grouped by the month the cheque counts as credited in (see creditedOn), so a
      // cheque deposited on 28 Nov and credited on 1 Dec is in November's report.
      const rows = await fetchCheques('CREDIT', [`t.status = 'CREDITED'`, ...standardConditions(p, CREDITED_ON, params)], params, `LOWER(e.name), ${CREDITED_ON}, t.cleared_date, t.cheque_date`);
      return {
        title: this.title,
        subtitle: await describe(p, ['by credited date']),
        summary: totalsSummary(rows, 'Credited cheques', 'Credited amount', 'Customers'),
        sections: entitySections(
          rows,
          [C.chequeDate, C.chequeNo, C.bank, { key: 'cleared_date', label: 'Credited Date', type: 'date' }, C.amount],
          (c) => cells(c, { cleared_date: c.cleared_date }),
          'cleared_date',
          undefined,
          creditedMonthDate
        ),
      };
    },
  },
  {
    slug: 'returned-cheques',
    title: 'Returned Cheques by Month',
    group: 'Receivables',
    description: 'Bounced or returned customer cheques for each month, subtotalled by customer.',
    params: ['dateRange', 'entity'],
    entityType: 'CUSTOMER',
    dateLabel: 'Returned date',
    defaults: lastTwelveMonths,
    async build(p) {
      const params: unknown[] = [];
      const rows = await fetchCheques('CREDIT', [`t.status = 'RETURNED'`, ...standardConditions(p, 't.returned_date', params)], params, 't.returned_date, LOWER(e.name), t.cheque_date');
      const columns: Column[] = [C.customer, C.chequeNo, C.chequeDate, C.bank, { key: 'returned_date', label: 'Returned Date', type: 'date' }, C.amount];
      const sections: Section[] = [];
      for (const [month, list] of groupBy(rows, (r) => (r.returned_date ?? '').slice(0, 7))) {
        const out: Row[] = [];
        for (const [, custRows] of groupBy(list, (r) => r.entity_id)) {
          out.push(...custRows.map((c) => ({ cells: cells(c, { returned_date: c.returned_date }), group: c.entity_id })));
          if (custRows.length > 1) out.push(subtotal(`${custRows[0].entity_name} (${custRows.length})`, 'entity_name', 'amount', sum(custRows, (r) => r.amount)));
        }
        out.push({ kind: 'total', cells: { entity_name: `Total — ${plural(list.length, 'cheque')}`, amount: sum(list, (r) => r.amount) } });
        sections.push({ title: monthLabel(month), columns, rows: out, blockKey: 'entity_name', month });
      }
      return { title: this.title, subtitle: await describe(p), summary: totalsSummary(rows, 'Returned cheques', 'Returned amount', 'Customers'), sections };
    },
  },
  {
    slug: 'in-hand-summary',
    title: 'Cheques in Hand by Date',
    group: 'Receivables',
    description: 'Customer cheques not credited or returned by the end of the selected period (or today), totalled by cheque date and by month.',
    params: ['dateRange', 'entity'],
    entityType: 'CUSTOMER',
    dateLabel: 'Cheque date',
    async build(p) {
      const params: unknown[] = [];
      const range = standardConditions(p, 't.cheque_date', params);
      const conditions = [pendingReceivableAsOf(p, params), ...range];
      const rows = await query(
        `SELECT t.cheque_date::text AS day, COUNT(*)::int AS count, SUM(t.amount) AS amount
         FROM transactions t WHERE t.transaction_type = 'CREDIT' AND ${conditions.join(' AND ')}
         GROUP BY 1 ORDER BY 1`,
        params
      );
      const columns: Column[] = [{ key: 'day', label: 'Date', type: 'date' }, { key: 'count', label: 'Cheques', type: 'number' }, { key: 'amount', label: 'Amount (LKR)', type: 'money' }];
      const sections: Section[] = [];
      for (const [month, list] of groupBy(rows, (r) => String(r.day).slice(0, 7))) {
        sections.push({
          title: monthLabel(month),
          month,
          columns,
          rows: [
            ...list.map((r) => ({ cells: { day: r.day, count: r.count, amount: num(r.amount) } })),
            { kind: 'total', cells: { day: `${monthLabel(month)} total`, count: list.reduce((s, r) => s + r.count, 0), amount: sum(list, (r) => r.amount) } },
          ],
        });
      }
      const count = rows.reduce((s, r) => s + r.count, 0);
      return {
        title: this.title,
        subtitle: await describe(p),
        summary: [{ label: 'Pending cheques', value: count.toLocaleString() }, { label: 'Pending amount', value: formatAmount(sum(rows, (r) => r.amount)) }],
        sections,
      };
    },
  },
  {
    slug: 'monthly-received',
    title: 'Cheques Received by Month',
    group: 'Receivables',
    description: 'Number and value of customer cheques for each month, with the amounts credited, returned and still pending at the end of that month.',
    params: ['dateRange', 'entity'],
    entityType: 'CUSTOMER',
    dateLabel: 'Cheque date',
    defaults: lastTwelveMonths,
    async build(p) {
      const params: unknown[] = [];
      const conditions = standardConditions(p, 't.cheque_date', params);
      const rows = await query(
        `SELECT TO_CHAR(t.cheque_date, 'YYYY-MM') AS month, COUNT(*)::int AS count, SUM(t.amount) AS amount,
                COALESCE(SUM(t.amount) FILTER (WHERE ${CREDITED_ON} <= ${MONTH_END} AND (t.returned_date IS NULL OR t.returned_date > ${MONTH_END})), 0) AS credited,
                COALESCE(SUM(t.amount) FILTER (WHERE t.returned_date <= ${MONTH_END}), 0) AS returned,
                COALESCE(SUM(t.amount) FILTER (WHERE (${CREDITED_ON} IS NULL OR ${CREDITED_ON} > ${MONTH_END}) AND (t.returned_date IS NULL OR t.returned_date > ${MONTH_END})), 0) AS pending
         FROM transactions t WHERE t.transaction_type = 'CREDIT' ${conditions.length ? `AND ${conditions.join(' AND ')}` : ''}
         GROUP BY 1 ORDER BY 1`,
        params
      );
      const k = ['amount', 'credited', 'returned', 'pending'] as const;
      const totals = Object.fromEntries(k.map((key) => [key, sum(rows, (r) => r[key])]));
      const count = rows.reduce((s, r) => s + r.count, 0);
      return {
        title: this.title,
        subtitle: await describe(p),
        summary: [{ label: 'Cheques received', value: count.toLocaleString() }, { label: 'Total value', value: formatAmount(totals.amount) }],
        sections: [{
          columns: [
            { key: 'month', label: 'Month' }, { key: 'count', label: 'Cheques', type: 'number' }, { key: 'amount', label: 'Total', type: 'money' },
            { key: 'credited', label: 'Credited', type: 'money' }, { key: 'returned', label: 'Returned', type: 'money' }, { key: 'pending', label: 'Pending', type: 'money' },
          ],
          rows: [
            ...rows.map((r) => ({ cells: { month: monthLabel(r.month), count: r.count, ...Object.fromEntries(k.map((key) => [key, num(r[key])])) }, sortKeys: { month: r.month } })),
            { kind: 'total' as const, cells: { month: 'Total', count, ...totals } },
          ],
        }],
      };
    },
  },

  // ── Payables (SRS 2: Creditors Outstanding Cheques & Monthly Payables) ─────
  {
    slug: 'creditor-outstanding',
    title: 'Uncleared Cheques',
    group: 'Payables',
    description: 'Full list of cheques issued to creditors that were not cleared by the end of the selected period (or today), with GRN numbers.',
    params: ['entity', 'dateRange', 'bank'],
    entityType: 'VENDOR',
    dateLabel: 'Cheque date',
    async build(p) {
      const params: unknown[] = [];
      const conditions = standardConditions(p, 't.cheque_date', params);
      const rows = await fetchCheques('DEBIT', [pendingPayableAsOf(p, params), ...conditions], params, 'LOWER(e.name), t.cheque_date, t.cheque_number');
      return {
        title: this.title,
        subtitle: await describe(p),
        summary: totalsSummary(rows, 'Total uncleared cheques', 'Total uncleared amount'),
        sections: [{
          columns: [C.creditor, C.grn, C.chequeNo, C.chequeDate, C.amount, C.status],
          rows: [
            // Every row was pending at the report date, even if it has cleared since.
            ...rows.map((c) => ({ cells: cells(c, { status: 'PENDING' }) })),
            { kind: 'total', cells: { entity_name: `Total — ${plural(rows.length, 'cheque')}`, amount: sum(rows, (r) => r.amount) } },
          ],
        }],
      };
    },
  },
  {
    slug: 'creditor-uncleared',
    title: 'Uncleared Cheques by Creditor',
    group: 'Payables',
    description: 'Cheques not cleared by the end of the selected period (or today), grouped by creditor, with the number and amount of uncleared cheques for each.',
    params: ['entity', 'dateRange', 'bank'],
    entityType: 'VENDOR',
    dateLabel: 'Cheque date',
    async build(p) {
      const params: unknown[] = [];
      const conditions = standardConditions(p, 't.cheque_date', params);
      const rows = await fetchCheques('DEBIT', [pendingPayableAsOf(p, params), ...conditions], params, 'LOWER(e.name), t.cheque_date, t.cheque_number');
      const detail = entitySections(rows, [C.grn, C.chequeNo, C.chequeDate, C.bank, C.amount], (c) => cells(c), null, 'grn_number');
      const byCreditor = [...groupBy(rows, (r) => r.entity_id).values()];
      const summarySection: Section = {
        title: 'Summary by creditor',
        columns: [C.creditor, { key: 'count', label: 'Uncleared Cheques', type: 'number' }, { key: 'amount', label: 'Uncleared (LKR)', type: 'money' }],
        rows: [
          ...byCreditor.map((list) => ({ cells: { entity_name: list[0].entity_name, count: list.length, amount: sum(list, (r) => r.amount) } })),
          { kind: 'total', cells: { entity_name: 'Total', count: rows.length, amount: sum(rows, (r) => r.amount) } },
        ],
      };
      return {
        title: this.title,
        subtitle: await describe(p),
        summary: totalsSummary(rows, 'Uncleared cheques', 'Total uncleared', 'Creditors'),
        sections: [summarySection, ...detail],
      };
    },
  },
  {
    slug: 'creditor-cleared',
    title: 'Cleared Cheques by Creditor',
    group: 'Payables',
    description: 'Cheques cleared by the bank, grouped by creditor with cleared dates and a monthly summary.',
    params: ['dateRange', 'entity', 'bank'],
    entityType: 'VENDOR',
    dateLabel: 'Cleared date',
    defaults: thisMonth,
    async build(p) {
      const params: unknown[] = [];
      const rows = await fetchCheques('DEBIT', [`t.status = 'CLEARED'`, ...standardConditions(p, 't.cleared_date', params)], params, 'LOWER(e.name), t.cleared_date, t.cheque_date');
      const detail = entitySections(
        rows,
        [C.grn, C.chequeNo, C.chequeDate, { key: 'cleared_date', label: 'Cleared Date', type: 'date' }, C.amount],
        (c) => cells(c, { cleared_date: c.cleared_date }),
        null,
        'grn_number'
      );
      const months = [...groupBy(rows, (r) => (r.cleared_date ?? '').slice(0, 7)).entries()].sort(([a], [b]) => a.localeCompare(b));
      const monthly: Section = {
        title: 'Monthly summary',
        columns: [{ key: 'month', label: 'Month' }, { key: 'count', label: 'Cleared Cheques', type: 'number' }, { key: 'amount', label: 'Cleared Amount', type: 'money' }],
        rows: [
          ...months.map(([m, list]) => ({ cells: { month: monthLabel(m), count: list.length, amount: sum(list, (r) => r.amount) }, sortKeys: { month: m } })),
          { kind: 'total', cells: { month: 'Total', count: rows.length, amount: sum(rows, (r) => r.amount) } },
        ],
      };
      return {
        title: this.title,
        subtitle: await describe(p, ['by cleared date']),
        summary: totalsSummary(rows, 'Cleared cheques', 'Total cleared amount', 'Creditors'),
        sections: [monthly, ...detail],
      };
    },
  },
  {
    slug: 'cancelled-cheques',
    title: 'Cancelled Cheques',
    group: 'Payables',
    description: 'Cheques cancelled after issue, with cancellation dates.',
    params: ['dateRange', 'entity', 'bank'],
    entityType: 'VENDOR',
    dateLabel: 'Cancellation date',
    defaults: lastTwelveMonths,
    async build(p) {
      const params: unknown[] = [];
      const rows = await fetchCheques('DEBIT', [`t.status = 'CANCELLED'`, ...standardConditions(p, 't.cancelled_date', params)], params, 't.cancelled_date, LOWER(e.name)');
      // Cheque numbers cancelled before use (blank cheques given to a creditor, or numbers from a generated book).
      const np: unknown[] = [];
      const nc = ['cn.cancelled_at IS NOT NULL'];
      const nadd = (v: unknown) => (np.push(v), `$${np.length}`);
      if (p.entityIds?.length) nc.push(`cn.entity_id = ANY(${nadd(p.entityIds)}::uuid[])`);
      if (p.bank) nc.push(`cn.bank_name ILIKE ${nadd(p.bank)}`);
      if (p.from) nc.push(`cn.cancelled_at::date >= ${nadd(p.from)}::date`);
      if (p.to) nc.push(`cn.cancelled_at::date <= ${nadd(p.to)}::date`);
      const numbers = await query(
        `SELECT e.name AS entity_name, cn.cheque_number, cn.bank_name, cn.cancelled_at::date::text AS cancelled_date, cn.cancel_reason
         FROM cheque_numbers cn LEFT JOIN entities e ON e.id = cn.entity_id
         WHERE ${nc.join(' AND ')} ORDER BY cn.cancelled_at, cn.cheque_number`,
        np
      );
      const sections: Section[] = [{
        title: numbers.length ? 'Cancelled creditor cheques' : undefined,
        columns: [C.creditor, C.grn, C.chequeNo, C.chequeDate, { key: 'cancelled_date', label: 'Cancellation Date', type: 'date' }, C.amount],
        rows: [
          ...rows.map((c) => ({ cells: cells(c, { cancelled_date: c.cancelled_date }) })),
          { kind: 'total', cells: { entity_name: `Total — ${plural(rows.length, 'cheque')}`, amount: sum(rows, (r) => r.amount) } },
        ],
      }];
      if (numbers.length) {
        sections.push({
          title: 'Cancelled blank cheques and cheque book numbers',
          columns: [C.creditor, C.chequeNo, C.bank, { key: 'cancelled_date', label: 'Cancellation Date', type: 'date' }, { key: 'cancel_reason', label: 'Reason' }],
          rows: [
            ...numbers.map((r) => ({ cells: { entity_name: r.entity_name ?? '—', cheque_number: r.cheque_number, bank_name: r.bank_name, cancelled_date: r.cancelled_date, cancel_reason: r.cancel_reason } })),
            { kind: 'total' as const, cells: { entity_name: `Total — ${plural(numbers.length, 'cheque number')}` } },
          ],
        });
      }
      return {
        title: this.title,
        subtitle: await describe(p),
        summary: [
          ...totalsSummary(rows, 'Total cancelled cheques', 'Total cancelled amount'),
          ...(numbers.length ? [{ label: 'Cancelled blank / book cheque numbers', value: numbers.length.toLocaleString() }] : []),
        ],
        sections,
      };
    },
  },
  {
    slug: 'creditor-payables',
    title: 'Creditor Payables',
    group: 'Payables',
    description: 'Opening balance, purchases (GRNs, at their original amounts), purchase returns, payments (cheques cleared and cash payments) and outstanding balance for each creditor, for a month, quarter, year or date range, plus cheques issued but not yet cleared.',
    params: ['periodOrRange', 'entity'],
    entityType: 'VENDOR',
    defaults: () => ({ period: 'month', month: currentMonthKey() }),
    async build(p) {
      const byDate = p.mode === 'date' || (!p.month && !!(p.from || p.to));
      const period = p.period ?? 'month';
      const ref = p.month ?? currentMonthKey();
      const [year, month] = ref.split('-').map(Number);
      const startMonth = period === 'year' ? `${year}-01` : period === 'quarter' ? `${year}-${String(Math.floor((month - 1) / 3) * 3 + 1).padStart(2, '0')}` : ref;
      const endMonth = addMonths(startMonth, period === 'year' ? 11 : period === 'quarter' ? 2 : 0);
      const end = byDate ? (p.to ?? todayKey()) : monthEnd(endMonth);
      const start = byDate ? (p.from && p.from <= end ? p.from : `${end.slice(0, 7)}-01`) : `${startMonth}-01`;

      const params: unknown[] = [start, end];
      const entityCond = p.entityIds?.length ? (params.push(p.entityIds), `AND e.id = ANY($3::uuid[])`) : '';
      // Payments = cheques cleared in the period plus cash paid in the period: a cheque is only paid once
      // the bank clears it, so a cheque that stays uncleared and is later cancelled never counts, and past
      // periods never change. Purchases always show the original GRN amounts on their own dates; purchase
      // returns are a separate column on the return date (so a March return never changes January).
      // Uncleared = cheques issued (entered) by the period end and not cleared or cancelled by then, including post-dated
      // cheques whose cheque date falls after the period (for information).
      const rows = await query(
        `SELECT e.name, e.is_active,
           ${OPENING_BALANCE} AS opening,
           COALESCE((SELECT SUM(amount) FROM purchases p WHERE p.entity_id = e.id AND p.purchase_date BETWEEN $1 AND $2), 0) AS purchases,
           ${RETURNS_IN_PERIOD} AS returns,
           COALESCE((SELECT SUM(amount) FROM transactions t WHERE t.entity_id = e.id AND t.transaction_type = 'DEBIT' AND t.cleared_date BETWEEN $1 AND $2), 0) AS cheque_payments,
           ${CASH_IN_PERIOD} AS cash_payments,
           COALESCE((SELECT SUM(amount) FROM transactions t WHERE t.entity_id = e.id AND t.transaction_type = 'DEBIT' AND t.entry_date <= $2
                       AND (t.cleared_date IS NULL OR t.cleared_date > $2) AND (t.cancelled_date IS NULL OR t.cancelled_date > $2)), 0) AS uncleared
         FROM entities e WHERE e.type = 'VENDOR' ${entityCond}
         ORDER BY LOWER(e.name)`,
        params
      );
      const data = rows
        .map((r) => ({
          name: r.name + (r.is_active ? '' : ' (inactive)'), opening: num(r.opening), purchases: num(r.purchases), returns: num(r.returns),
          cheque_payments: num(r.cheque_payments), cash_payments: num(r.cash_payments), uncleared: num(r.uncleared),
        }))
        .map((r) => ({ ...r, payments: r.cheque_payments + r.cash_payments }))
        .map((r) => ({ ...r, outstanding: r.opening + r.purchases - r.returns - r.payments }))
        .filter((r) => r.opening || r.purchases || r.returns || r.payments || r.uncleared);
      const t = {
        opening: sum(data, (r) => r.opening), purchases: sum(data, (r) => r.purchases), returns: sum(data, (r) => r.returns),
        cheque_payments: sum(data, (r) => r.cheque_payments), cash_payments: sum(data, (r) => r.cash_payments), payments: sum(data, (r) => r.payments),
        outstanding: sum(data, (r) => r.outstanding), uncleared: sum(data, (r) => r.uncleared),
      };
      const hasReturns = t.returns !== 0;
      const hasCash = t.cash_payments !== 0;
      const periodLabel = byDate ? `${formatDate(start)} – ${formatDate(end)}` : period === 'month' ? monthLabel(startMonth) : `${monthLabel(startMonth, 'short')} – ${monthLabel(endMonth, 'short')}`;
      return {
        title: this.title,
        subtitle: [`${byDate ? 'Date range' : period === 'year' ? 'Annual' : period === 'quarter' ? 'Quarterly' : 'Monthly'}: ${periodLabel}`, await entityNames(p.entityIds)].filter(Boolean).join(' · '),
        summary: [
          { label: 'Opening balance', value: formatAmount(t.opening) },
          { label: 'Purchases', value: formatAmount(t.purchases) },
          ...(hasReturns ? [{ label: 'Purchase returns', value: formatAmount(t.returns) }] : []),
          { label: hasCash ? 'Payments made (cleared + cash)' : 'Payments made (cleared)', value: formatAmount(t.payments) },
          { label: 'Outstanding balance', value: formatAmount(t.outstanding) },
        ],
        sections: [{
          columns: [
            { key: 'name', label: 'Creditor' },
            { key: 'opening', label: 'Opening Balance', type: 'money' },
            { key: 'purchases', label: 'Purchases', type: 'money' },
            ...(hasReturns ? [{ key: 'returns', label: 'Purchase Returns', type: 'money' } as Column] : []),
            ...(hasCash
              ? [{ key: 'cheque_payments', label: 'Cheques Cleared', type: 'money' } as Column, { key: 'cash_payments', label: 'Cash Payments', type: 'money' } as Column]
              : []),
            { key: 'payments', label: hasCash ? 'Total Payments' : 'Payments Made (Cleared)', type: 'money' },
            { key: 'outstanding', label: 'Outstanding Balance', type: 'money' },
            { key: 'uncleared', label: 'Uncleared Cheques', type: 'money' },
          ],
          rows: [...data.map((r) => ({ cells: r })), { kind: 'total', cells: { name: 'Total', ...t } }],
        }],
      };
    },
  },
  {
    slug: 'monthly-outstanding',
    title: 'Uncleared Cheques by Month',
    group: 'Payables',
    description: 'Number and value of creditor cheques issued in each month that were still uncleared at the end of that month.',
    params: ['dateRange', 'entity', 'bank'],
    entityType: 'VENDOR',
    dateLabel: 'Cheque date',
    async build(p) {
      const r = await monthlySummary('DEBIT', 't.cheque_date', PENDING_AT_CHEQUE_MONTH_END, p, ['Uncleared Cheques', 'Uncleared Amount']);
      return { ...r, title: this.title };
    },
  },
  {
    slug: 'monthly-cleared',
    title: 'Cleared Cheques by Month',
    group: 'Payables',
    description: 'Number and value of creditor cheques cleared in each month.',
    params: ['dateRange', 'entity', 'bank'],
    entityType: 'VENDOR',
    dateLabel: 'Cleared date',
    defaults: lastTwelveMonths,
    async build(p) {
      const r = await monthlySummary('DEBIT', 't.cleared_date', `t.status = 'CLEARED'`, p, ['Cleared Cheques', 'Cleared Amount']);
      return { ...r, title: this.title };
    },
  },
  {
    slug: 'monthly-cancelled',
    title: 'Cancelled Cheques by Month',
    group: 'Payables',
    description: 'Number and value of creditor cheques cancelled in each month.',
    params: ['dateRange', 'entity', 'bank'],
    entityType: 'VENDOR',
    dateLabel: 'Cancellation date',
    defaults: lastTwelveMonths,
    async build(p) {
      const r = await monthlySummary('DEBIT', 't.cancelled_date', `t.status = 'CANCELLED'`, p, ['Cancelled Cheques', 'Cancelled Amount']);
      return { ...r, title: this.title };
    },
  },

  // ── Summary reports (Month ⇄ Date switch) ───────────────────────────────────
  {
    slug: 'in-hand-daily',
    title: 'Cheques in Hand — Daily Summary',
    group: 'Summary',
    description: 'Every date of the chosen month or date range in order, with the number and value of customer cheques still in hand or deposited at the end of the period (0 on days with none).',
    params: ['monthOrRange', 'entity'],
    entityType: 'CUSTOMER',
    defaults: () => ({ mode: 'month', month: currentMonthKey() }),
    async build(p) {
      return { title: this.title, ...(await dailyPendingSummary('CREDIT', p, ['Cheques in hand', 'Amount in hand'])) };
    },
  },
  {
    slug: 'uncleared-daily',
    title: 'Uncleared Cheques — Daily Summary',
    group: 'Summary',
    description: 'Every date of the chosen month or date range in order, with the number and value of creditor cheques still uncleared at the end of the period (0 on days with none).',
    params: ['monthOrRange', 'entity', 'bank'],
    entityType: 'VENDOR',
    defaults: () => ({ mode: 'month', month: currentMonthKey() }),
    async build(p) {
      return { title: this.title, ...(await dailyPendingSummary('DEBIT', p, ['Uncleared cheques', 'Uncleared amount'])) };
    },
  },
  {
    slug: 'payables-summary',
    title: 'Creditor Payables Summary',
    group: 'Summary',
    description: 'Each creditor with their outstanding balance at the end of the chosen month or date range (opening balance + purchases − purchase returns − cleared cheques − cash payments), with a total.',
    params: ['monthOrRange', 'entity'],
    entityType: 'VENDOR',
    defaults: () => ({ mode: 'month', month: currentMonthKey() }),
    async build(p) {
      const byDate = p.mode === 'date' || (!p.month && !!(p.from || p.to));
      const month = p.month ?? currentMonthKey();
      const end = byDate ? (p.to ?? todayKey()) : monthEnd(month);
      const start = byDate ? (p.from && p.from <= end ? p.from : `${end.slice(0, 7)}-01`) : `${month}-01`;
      // Closing balance matches the Outstanding Balance column of Creditor Payables.
      const rows = await query(
        `SELECT e.name, e.is_active, ${OPENING_BALANCE} AS opening,
           COALESCE((SELECT SUM(amount) FROM purchases p WHERE p.entity_id = e.id AND p.purchase_date BETWEEN $1 AND $2), 0)
             - ${RETURNS_IN_PERIOD} AS purchases,
           COALESCE((SELECT SUM(amount) FROM transactions t WHERE t.entity_id = e.id AND t.transaction_type = 'DEBIT' AND t.cleared_date BETWEEN $1 AND $2), 0)
             + ${CASH_IN_PERIOD} AS paid
         FROM entities e WHERE e.type = 'VENDOR' ${p.entityIds?.length ? 'AND e.id = ANY($3::uuid[])' : ''}
         ORDER BY LOWER(e.name)`,
        p.entityIds?.length ? [start, end, p.entityIds] : [start, end]
      );
      const data = rows
        .map((r) => {
          const opening = num(r.opening), purchases = num(r.purchases), paid = num(r.paid);
          return { name: r.name + (r.is_active ? '' : ' (inactive)'), opening, purchases, paid, outstanding: opening + purchases - paid };
        })
        .filter((r) => r.opening || r.purchases || r.paid || r.outstanding);
      const total = sum(data, (r) => r.outstanding);
      return {
        title: this.title,
        subtitle: [byDate ? `${formatDate(start)} – ${formatDate(end)}` : monthLabel(month), await entityNames(p.entityIds)].filter(Boolean).join(' · '),
        summary: [
          { label: 'Creditors', value: data.length.toLocaleString() },
          { label: 'Total outstanding', value: formatAmount(total) },
        ],
        sections: [{
          columns: [
            { key: 'name', label: 'Creditor' },
            { key: 'outstanding', label: 'Outstanding Balance', type: 'money' },
          ],
          rows: [
            ...data.map((r) => ({ cells: r })),
            {
              kind: 'total',
              cells: {
                name: 'Total',
                outstanding: total,
              },
            },
          ],
        }],
      };
    },
  },
  {
    slug: 'creditor-payment-summary',
    title: 'Creditor Payment Summary',
    group: 'Summary',
    description: 'Every GRN (purchase) dated in the chosen month or date range, with its invoice amount, purchase returns, and the payments made against it: cheques (including replacement cheques issued after a cancellation) and cash payments. GRNs with no payment yet are listed too, followed by cash payments in the period that are not against a GRN.',
    params: ['monthOrRange', 'entity'],
    entityType: 'VENDOR',
    defaults: () => ({ mode: 'month', month: currentMonthKey() }),
    async build(p) {
      const { start, end, label } = summaryPeriod(p);
      const params: unknown[] = [start, end];
      const entityCond = p.entityIds?.length ? (params.push(p.entityIds), 'AND p.entity_id = ANY($3::uuid[])') : '';
      // Payment lines on a GRN: live cheques (a replacement when the GRN also has a cancelled cheque) and cash.
      const [rows, unlinked] = await Promise.all([
        query(
          `WITH lines AS (
             SELECT g.purchase_id, t.cheque_number AS ref, t.cheque_date AS pay_date, g.amount, 1 AS ord,
                    CASE WHEN EXISTS (
                      SELECT 1 FROM cheque_grns g2 JOIN transactions t2 ON t2.id = g2.transaction_id
                      WHERE g2.purchase_id = g.purchase_id AND t2.status = 'CANCELLED'
                    ) THEN 'Replacement cheque' ELSE 'Cheque' END AS method
             FROM cheque_grns g JOIN transactions t ON t.id = g.transaction_id
             WHERE t.status <> 'CANCELLED'
             UNION ALL
             SELECT cp.purchase_id, cp.reference, cp.payment_date, cp.amount, 2, 'Cash'
             FROM cash_payments cp WHERE cp.purchase_id IS NOT NULL
           )
           SELECT e.name, e.is_active, p.id AS purchase_id, p.grn_number, p.invoice_number, p.purchase_date::text AS purchase_date,
                  p.amount AS invoice_amount,
                  COALESCE((SELECT SUM(r.amount) FROM purchase_returns r WHERE r.purchase_id = p.id), 0) AS returned,
                  l.method, l.ref, l.pay_date::text AS pay_date, l.amount AS applied
           FROM purchases p
           JOIN entities e ON e.id = p.entity_id
           LEFT JOIN lines l ON l.purchase_id = p.id
           WHERE p.purchase_date BETWEEN $1::date AND $2::date ${entityCond}
           ORDER BY LOWER(e.name), p.purchase_date, p.grn_number, l.pay_date, l.ord, l.ref`,
          params
        ),
        query(
          `SELECT e.name, e.is_active, cp.reference, cp.payment_date::text AS payment_date, cp.amount, cp.remarks
           FROM cash_payments cp JOIN entities e ON e.id = cp.entity_id
           WHERE cp.purchase_id IS NULL AND cp.payment_date BETWEEN $1::date AND $2::date ${entityCond.replace('p.entity_id', 'cp.entity_id')}
           ORDER BY LOWER(e.name), cp.payment_date, cp.created_at`,
          params
        ),
      ]);
      // The invoice and returned amounts are shown once per GRN so the column totals are the real values.
      const seen = new Set<string>();
      const out: Row[] = rows.map((r) => {
        const first = !seen.has(r.purchase_id);
        seen.add(r.purchase_id);
        return {
          cells: {
            entity_name: r.name + (r.is_active ? '' : ' (inactive)'),
            grn_number: r.grn_number ?? '',
            invoice_number: r.invoice_number ?? '',
            invoice_amount: first ? num(r.invoice_amount) : null,
            returned: first && num(r.returned) ? num(r.returned) : null,
            method: r.method ?? '',
            cheque_number: r.ref ?? '',
            cheque_date: r.pay_date ?? '',
            applied: r.applied === null ? null : num(r.applied),
          },
        };
      });
      const firsts = rows.filter((r, i) => rows.findIndex((x) => x.purchase_id === r.purchase_id) === i);
      const invoiced = firsts.reduce((a, r) => a + num(r.invoice_amount), 0);
      const returned = firsts.reduce((a, r) => a + num(r.returned), 0);
      const byCheque = sum(rows.filter((r) => r.method && r.method !== 'Cash'), (r) => r.applied);
      const byCash = sum(rows.filter((r) => r.method === 'Cash'), (r) => r.applied);
      const otherCash = sum(unlinked, (r) => r.amount);

      const sections: Section[] = [{
        title: unlinked.length ? 'Payments against GRNs' : undefined,
        columns: [
          C.creditor,
          C.grn,
          { key: 'invoice_number', label: 'Invoice No.' },
          { key: 'invoice_amount', label: 'Invoice Amount (LKR)', type: 'money' },
          { key: 'returned', label: 'Returned (LKR)', type: 'money' },
          { key: 'method', label: 'Payment Method' },
          { key: 'cheque_number', label: 'Cheque / Ref No.' },
          { key: 'cheque_date', label: 'Payment Date', type: 'date' },
          { key: 'applied', label: 'Amount Paid (LKR)', type: 'money' },
        ],
        rows: [...out, { kind: 'total', cells: { entity_name: 'Total', invoice_amount: invoiced, returned, applied: byCheque + byCash } }],
        noSort: true,
      }];
      if (unlinked.length) {
        sections.push({
          title: 'Cash payments not against a GRN',
          columns: [C.creditor, { key: 'payment_date', label: 'Payment Date', type: 'date' }, { key: 'reference', label: 'Reference' }, { key: 'remarks', label: 'Remarks' }, { key: 'amount', label: 'Amount Paid (LKR)', type: 'money' }],
          rows: [
            ...unlinked.map((r) => ({ cells: { entity_name: r.name + (r.is_active ? '' : ' (inactive)'), payment_date: r.payment_date, reference: r.reference ?? '', remarks: r.remarks ?? '', amount: num(r.amount) } })),
            { kind: 'total' as const, cells: { entity_name: `Total — ${plural(unlinked.length, 'cash payment')}`, amount: otherCash } },
          ],
        });
      }
      return {
        title: this.title,
        subtitle: [label, await entityNames(p.entityIds)].filter(Boolean).join(' · '),
        summary: [
          { label: 'GRNs', value: seen.size.toLocaleString() },
          { label: 'Invoice amount', value: formatAmount(invoiced) },
          ...(returned ? [{ label: 'Purchase returns', value: formatAmount(returned) }] : []),
          { label: 'Cheque amount', value: formatAmount(byCheque) },
          ...(byCash || otherCash ? [{ label: 'Cash payments', value: formatAmount(byCash + otherCash) }] : []),
        ],
        sections,
      };
    },
  },
  {
    slug: 'purchase-return-summary',
    title: 'Purchase Return Summary',
    group: 'Summary',
    description: 'Every purchase return recorded in the chosen month or date range, with the original GRN and purchase amount, the amount returned, the payable amount remaining on the GRN, and how the GRN was paid (cash / cheque).',
    params: ['monthOrRange', 'entity'],
    entityType: 'VENDOR',
    defaults: () => ({ mode: 'month', month: currentMonthKey() }),
    async build(p) {
      const { start, end, label } = summaryPeriod(p);
      const params: unknown[] = [start, end];
      const entityCond = p.entityIds?.length ? (params.push(p.entityIds), 'AND p.entity_id = ANY($3::uuid[])') : '';
      // Remaining payable = original amount − returns up to and including this one − payments (live cheques + cash).
      const rows = await query(
        `SELECT r.id, r.return_date::text AS return_date, e.name, e.is_active, p.grn_number, p.amount AS purchase_amount, r.amount, r.remarks,
                p.amount
                  - (SELECT SUM(r2.amount) FROM purchase_returns r2 WHERE r2.purchase_id = p.id AND (r2.return_date, r2.created_at) <= (r.return_date, r.created_at))
                  - COALESCE((SELECT SUM(g.amount) FROM cheque_grns g JOIN transactions t ON t.id = g.transaction_id WHERE g.purchase_id = p.id AND t.status <> 'CANCELLED'), 0)
                  - COALESCE((SELECT SUM(cp.amount) FROM cash_payments cp WHERE cp.purchase_id = p.id), 0) AS remaining,
                EXISTS (SELECT 1 FROM cheque_grns g JOIN transactions t ON t.id = g.transaction_id WHERE g.purchase_id = p.id AND t.status <> 'CANCELLED') AS by_cheque,
                EXISTS (SELECT 1 FROM cash_payments cp WHERE cp.purchase_id = p.id) AS by_cash,
                t.cheque_number AS cancelled_cheque
         FROM purchase_returns r
         JOIN purchases p ON p.id = r.purchase_id
         JOIN entities e ON e.id = p.entity_id
         LEFT JOIN transactions t ON t.id = r.cancelled_transaction_id
         WHERE r.return_date BETWEEN $1::date AND $2::date ${entityCond}
         ORDER BY r.return_date, LOWER(e.name), p.grn_number, r.created_at`,
        params
      );
      const method = (r: { by_cheque: boolean; by_cash: boolean }) =>
        r.by_cheque && r.by_cash ? 'Cash / Cheque' : r.by_cheque ? 'Cheque' : r.by_cash ? 'Cash' : '—';
      const returned = sum(rows, (r) => r.amount);
      return {
        title: this.title,
        subtitle: [label, await entityNames(p.entityIds)].filter(Boolean).join(' · '),
        summary: [
          { label: 'Purchase returns', value: rows.length.toLocaleString() },
          { label: 'Returned amount', value: formatAmount(returned) },
          { label: 'Creditors', value: new Set(rows.map((r) => r.name)).size.toLocaleString() },
        ],
        sections: [{
          columns: [
            { key: 'return_date', label: 'Return Date', type: 'date' },
            C.creditor,
            { key: 'grn_number', label: 'Original GRN No.' },
            { key: 'purchase_amount', label: 'Original Purchase (LKR)', type: 'money' },
            { key: 'amount', label: 'Return Amount (LKR)', type: 'money' },
            { key: 'remaining', label: 'Remaining Payable (LKR)', type: 'money' },
            { key: 'remarks', label: 'Remarks' },
            { key: 'method', label: 'Payment Method' },
          ],
          rows: [
            ...rows.map((r) => ({
              cells: {
                return_date: r.return_date,
                entity_name: r.name + (r.is_active ? '' : ' (inactive)'),
                grn_number: r.grn_number ?? '',
                purchase_amount: num(r.purchase_amount),
                amount: num(r.amount),
                remaining: num(r.remaining),
                remarks: [r.remarks, r.cancelled_cheque ? `Cheque ${r.cancelled_cheque} cancelled` : null].filter(Boolean).join(' · '),
                method: method(r),
              },
            })),
            { kind: 'total' as const, cells: { return_date: `Total — ${plural(rows.length, 'return')}`, amount: returned } },
          ],
        }],
      };
    },
  },
  {
    slug: 'bank-reconciliation-statement',
    title: 'Bank Reconciliation Statement',
    group: 'Summary',
    description: 'Reconciles the cash book with the bank statement at the end of the period: creditor cheques issued but not yet cleared, customer cheques deposited but not yet credited, and the cheques credited, returned, cleared and cancelled in the period, with the returned and cancelled cheques listed.',
    params: ['monthOrRange', 'bookBalance'],
    defaults: () => ({ mode: 'month', month: currentMonthKey() }),
    async build(p) {
      const { start, end, label } = summaryPeriod(p);
      // As at the period end: customer cheques banked but not credited (deposits in transit),
      // and creditor cheques issued but not presented / cleared (unpresented cheques).
      const inTransit = `t.transaction_type = 'CREDIT' AND t.deposited_date <= $1
        AND (t.cleared_date IS NULL OR t.cleared_date > $1) AND (t.returned_date IS NULL OR t.returned_date > $1)`;
      const unpresented = `t.transaction_type = 'DEBIT' AND t.cheque_date <= $1
        AND (t.cleared_date IS NULL OR t.cleared_date > $1) AND (t.cancelled_date IS NULL OR t.cancelled_date > $1)`;
      const [open, [activity], reversed] = await Promise.all([
        query(
          `SELECT ${CHEQUE_COLUMNS} ${CHEQUE_JOINS}
           WHERE (${inTransit}) OR (${unpresented})
           ORDER BY LOWER(e.name), t.cheque_date, t.cheque_number`,
          [end]
        ) as Promise<TransactionWithEntity[]>,
        query(
          `SELECT
             COUNT(*) FILTER (WHERE transaction_type = 'CREDIT' AND deposited_date BETWEEN $1 AND $2)::int AS deposited_n,
             COALESCE(SUM(amount) FILTER (WHERE transaction_type = 'CREDIT' AND deposited_date BETWEEN $1 AND $2), 0) AS deposited,
             COUNT(*) FILTER (WHERE transaction_type = 'CREDIT' AND cleared_date BETWEEN $1 AND $2)::int AS credited_n,
             COALESCE(SUM(amount) FILTER (WHERE transaction_type = 'CREDIT' AND cleared_date BETWEEN $1 AND $2), 0) AS credited,
             COUNT(*) FILTER (WHERE transaction_type = 'CREDIT' AND returned_date BETWEEN $1 AND $2)::int AS returned_n,
             COALESCE(SUM(amount) FILTER (WHERE transaction_type = 'CREDIT' AND returned_date BETWEEN $1 AND $2), 0) AS returned,
             COUNT(*) FILTER (WHERE transaction_type = 'DEBIT' AND cleared_date BETWEEN $1 AND $2)::int AS cleared_n,
             COALESCE(SUM(amount) FILTER (WHERE transaction_type = 'DEBIT' AND cleared_date BETWEEN $1 AND $2), 0) AS cleared,
             COUNT(*) FILTER (WHERE transaction_type = 'DEBIT' AND cancelled_date BETWEEN $1 AND $2)::int AS cancelled_n,
             COALESCE(SUM(amount) FILTER (WHERE transaction_type = 'DEBIT' AND cancelled_date BETWEEN $1 AND $2), 0) AS cancelled
           FROM transactions`,
          [start, end]
        ),
        // Customer cheques returned and creditor cheques cancelled during the period.
        query(
          `SELECT ${CHEQUE_COLUMNS} ${CHEQUE_JOINS}
           WHERE (t.transaction_type = 'CREDIT' AND t.returned_date BETWEEN $1 AND $2)
              OR (t.transaction_type = 'DEBIT' AND t.cancelled_date BETWEEN $1 AND $2)
           ORDER BY COALESCE(t.returned_date, t.cancelled_date), LOWER(e.name), t.cheque_number`,
          [start, end]
        ) as Promise<TransactionWithEntity[]>,
      ]);
      const returnedRows = reversed.filter((c) => c.transaction_type === 'CREDIT');
      const cancelledRows = reversed.filter((c) => c.transaction_type === 'DEBIT');
      const transitRows = open.filter((c) => c.transaction_type === 'CREDIT');
      const unpresentedRows = open.filter((c) => c.transaction_type === 'DEBIT');
      const transit = sum(transitRows, (r) => r.amount);
      const unpaid = sum(unpresentedRows, (r) => r.amount);
      const book = p.bookBalance;
      const asAt = formatDate(end);

      const statement: Section = {
        title: `Reconciliation as at ${asAt}`,
        noSort: true,
        columns: [{ key: 'item', label: 'Item' }, { key: 'count', label: 'Cheques', type: 'number' }, { key: 'amount', label: 'Amount (LKR)', type: 'money' }],
        rows: [
          ...(book !== undefined ? [{ cells: { item: 'Balance as per cash book', count: null, amount: book } }] : []),
          { cells: { item: 'Add: cheques issued to creditors, not yet cleared (unpresented)', count: unpresentedRows.length, amount: unpaid } },
          { cells: { item: 'Less: customer cheques deposited, not yet credited (in transit)', count: transitRows.length, amount: -transit } },
          book !== undefined
            ? { kind: 'total', cells: { item: 'Balance as per bank statement', count: null, amount: book + unpaid - transit } }
            : { kind: 'total', cells: { item: 'Difference: bank statement − cash book', count: null, amount: unpaid - transit } },
        ],
      };
      const a = activity ?? {};
      const line = (item: string, n: string, amt: string) => ({ cells: { item, count: a[n] ?? 0, amount: num(a[amt]) } });
      const activitySection: Section = {
        title: `Cheque activity, ${label}`,
        noSort: true,
        columns: [{ key: 'item', label: 'Activity' }, { key: 'count', label: 'Cheques', type: 'number' }, { key: 'amount', label: 'Amount (LKR)', type: 'money' }],
        rows: [
          line('Customer cheques deposited', 'deposited_n', 'deposited'),
          line('Customer cheques credited by the bank', 'credited_n', 'credited'),
          line('Customer cheques returned', 'returned_n', 'returned'),
          line('Creditor cheques cleared by the bank', 'cleared_n', 'cleared'),
          line('Creditor cheques cancelled', 'cancelled_n', 'cancelled'),
        ],
      };
      return {
        title: this.title,
        subtitle: label,
        summary: [
          { label: 'Unpresented cheques', value: `${formatAmount(unpaid)} (${unpresentedRows.length})` },
          { label: 'Deposits in transit', value: `${formatAmount(transit)} (${transitRows.length})` },
          book !== undefined
            ? { label: 'Balance as per bank statement', value: formatAmount(book + unpaid - transit) }
            : { label: 'Bank − cash book', value: formatAmount(unpaid - transit) },
        ],
        sections: [
          statement,
          activitySection,
          {
            title: `Creditor cheques not yet cleared at ${asAt}`,
            columns: [C.creditor, C.grn, C.chequeNo, C.chequeDate, C.bank, C.amount],
            rows: [
              ...unpresentedRows.map((c) => ({ cells: cells(c) })),
              { kind: 'total', cells: { entity_name: `Total — ${plural(unpresentedRows.length, 'cheque')}`, amount: unpaid } },
            ],
          },
          {
            title: `Customer cheques deposited, not yet credited at ${asAt}`,
            columns: [C.customer, C.chequeNo, C.chequeDate, { key: 'deposited_date', label: 'Deposited Date', type: 'date' }, C.bank, C.amount],
            rows: [
              ...transitRows.map((c) => ({ cells: cells(c, { deposited_date: c.deposited_date }) })),
              { kind: 'total', cells: { entity_name: `Total — ${plural(transitRows.length, 'cheque')}`, amount: transit } },
            ],
          },
          {
            title: `Customer cheques returned, ${label}`,
            columns: [C.customer, C.chequeNo, C.chequeDate, { key: 'returned_date', label: 'Returned Date', type: 'date' }, C.bank, C.amount],
            rows: [
              ...returnedRows.map((c) => ({ cells: cells(c, { returned_date: c.returned_date }) })),
              { kind: 'total', cells: { entity_name: `Total — ${plural(returnedRows.length, 'cheque')}`, amount: sum(returnedRows, (r) => r.amount) } },
            ],
          },
          {
            title: `Creditor cheques cancelled, ${label}`,
            columns: [C.creditor, C.grn, C.chequeNo, C.chequeDate, { key: 'cancelled_date', label: 'Cancelled Date', type: 'date' }, C.bank, C.amount],
            rows: [
              ...cancelledRows.map((c) => ({ cells: cells(c, { cancelled_date: c.cancelled_date }) })),
              { kind: 'total', cells: { entity_name: `Total — ${plural(cancelledRows.length, 'cheque')}`, amount: sum(cancelledRows, (r) => r.amount) } },
            ],
          },
        ],
      };
    },
  },

  {
    slug: 'blank-cheques',
    title: 'Blank Cheques by Creditor',
    group: 'Payables',
    description: 'Blank cheques given to creditors that have not yet been assigned a cheque date and amount, with the cheque number issued to each creditor.',
    params: ['entity'],
    entityType: 'VENDOR',
    async build(p) {
      const params: unknown[] = [];
      let creditor = '';
      if (p.entityIds?.length) {
        params.push(p.entityIds);
        creditor = 'AND cn.entity_id = ANY($1::uuid[])';
      }
      const rows = await query(
        `SELECT e.name AS entity_name, cn.cheque_number, cn.bank_name, cn.issued_date::text AS issued_date
         FROM cheque_numbers cn JOIN entities e ON e.id = cn.entity_id
         WHERE cn.cancelled_at IS NULL AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.transaction_type = 'DEBIT' AND t.cheque_number = cn.cheque_number)
         ${creditor}
         ORDER BY LOWER(e.name), cn.cheque_number`,
        params
      );
      return {
        title: this.title,
        subtitle: (await entityNames(p.entityIds)) ?? 'All creditors',
        summary: [{ label: 'Blank cheques', value: rows.length.toLocaleString() }],
        sections: [{
          columns: [C.creditor, C.chequeNo, C.bank, { key: 'issued_date', label: 'Given On', type: 'date' }],
          rows: [
            ...rows.map((r) => ({ cells: { entity_name: r.entity_name, cheque_number: r.cheque_number, bank_name: r.bank_name, issued_date: r.issued_date } })),
            { kind: 'total' as const, cells: { entity_name: `Total — ${plural(rows.length, 'blank cheque')}` } },
          ],
        }],
      };
    },
  },

  // ── Registers (exports of the filtered cheque lists) ───────────────────────
  ...(['CREDIT', 'DEBIT'] as const).map((type): ReportDefinition => ({
    slug: type === 'CREDIT' ? 'customer-cheques' : 'creditor-cheques',
    title: type === 'CREDIT' ? 'Customer Cheque Register' : 'Creditor Cheque Register',
    group: 'Registers',
    description: type === 'CREDIT' ? 'All customer cheques matching the register filters.' : 'All creditor cheques matching the register filters.',
    params: ['register'],
    async build(_p, raw) {
      const filters = parseChequeFilters(raw, type);
      const params: unknown[] = [];
      const rows = (await query(
        `SELECT ${CHEQUE_COLUMNS} ${CHEQUE_JOINS} ${chequeWhere(filters, params)} ORDER BY ${chequeOrderBy(filters, 't.cheque_date, t.created_at')}`,
        params
      )) as TransactionWithEntity[];
      const byStatus = [...groupBy(rows, (r) => r.status).entries()].map(([s, list]) => ({
        label: STATUS_LABEL[s as ChequeStatus],
        value: `${formatAmount(sum(list, (r) => r.amount))} (${list.length})`,
      }));
      const columns: Column[] = type === 'CREDIT'
        ? [C.chequeDate, C.customer, C.chequeNo, C.bank, C.amount, C.status, { key: 'status_date', label: 'Status Date', type: 'date' }, { key: 'entry_date', label: 'Entry Date', type: 'date' }, { key: 'remarks', label: 'Remarks' }]
        : [C.grn, C.creditor, C.chequeNo, C.chequeDate, C.bank, C.amount, C.status, { key: 'status_date', label: 'Status Date', type: 'date' }, { key: 'entry_date', label: 'Entry Date', type: 'date' }, { key: 'remarks', label: 'Remarks' }];
      return {
        title: this.title,
        subtitle: buildFilterLabel(filters, await entityNames(filters.entityIds)),
        summary: [{ label: 'Total', value: `${formatAmount(sum(rows, (r) => r.amount))} (${rows.length})` }, ...byStatus],
        sections: [{
          columns,
          rows: [
            ...rows.map((c) => ({
              cells: cells(c, {
                status_date: c.returned_date ?? c.cancelled_date ?? c.cleared_date ?? c.deposited_date,
                entry_date: c.entry_date,
                remarks: c.remarks,
              }),
            })),
            { kind: 'total' as const, cells: { [columns[0].key]: `Total — ${plural(rows.length, 'cheque')}`, amount: sum(rows, (r) => r.amount) } },
          ],
        }],
      };
    },
  })),
];

export const getReport = (slug: string) => REPORTS.find((r) => r.slug === slug);
