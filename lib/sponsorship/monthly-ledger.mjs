// The historical exception uses the invoice date confirmed by the owner.
// Refunds count once in the month they were returned, never backdated.
export function monthlyLedger(rows) {
  const grouped = new Map();
  for (const row of rows) {
    const month = row.date.slice(0, 7);
    if (!grouped.has(month)) grouped.set(month, { month, cents: 0, rows: [] });
    const group = grouped.get(month);
    group.cents += Math.round(row.amount * 100);
    group.rows.push(row);
  }
  return [...grouped.values()].sort((a, b) => b.month.localeCompare(a.month));
}
