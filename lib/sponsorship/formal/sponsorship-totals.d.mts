export type PublicTotals={grossCents:number;netCents:number;netComplete:boolean;currency:'TWD'};
export function parsePublicTotals(value:unknown):PublicTotals|null;
export function confirmedNetCents(data:unknown,amount:number,refund:number):number|null;
