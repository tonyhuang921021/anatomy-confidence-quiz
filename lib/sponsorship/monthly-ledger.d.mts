export function monthlyLedger<T extends {date: string; amount: number}>(rows: readonly T[]): Array<{
  month: string;
  cents: number;
  rows: T[];
}>;
