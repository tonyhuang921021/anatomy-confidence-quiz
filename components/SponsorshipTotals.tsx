import type { PublicTotals } from '@/lib/sponsorship/formal/sponsorship-totals.mjs';
const format=(cents:number)=>`NT$ ${(cents/100).toLocaleString('zh-TW',{maximumFractionDigits:2})}`;
export function SponsorshipTotals({totals,preview=false}:{totals:PublicTotals|null;loading?:boolean;preview?:boolean}){
 if(!totals)return null;
 const showNet=totals.netComplete||totals.netCents>0;
 return <section aria-label="贊助累計" className="sponsorship-totals" aria-live="polite">
  <dl style={showNet?undefined:{gridTemplateColumns:'1fr'}}>
    <div style={showNet?undefined:{borderRight:0,paddingRight:0}}><dt>累計捐款金額</dt><dd>{format(totals.grossCents)}</dd></div>
    {showNet&&<div><dt>已入帳實收（扣除手續費）</dt><dd>{format(totals.netCents)}</dd></div>}
  </dl>
  {preview&&<p>預覽範例金額</p>}
 </section>;
}
