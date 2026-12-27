import type { PublicTotals } from '@/lib/sponsorship/formal/sponsorship-totals.mjs';
const format=(cents:number)=>`NT$ ${(cents/100).toLocaleString('zh-TW',{maximumFractionDigits:2})}`;
export function SponsorshipTotals({totals,loading=false,preview=false}:{totals:PublicTotals|null;loading?:boolean;preview?:boolean}){
 const pending=loading?'載入中…':'待核對';
 return <section aria-label="贊助累計" className="sponsorship-totals" aria-live="polite">
  <dl>
    <div><dt>目前收到捐款總金額</dt><dd>{totals?format(totals.grossCents):pending}</dd></div>
    <div><dt>{totals?.netComplete===false?'已確認實收（扣除手續費）':'扣除手續費後實收'}</dt><dd>{totals?(totals.netComplete||totals.netCents>0?format(totals.netCents):'對帳中'):pending}</dd></div>
  </dl>
  <p>{preview?'預覽範例金額':totals?(totals.netComplete?'已扣除退款，不含測試款。':'部分款項尚待金流對帳，實收將陸續更新。'):'金流資料尚待核對。'}</p>
 </section>;
}
