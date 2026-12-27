/** Monetary projection, never expose raw order or settlement records. */
const minor = n => typeof n==='number' && Number.isFinite(n) && n>=0 && Number.isSafeInteger(Math.round(n*100)) && Math.abs(n*100-Math.round(n*100))<1e-6 ? Math.round(n*100) : null;
export function confirmedNetCents(data,amount,refund){
 // Claimed means settlement/clearing confirmed. Optional fee fields cannot be assumed zero.
 // External acquirers may settle separately; require an independently reconciled receipt for them.
 // Partial/refunded transactions may involve separate adjustment entries: require a receipt.
 if(data?.status!=='claimed'||refund!==0||!['atm','cvs'].includes(data.paymentMethod))return null;
 const gross=minor(amount), fee=minor(data.fee), platform=minor(data.platformFee);
 return gross!==null&&fee!==null&&platform!==null&&fee+platform<=gross?gross-fee-platform:null;
}
export function parsePublicTotals(value){
 if(!value || Object.keys(value).length!==4 || Object.keys(value).some(k=>!['grossCents','netCents','netComplete','currency'].includes(k)) || value.currency!=='TWD' || typeof value.netComplete!=='boolean' ||
 !Number.isSafeInteger(value.grossCents)||!Number.isSafeInteger(value.netCents)||value.grossCents<0||value.netCents<0||value.netCents>value.grossCents)return null;
 return {grossCents:value.grossCents,netCents:value.netCents,netComplete:value.netComplete,currency:'TWD'};
}
