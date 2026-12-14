import type { Driver, Invoice } from '../types.ts';
import {
  badThresholdCycles, buildLateAlerts, calculateDriverMetrics, cashAtRiskOrder, categoryLabel, dayTagCheck, displayPlate, generateDriverInvoices,
  isSewaBiasa, mondayToSunday, normalizePlate, outstandingDaysAgo, overdueRent, parseDate,
  rentDayTag, rentDueAndPaid, shortName, twoMonthPay, UNDERPAID_BELOW_PERCENT,
} from '../utils.ts';
import { whoLabel } from './paymentLog.ts';
import { cashOf } from './moneyDefinitions.ts';
import { driverAccount } from './driverAccount.ts';

/**
 * The collections tools behind the daily run: WhatsApp statements, promises to pay, catch-up plans, the improving flag,
 * the weekly GOOD / MID / BAD counts and the read-only data view. Every rent figure comes from the shared rent schedule
 * in utils.ts (generateDriverInvoices, calculateDriverMetrics and the helpers built on them).
 */

/** A row of public.payment_promises (supabase/migrations/20260929090000_collections_support.sql). */
export interface PaymentPromise {
  id: string;
  driver_id: string;
  amount: number;
  promised_date: string;
  note: string | null;
  /** The Kuala Lumpur day it was logged: payments from this day count towards it. */
  logged_on: string;
  logged_at: string;
  logged_by_name: string;
  logged_by_role: string | null;
}

/** A row of public.catch_up_plans: an extra amount each rent cycle on top of rent. */
export interface CatchUpPlan {
  id: string;
  driver_id: string;
  extra_per_cycle: number;
  start_date: string;
  end_date: string | null;
  note: string | null;
  stopped_on: string | null;
  created_at: string;
  created_by_name: string;
  created_by_role: string | null;
}

export type ContactKind = 'STATEMENT' | 'ASK' | 'FOLLOW_UP' | 'THANKS' | 'REPLY' | 'DISPUTE' | 'ESCALATION' | 'NOTE';
export const CONTACT_KINDS: { kind: ContactKind; label: string }[] = [
  { kind: 'STATEMENT', label: 'Statement sent' }, { kind: 'ASK', label: 'Asked to pay' }, { kind: 'FOLLOW_UP', label: 'Follow-up' },
  { kind: 'THANKS', label: 'Thanks' }, { kind: 'REPLY', label: 'Driver replied' }, { kind: 'DISPUTE', label: 'Dispute' },
  { kind: 'ESCALATION', label: 'Escalated' }, { kind: 'NOTE', label: 'Note' },
];

/** A row of public.collection_contacts (supabase/migrations/20261012210000_collections_tools.sql). */
export interface CollectionContact {
  id: string;
  driver_id: string;
  contacted_at: string;
  /** The daily run it belongs to, e.g. 1PM or 9PM; null outside a run. */
  run_slot: string | null;
  kind: ContactKind;
  message: string;
  logged_by_name: string;
  logged_by_role: string | null;
}

/**
 * A contact without its message text: what is read for every driver at once (the bulk views and the next steps need
 * only who, when and what kind). A driver's messages are read only when their contact log is open.
 */
export type ContactSummary = Omit<CollectionContact, 'message'>;
/** The columns read for ContactSummary (everything but the message). */
export const CONTACT_SUMMARY_COLUMNS = 'id,driver_id,contacted_at,run_slot,kind,logged_by_name,logged_by_role';

/** Whether to reload when the tab comes back into view: at most once a minute (as the driver list does). */
export const reloadDue = (lastLoadedAt: number | null, now: number, minGapMs = 60_000): boolean =>
  lastLoadedAt === null || now - lastLoadedAt > minGapMs;

const newestFirst = (a: ContactSummary, b: ContactSummary) => b.contacted_at.localeCompare(a.contacted_at);

/** The driver's most recent `limit` contacts, newest first. */
export const contactsForDriver = <T extends ContactSummary>(contacts: T[], driverId: string, limit = 10): T[] =>
  contacts.filter(contact => contact.driver_id === driverId).sort(newestFirst).slice(0, limit);

/** The driver's latest contact of any kind, or null. */
export const latestContact = <T extends ContactSummary>(contacts: T[], driverId: string): T | null =>
  contactsForDriver(contacts, driverId, 1)[0] ?? null;

/** The contacts that count as asking the driver to pay: an ask, a follow-up or a statement. */
export const ASK_KINDS: readonly ContactKind[] = ['ASK', 'FOLLOW_UP', 'STATEMENT'];

/** When the driver was last asked to pay: the latest ask, follow-up or statement; null when none is logged. */
export const lastAskAt = (contacts: ContactSummary[], driverId: string): string | null =>
  contacts.filter(contact => contact.driver_id === driverId && ASK_KINDS.includes(contact.kind))
    .sort(newestFirst)[0]?.contacted_at ?? null;

/** The daily collection run a Kuala Lumpur time falls in: 1PM (12:00 to 16:59), 9PM (20:00 to 23:59), otherwise none. */
export const runSlotAt = (now: Date): '1PM' | '9PM' | null => {
  const hour = now.getHours();
  return hour >= 12 && hour < 17 ? '1PM' : hour >= 20 ? '9PM' : null;
};

const iso = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
const endOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999);
const addDays = (date: Date, days: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
const round2 = (amount: number) => Math.round(amount * 100) / 100;
const cents = (amount: number) => Math.round(amount * 100);

/** The driver's rent cycles due up to today and the upcoming ones for about two months (rent paid in advance included). */
const cyclesAround = (driver: Driver, now: Date): Invoice[] => generateDriverInvoices(driver, now, addDays(now, 62));

/** Amounts as WhatsApp statements write them: RM450, RM1,400, RM450.50. */
export const statementMoney = (amount: number): string => {
  const value = round2(amount);
  return `RM${value.toLocaleString('en-MY', { minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2 })}`;
};

const dayMonth = (isoDate: string) => {
  const [, month, day] = isoDate.split('-').map(Number);
  return `${day}/${month}`;
};

const statementLine = (invoice: Invoice) => {
  const head = `${dayMonth(invoice.dueDate)} ${statementMoney(invoice.amount)}`;
  if (invoice.remainingBalance <= 0.01) return `✅ ${head} – selesai`;
  if (invoice.amountPaid > 0.01) return `⏳ ${head} – dibayar ${statementMoney(invoice.amountPaid)}, baki ${statementMoney(invoice.remainingBalance)}`;
  return `⏳ ${head} – belum dibayar`;
};

/**
 * The agreed WhatsApp statement: the last 4 paid rent cycles, every cycle due so far that is unpaid or part-paid, the
 * balance owed (rent only, as on the driver list), the next rent not yet paid, and the bank-in line for the category.
 */
export function whatsappStatement(driver: Driver, now: Date, bankIn: string): string {
  const todayEnd = endOfDay(now);
  const cycles = cyclesAround(driver, now);
  const nextIndex = cycles.findIndex(invoice => parseDate(invoice.dueDate) > todayEnd && invoice.remainingBalance > 0.01);
  const shown = nextIndex === -1 ? cycles : cycles.slice(0, nextIndex);
  const paid = shown.filter(invoice => invoice.remainingBalance <= 0.01).slice(-4);
  const owed = shown.filter(invoice => invoice.remainingBalance > 0.01 && parseDate(invoice.dueDate) <= todayEnd);
  const lines = [`Sewa ${normalizePlate(driver.carPlate)}:`];
  for (const invoice of [...paid, ...owed].sort((a, b) => a.cycleIndex - b.cycleIndex)) lines.push(statementLine(invoice));
  lines.push(`Baki tertunggak: ${statementMoney(calculateDriverMetrics(driver, now).principalOutstanding)}`);
  const next = nextIndex === -1 ? null : cycles[nextIndex];
  if (next) {
    const partly = next.amountPaid > 0.01 ? ` – dibayar ${statementMoney(next.amountPaid)}, baki ${statementMoney(next.remainingBalance)}` : '';
    lines.push(`Sewa seterusnya: ${dayMonth(next.dueDate)} ${statementMoney(next.amount)}${partly}`);
  }
  lines.push(`Bank in: ${bankIn}`);
  return lines.join('\n');
}

const TONE_LABEL: Record<string, string> = { SOFT: 'Soft', POLITE: 'Polite', FIRM: 'Firm' };

/** The driver's collection arrangement in one line for the driver row and the statement window, e.g.
 * "Monthly RM1,000 by the 5th · Firm · weekday mornings"; null when none of it is set. */
export function collectionSummary(driver: Pick<Driver, 'collectionArrangement' | 'collectionTone' | 'collectionLanguage' | 'contactWindow'>): string | null {
  const parts = [driver.collectionArrangement?.trim(), driver.collectionTone ? TONE_LABEL[driver.collectionTone] ?? driver.collectionTone : '',
    driver.collectionLanguage?.trim(), driver.contactWindow?.trim()].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

export type PromiseState = 'OPEN' | 'KEPT' | 'MISSED';

/**
 * Kept when the driver's payments (cash and claims) dated from the day the promise was logged to the promised date add up
 * to the promised amount; missed once `today` (YYYY-MM-DD, Kuala Lumpur) is past the promised date without that.
 */
export function promiseStatus(promise: PaymentPromise, driver: Driver, today: string): { state: PromiseState; paid: number; left: number } {
  const paid = round2((driver.paymentHistory || [])
    .filter(payment => payment.date.slice(0, 10) >= promise.logged_on && payment.date.slice(0, 10) <= promise.promised_date)
    .reduce((sum, payment) => sum + payment.amount + (payment.serviceClaim || 0), 0));
  const left = round2(Math.max(0, promise.amount - paid));
  return { state: left <= 0.005 ? 'KEPT' : today > promise.promised_date ? 'MISSED' : 'OPEN', paid, left };
}

/** The driver's most recently logged promise, or null. */
export const latestPromise = (promises: PaymentPromise[], driverId: string): PaymentPromise | null =>
  promises.filter(promise => promise.driver_id === driverId).sort((a, b) => b.logged_at.localeCompare(a.logged_at))[0] ?? null;

/** The driver's running plan (not stopped by `today`), or null. */
export const runningPlan = (plans: CatchUpPlan[], driverId: string, today: string): CatchUpPlan | null =>
  plans.filter(plan => plan.driver_id === driverId && !(plan.stopped_on && plan.stopped_on <= today)).sort((a, b) => b.start_date.localeCompare(a.start_date))[0] ?? null;

export interface CatchUpStatus {
  state: 'NOT_STARTED' | 'ON_TRACK' | 'BEHIND' | 'STOPPED' | 'ENDED';
  /** Rent owed at the end of the day before the plan started. */
  startBalance: number;
  /** Rent cycles that have fallen due since the start (before today, and not after the plan's end date). */
  cyclesCounted: number;
  /** Where rent plus the extra on each of those cycles would have brought the balance. */
  target: number;
  /** Rent that fell due before today and is still unpaid. */
  overdue: number;
  behindBy: number;
  /** The last six rent due dates, each checked at the end of the next day. */
  checkpoints: { due: string; target: number; overdue: number; onTrack: boolean }[];
  /** The rent due date by which the driver is under the BAD line, or no longer owes anything, paying rent plus the extra
   * every cycle from now (from the plan start if it has not started): NOW when already there, null when the contract
   * stops first. */
  reachesMid: string | null;
  reachesGood: string | null;
  endsBeforeGood: boolean;
}

/** How a catch-up plan is going (see CatchUpStatus). */
export function catchUpStatus(plan: CatchUpPlan, driver: Driver, now: Date): CatchUpStatus {
  const today = iso(now);
  const start = parseDate(plan.start_date);
  const extra = plan.extra_per_cycle;
  const startBalance = round2(calculateDriverMetrics(driver, addDays(start, -1)).principalOutstanding);
  const dues = generateDriverInvoices(driver, now)
    .filter(invoice => invoice.dueDate >= plan.start_date && invoice.dueDate < today && (!plan.end_date || invoice.dueDate <= plan.end_date));
  const targetAfter = (cycles: number) => round2(Math.max(0, startBalance - cycles * extra));
  const firstShown = Math.max(0, dues.length - 6);
  const checkpoints = dues.slice(firstShown).map((invoice, i) => {
    const overdue = round2(overdueRent(driver, addDays(parseDate(invoice.dueDate), 1)));
    const target = targetAfter(firstShown + i + 1);
    return { due: invoice.dueDate, target, overdue, onTrack: overdue <= target + 0.005 };
  });
  const overdue = round2(overdueRent(driver, now));
  const target = targetAfter(dues.length);
  const behindBy = round2(Math.max(0, overdue - target));
  const state: CatchUpStatus['state'] = plan.stopped_on && plan.stopped_on <= today ? 'STOPPED'
    : today < plan.start_date ? 'NOT_STARTED'
      : plan.end_date && plan.end_date < today ? 'ENDED'
        : behindBy > 0.005 ? 'BEHIND' : 'ON_TRACK';

  // Paying rent plus the extra, the balance falls by the extra on each rent due date from now (or from the start).
  const owedNow = cents(calculateDriverMetrics(driver, now).principalOutstanding);
  const badLine = cents(badThresholdCycles(driver.rentalCycle) * driver.rentalRate);
  const step = cents(extra);
  const cyclesToMid = owedNow < badLine ? 0 : step > 0 ? Math.floor((owedNow - badLine) / step) + 1 : Infinity;
  const cyclesToGood = owedNow <= 0 ? 0 : step > 0 ? Math.ceil(owedNow / step) : Infinity;
  const from = today < plan.start_date ? start : now;
  const longest = Number.isFinite(cyclesToGood) ? cyclesToGood : 0;
  const horizon = addDays(from, (longest + 1) * (driver.rentalCycle === 'MONTHLY' ? 31 : 7));
  const todayEnd = endOfDay(now);
  const upcoming = generateDriverInvoices(driver, now, horizon).filter(invoice => parseDate(invoice.dueDate) > todayEnd && invoice.dueDate >= plan.start_date);
  const dueDateAfter = (cycles: number) => (cycles === 0 ? 'NOW' : Number.isFinite(cycles) ? upcoming[cycles - 1]?.dueDate ?? null : null);
  const reachesGood = dueDateAfter(cyclesToGood);
  return {
    state, startBalance, cyclesCounted: dues.length, target, overdue, behindBy, checkpoints,
    reachesMid: dueDateAfter(cyclesToMid), reachesGood,
    endsBeforeGood: Boolean(plan.end_date && reachesGood && reachesGood !== 'NOW' && reachesGood > plan.end_date),
  };
}

export type Trend = 'UP_TO_DATE' | 'IMPROVING' | 'NOT_IMPROVING';

/**
 * The balance now and its change over 7 and 28 days (the driver list's "in 7 days" figure). Improving: the driver owes,
 * the balance fell over 28 days and did not rise over 7. Anyone else who owes is not improving.
 */
export function balanceTrend(driver: Driver, now: Date): { outstanding: number; change7: number; change28: number; trend: Trend } {
  const outstanding = round2(calculateDriverMetrics(driver, now).principalOutstanding);
  const change7 = round2(outstanding - outstandingDaysAgo(driver, 7, now));
  const change28 = round2(outstanding - outstandingDaysAgo(driver, 28, now));
  const trend: Trend = outstanding <= 0.005 ? 'UP_TO_DATE' : change28 < -0.005 && change7 <= 0.005 ? 'IMPROVING' : 'NOT_IMPROVING';
  return { outstanding, change7, change28, trend };
}

/** Whether the driver was renting at that moment: started, and not yet delisted (a delisted driver without a date never counts). */
const rentingAt = (driver: Driver, moment: Date) => {
  const start = parseDate(driver.contractStartDate);
  if (isNaN(start.getTime()) || start > moment) return false;
  if (!driver.isDelisted) return true;
  const left = parseDate(driver.delistDate);
  return !isNaN(left.getTime()) && left > moment;
};

export interface SegmentWeek { week: string; GOOD: number; MID: number; BAD: number }

/**
 * GOOD, MID and BAD drivers at the end of each of the last `weeks` Monday-to-Sunday weeks (this week: now), oldest
 * first, labelled by the week's Monday. Drivers count while they were renting, delisted ones included.
 */
export function segmentHistory(drivers: Driver[], now: Date, weeks = 12): SegmentWeek[] {
  const { start: monday } = mondayToSunday(now);
  return Array.from({ length: weeks }, (_, i) => {
    const weekStart = addDays(monday, -7 * (weeks - 1 - i));
    const moment = i === weeks - 1 ? now : endOfDay(addDays(weekStart, 6));
    const counts: SegmentWeek = { week: `${weekStart.getDate()}/${weekStart.getMonth() + 1}`, GOOD: 0, MID: 0, BAD: 0 };
    for (const driver of drivers) if (rentingAt(driver, moment)) counts[calculateDriverMetrics(driver, moment).status] += 1;
    return counts;
  });
}

const ordinal = (day: number) => {
  const tens = day % 100;
  const suffix = tens >= 11 && tens <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[day % 10] ?? 'th';
  return `${day}${suffix}`;
};

/** A driver named in the collections hygiene list. */
export interface HygieneDriver { id: string; plate: string; name: string }

export interface CollectionsHygiene {
  /** Active drivers without a WhatsApp group name (statements cannot be pasted in the right group). */
  noGroup: HygieneDriver[];
  noPhone: HygieneDriver[];
  /** Active drivers on monthly rent (or tagged MONTHLY) with no collection arrangement set. */
  noArrangement: HygieneDriver[];
  /** Categories whose bank-in line is not set: "Copy statement" stays off for their drivers. */
  bankInMissing: ('SEWABELI' | 'SEWA_BIASA')[];
  /** True when the bank-in lines could not be read at all (the database update has not been run). */
  bankInUnknown: boolean;
}

const isMonthly = (driver: Driver) => driver.rentalCycle === 'MONTHLY' || (driver.tags || []).some(tag => tag.trim().toUpperCase() === 'MONTHLY');

/** What is missing for the daily collection run, from the driver records (Add / Edit Driver) and the bank-in settings. */
export function collectionsHygiene(drivers: Driver[], bankIn: { SEWABELI: string | null; SEWA_BIASA: string | null } | null): CollectionsHygiene {
  const active = drivers.filter(driver => !driver.isDelisted)
    .sort((a, b) => normalizePlate(a.carPlate).localeCompare(normalizePlate(b.carPlate)));
  const named = (list: Driver[]) => list.map(driver => ({ id: driver.id, plate: normalizePlate(driver.carPlate), name: shortName(driver.name) }));
  return {
    noGroup: named(active.filter(driver => !driver.whatsappGroup?.trim())),
    noPhone: named(active.filter(driver => !driver.phone?.trim())),
    noArrangement: named(active.filter(driver => isMonthly(driver) && !driver.collectionArrangement?.trim())),
    bankInMissing: bankIn ? (['SEWABELI', 'SEWA_BIASA'] as const).filter(category => !bankIn[category]) : [],
    bankInUnknown: bankIn === null,
  };
}

/** The hygiene findings about drivers as data-view warnings (the bank-in lines already have their own warnings). */
const hygieneWarnings = (hygiene: CollectionsHygiene): string[] => {
  const line = (list: HygieneDriver[], what: string) =>
    list.length ? [`${list.length} active driver${list.length === 1 ? ' has' : 's have'} ${what}: ${list.map(d => d.plate).join(', ')}.`] : [];
  return [
    ...line(hygiene.noGroup, 'no WhatsApp group name (add it with Edit Driver)'),
    ...line(hygiene.noPhone, 'no phone number (add it with Edit Driver)'),
    ...line(hygiene.noArrangement, 'monthly rent but no collection arrangement (add it with Edit Driver)'),
  ];
};

export interface CollectionsInput {
  drivers: Driver[];
  /** Kuala Lumpur wall-clock time (kualaLumpurNow). */
  now: Date;
  /** Kuala Lumpur calendar day, YYYY-MM-DD. */
  today: string;
  /** The bank-in line per category; null when the settings could not be read. */
  bankIn: { SEWABELI: string | null; SEWA_BIASA: string | null } | null;
  /** Null when the table is not available yet. */
  promises: PaymentPromise[] | null;
  plans: CatchUpPlan[] | null;
  /** Recent contact log entries (the last 45 days is enough); null or left out when the table is not available yet. */
  contacts?: ContactSummary[] | null;
}

/** One active driver in the data view. Built field by field: NRIC, phone, email and address are never included. */
export interface CollectionsDriver {
  id: string;
  plate: string;
  plate_display: string;
  short_name: string;
  category: 'SEWA BELI' | 'SEWA BIASA';
  day_tag: string | null;
  day_tag_ok: boolean;
  whatsapp_group: string | null;
  /** How collections are made with this driver, from the driver record (Add / Edit Driver); null where not set. */
  collection: { arrangement: string | null; tone: string | null; language: string | null; contact_window: string | null; note: string | null };
  rent: { cycle: Driver['rentalCycle']; amount: number; due_day: string | null; next_due_date: string | null; oldest_unpaid_due_date: string | null };
  status: { risk: string; outstanding: number; cycles_owed: number; last_payment_date: string | null; late_days: number | null; balance_change_7d: number; balance_change_28d: number; trend: Trend };
  /** Rent due vs money received over the last 2 months (twoMonthPay); underpaid = paid below the benchmark. */
  two_months: { from: string; to: string; due: number; paid: number; percent: number | null; underpaid: boolean };
  last_cycles: { due: string; amount: number; status: Invoice['status']; paid: number }[];
  payments_60d: { date: string; amount: number; claim: number; method: string; reference: string | null }[];
  promise: { amount: number; date: string; note: string | null; logged_on: string; logged_by: string; status: PromiseState; paid_so_far: number } | null;
  catch_up_plan: {
    extra_per_cycle: number; start: string; end: string | null; status: CatchUpStatus['state']; target_balance: number; overdue: number;
    behind_by: number; reaches_mid: string | null; reaches_good: string | null; ends_before_good: boolean; note: string | null;
  } | null;
  statement: string | null;
  /** The latest contact log entry (null when none in the period loaded) and when the driver was last asked to pay. */
  /** The latest contact: when, what kind and which run (its message text is not read for the bulk views). */
  last_contact: { at: string; kind: ContactKind; run_slot: string | null } | null;
  last_ask_at: string | null;
}

export interface CollectionsData {
  generated_at: string;
  today: string;
  about: string;
  summary: {
    active_drivers: number; good: number; mid: number; bad: number; total_outstanding: number;
    week: { from: string; to: string; target: number; settled: number; percent: number; cash_received: number };
    late_alerts: number; not_improving: number;
    /** Active drivers who paid below the benchmark of the rent due over the last 2 months. */
    underpaid_2_months: { below_percent: number; count: number; plates: string[] };
  };
  warnings: string[];
  drivers: CollectionsDriver[];
}

/** The read-only collections data view: every active driver in the driver list's default order, and a summary. */
export function buildCollectionsData(input: CollectionsInput): CollectionsData {
  const { now, today } = input;
  const todayDate = parseDate(today);
  const todayEnd = endOfDay(now);
  const active = input.drivers.filter(driver => !driver.isDelisted);
  const warnings: string[] = [];
  const bankIn = { SEWABELI: input.bankIn?.SEWABELI ?? null, SEWA_BIASA: input.bankIn?.SEWA_BIASA ?? null };
  if (!bankIn.SEWABELI) warnings.push('Bank-in details for Sewa Beli are not set, so Sewa Beli drivers have no statement.');
  if (!bankIn.SEWA_BIASA) warnings.push('Bank-in details for Sewa Biasa are not set, so Sewa Biasa drivers have no statement.');
  if (input.promises === null) warnings.push('Promises to pay are not available yet: the database update has not been run.');
  if (input.plans === null) warnings.push('Catch-up plans are not available yet: the database update has not been run.');
  const contacts = input.contacts ?? null;
  if (contacts === null) warnings.push('The contact log is not available yet: the database update has not been run.');
  warnings.push(...hygieneWarnings(collectionsHygiene(input.drivers, input.bankIn)));
  const cutoff = iso(addDays(todayDate, -60));

  // Each driver's account facts (driverAccount): the same status, balance, days late and dates as the driver row and phone page
  const rows = active
    .map(driver => ({ driver, account: driverAccount(driver, now) }))
    .sort((a, b) => cashAtRiskOrder(
      { name: a.driver.name, lateDays: a.account.lateDays, outstanding: a.account.owed },
      { name: b.driver.name, lateDays: b.account.lateDays, outstanding: b.account.owed },
    ));

  const drivers = rows.map(({ driver, account }): CollectionsDriver => {
    const tagCheck = dayTagCheck(driver);
    // The statement's cycles (about two months ahead): the next rent here is the statement's "Sewa seterusnya"
    const cycles = cyclesAround(driver, now);
    const dueSoFar = cycles.filter(invoice => parseDate(invoice.dueDate) <= todayEnd);
    const nextCycle = cycles.find(invoice => parseDate(invoice.dueDate) > todayEnd);
    const nextUnpaid = cycles.find(invoice => parseDate(invoice.dueDate) > todayEnd && invoice.remainingBalance > 0.01);
    const trend = balanceTrend(driver, now);
    const promise = input.promises ? latestPromise(input.promises, driver.id) : null;
    const plan = input.plans ? runningPlan(input.plans, driver.id, today) : null;
    const planStatus = plan ? catchUpStatus(plan, driver, now) : null;
    const bank = isSewaBiasa(driver) ? bankIn.SEWA_BIASA : bankIn.SEWABELI;
    const promiseState = promise ? promiseStatus(promise, driver, today) : null;
    const lastContact = contacts ? latestContact(contacts, driver.id) : null;
    return {
      id: driver.id,
      plate: normalizePlate(driver.carPlate),
      plate_display: displayPlate(driver.carPlate),
      short_name: shortName(driver.name),
      category: categoryLabel(driver) === 'Sewa Biasa' ? 'SEWA BIASA' : 'SEWA BELI',
      day_tag: tagCheck?.tagged.join('/') || null,
      day_tag_ok: tagCheck?.ok ?? false,
      whatsapp_group: driver.whatsappGroup ?? null,
      collection: {
        arrangement: driver.collectionArrangement || null, tone: driver.collectionTone || null, language: driver.collectionLanguage || null,
        contact_window: driver.contactWindow || null, note: driver.collectionNote || null,
      },
      rent: {
        cycle: driver.rentalCycle,
        amount: driver.rentalRate,
        due_day: driver.rentalCycle === 'MONTHLY'
          ? (isNaN(parseDate(driver.contractStartDate).getTime()) ? null : `${ordinal(parseDate(driver.contractStartDate).getDate())} of each month`)
          : rentDayTag(driver),
        next_due_date: nextUnpaid?.dueDate ?? null,
        oldest_unpaid_due_date: account.oldestUnpaidDueDate,
      },
      status: {
        risk: account.status,
        outstanding: round2(account.owed),
        cycles_owed: Math.round(account.cyclesOwed * 10) / 10,
        last_payment_date: account.lastPayment?.date ?? null,
        late_days: account.lateDays,
        balance_change_7d: trend.change7,
        balance_change_28d: trend.change28,
        trend: trend.trend,
      },
      two_months: twoMonthPay(driver, now),
      last_cycles: [...dueSoFar.slice(-7), ...(nextCycle ? [nextCycle] : [])]
        .map(invoice => ({ due: invoice.dueDate, amount: invoice.amount, status: invoice.status, paid: round2(invoice.amountPaid) })),
      payments_60d: (driver.paymentHistory || [])
        .filter(payment => payment.date.slice(0, 10) >= cutoff)
        .sort((a, b) => b.date.localeCompare(a.date))
        .map(payment => ({ date: payment.date.slice(0, 10), amount: payment.amount, claim: payment.serviceClaim || 0, method: payment.paymentMethod || 'BANK TRANSFER', reference: payment.reference ?? null })),
      promise: promise && promiseState ? {
        amount: promise.amount, date: promise.promised_date, note: promise.note, logged_on: promise.logged_on,
        logged_by: whoLabel(promise.logged_by_role, promise.logged_by_name), status: promiseState.state, paid_so_far: promiseState.paid,
      } : null,
      catch_up_plan: plan && planStatus ? {
        extra_per_cycle: plan.extra_per_cycle, start: plan.start_date, end: plan.end_date, status: planStatus.state, target_balance: planStatus.target,
        overdue: planStatus.overdue, behind_by: planStatus.behindBy, reaches_mid: planStatus.reachesMid, reaches_good: planStatus.reachesGood,
        ends_before_good: planStatus.endsBeforeGood, note: plan.note,
      } : null,
      statement: bank ? whatsappStatement(driver, now, bank) : null,
      last_contact: lastContact ? { at: lastContact.contacted_at, kind: lastContact.kind, run_slot: lastContact.run_slot } : null,
      last_ask_at: contacts ? lastAskAt(contacts, driver.id) : null,
    };
  });

  const { start, end } = mondayToSunday(todayDate);
  const week = rentDueAndPaid(input.drivers, start, end, todayDate);
  const cashReceived = input.drivers
    .flatMap(driver => driver.paymentHistory || [])
    .filter(payment => payment.date.slice(0, 10) >= iso(start) && payment.date.slice(0, 10) <= iso(end))
    .reduce((sum, payment) => sum + cashOf(payment), 0);
  const count = (risk: string) => drivers.filter(driver => driver.status.risk === risk).length;
  const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
  return {
    generated_at: `${iso(now)}T${time}+08:00`,
    today,
    about: 'Read-only list of active drivers from the ECA admin site. Money in RM; rent only, no late-payment penalty. Record payments and changes in the normal screens.',
    summary: {
      active_drivers: drivers.length,
      good: count('GOOD'),
      mid: count('MID'),
      bad: count('BAD'),
      total_outstanding: round2(drivers.reduce((sum, driver) => sum + driver.status.outstanding, 0)),
      week: {
        from: iso(start), to: iso(end), target: round2(week.due), settled: round2(week.paid),
        percent: week.due > 0 ? Math.round((week.paid / week.due) * 100) : 0, cash_received: round2(cashReceived),
      },
      late_alerts: buildLateAlerts(active, todayDate).length,
      not_improving: drivers.filter(driver => driver.status.trend === 'NOT_IMPROVING').length,
      underpaid_2_months: {
        below_percent: UNDERPAID_BELOW_PERCENT,
        count: drivers.filter(driver => driver.two_months.underpaid).length,
        plates: [...drivers].filter(driver => driver.two_months.underpaid)
          .sort((a, b) => (a.two_months.percent ?? 100) - (b.two_months.percent ?? 100)).map(driver => driver.plate),
      },
    },
    warnings,
    drivers,
  };
}

/** The data view as JSON text: the summary on a few lines, then one line per driver (valid JSON, easy to read). */
export function collectionsJson(data: CollectionsData): string {
  const { drivers, ...head } = data;
  const top = Object.entries(head).map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`);
  return `{\n${top.join(',\n')},\n"drivers":[\n${drivers.map(driver => JSON.stringify(driver)).join(',\n')}\n]}`;
}
