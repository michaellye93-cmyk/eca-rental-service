import test from 'node:test';
import assert from 'node:assert/strict';
import { twoMonthPay, UNDERPAID_BELOW_PERCENT } from '../utils.ts';
import type { Driver, PaymentTransaction } from '../types.ts';

const on = (iso: string) => new Date(`${iso}T10:00:00`);
const pay = (id: string, date: string, amount: number, serviceClaim = 0): PaymentTransaction => ({ id, date, amount, serviceClaim });
const driver = (overrides: Partial<Driver> = {}): Driver => ({
  id: 'd1', nric: '', name: 'Fixture Driver', carPlate: 'XAA1001',
  contractStartDate: '2026-03-20', rentalCycle: 'MONTHLY', contractDuration: 36, rentalRate: 1800,
  totalAmountPaid: 0, paymentHistory: [], ...overrides,
});
// Reference day 14 Dec 2026: the window is 14 Oct to 13 Dec.
const today = on('2026-12-14');
const paidUpToSeptember = Array.from({ length: 7 }, (_, i) => pay(`old${i}`, `2026-0${3 + i}-20`, 1800));

test('the benchmark is 90%', () => {
  assert.equal(UNDERPAID_BELOW_PERCENT, 90);
});

test('monthly RM1,800 paying RM1,400 a month over the last 2 months is underpaid at 78%', () => {
  const d = driver({ paymentHistory: [...paidUpToSeptember, pay('a', '2026-10-21', 1400), pay('b', '2026-11-20', 1400)] });
  assert.deepEqual(twoMonthPay(d, today), { from: '2026-10-14', to: '2026-12-13', due: 3600, paid: 2800, percent: 78, underpaid: true });
});

test('service claims count as paid', () => {
  const d = driver({ paymentHistory: [...paidUpToSeptember, pay('a', '2026-10-20', 1800), pay('b', '2026-11-20', 1500, 300)] });
  assert.deepEqual(twoMonthPay(d, today), { from: '2026-10-14', to: '2026-12-13', due: 3600, paid: 3600, percent: 100, underpaid: false });
});

test('money paid in the window counts whatever old balance it settled, so paying old debt is not underpaying', () => {
  // Owes from before the window, pays full rent in the window: still owes, but pays the contract rate.
  const d = driver({ paymentHistory: [pay('a', '2026-10-20', 1800), pay('b', '2026-11-20', 1800)] });
  const result = twoMonthPay(d, today);
  assert.equal(result.paid, 3600);
  assert.equal(result.underpaid, false);
});

test('just above and just below the benchmark', () => {
  const at = (amount: number) => twoMonthPay(driver({ paymentHistory: [pay('a', '2026-10-20', amount)] }), today);
  assert.equal(at(3240).underpaid, false); // exactly 90%
  assert.equal(at(3239).underpaid, true);
});

test('weekly rent counts every due day inside the window', () => {
  // Mondays from 5 Jan 2026: 19 Oct to 7 Dec is 8 due days in the window.
  const d = driver({ contractStartDate: '2026-01-05', rentalCycle: 'WEEKLY', contractDuration: 156, rentalRate: 450, paymentHistory: [pay('a', '2026-11-01', 2000)] });
  assert.deepEqual(twoMonthPay(d, today), { from: '2026-10-14', to: '2026-12-13', due: 3600, paid: 2000, percent: 56, underpaid: true });
});

test('a driver who paid ahead before the window and owes nothing is not underpaid', () => {
  const d = driver({ paymentHistory: [pay('a', '2026-03-20', 1800 * 10)] });
  const result = twoMonthPay(d, today);
  assert.equal(result.paid, 0);
  assert.equal(result.underpaid, false);
});

test('a contract that started inside the window only counts rent due since the start', () => {
  const d = driver({ contractStartDate: '2026-12-01', rentalCycle: 'WEEKLY', rentalRate: 400, paymentHistory: [pay('a', '2026-12-01', 400)] });
  assert.deepEqual(twoMonthPay(d, today), { from: '2026-10-14', to: '2026-12-13', due: 800, paid: 400, percent: 50, underpaid: true });
});

test('no rent due in the window: no percent and not underpaid', () => {
  const d = driver({ contractStartDate: '2026-12-15' });
  assert.deepEqual(twoMonthPay(d, today), { from: '2026-10-14', to: '2026-12-13', due: 0, paid: 0, percent: null, underpaid: false });
});

test('payments after the window (today) are not counted', () => {
  const d = driver({ paymentHistory: [...paidUpToSeptember, pay('a', '2026-10-21', 1800), pay('b', '2026-12-14', 1800)] });
  assert.equal(twoMonthPay(d, today).paid, 1800);
});
