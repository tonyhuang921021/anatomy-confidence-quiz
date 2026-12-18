import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { monthlyLedger } from '../lib/sponsorship/monthly-ledger.mjs';
const {records, paidTotal, asOf} = JSON.parse(readFileSync(new URL('../lib/sponsorship/expenses.json', import.meta.url)));
test('public amounts are sanitized paid receipts and refunds, without duplicates', () => {
  const publicFields = new Set(['vendor','date','period','usagePeriod','amount','currency','status','detail']);
  const identities = new Set();
  for (const row of records) {
    assert.ok(Object.keys(row).every(key => publicFields.has(key)));
    assert.ok(['Vercel','Supabase'].includes(row.vendor));
    assert.equal(row.currency, 'USD');
    assert.ok(['paid','paid_user_confirmed','refunded'].includes(row.status));
    assert.ok(Number.isFinite(row.amount) && (row.status === 'refunded' ? row.amount < 0 : row.amount > 0));
    assert.ok(row.date <= asOf);
    const id = JSON.stringify([row.vendor,row.period ?? row.date,row.status]);
    assert.ok(!identities.has(id)); identities.add(id);
  }
  assert.equal(monthlyLedger(records).reduce((total, month) => total + month.cents, 0), Math.round(paidTotal * 100));
});
test('reviewed release snapshot calculates monthly net and provider totals in cents', () => {
  const snapshot = records.filter(row => row.date <= '2026-12-16');
  assert.deepEqual(monthlyLedger(snapshot).slice(0, 3).map(({month,cents}) => [month,cents]), [['2026-12',2625],['2026-11',4625],['2026-10',4620]]);
  assert.equal(monthlyLedger(snapshot.filter(row => row.vendor === 'Vercel')).find(month => month.month === '2026-10').cents, 1995);
});
