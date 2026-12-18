/** Strict public wire format. Never accepts raw orders or TEST records. */
export function parsePublicDonors(value){
 if(value?.environment!=='production'||!Array.isArray(value.donors)||value.donors.length>100)return null;
 const seen=new Set(),rows=[];
 for(const x of value.donors){
  if(!x||Object.keys(x).some(k=>!['id','displayName','amount','currency'].includes(k))||typeof x.id!=='string'||!(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i).test(x.id)||seen.has(x.id)||typeof x.displayName!=='string'||[...x.displayName].length<1||[...x.displayName].length>40||/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(x.displayName)||x.currency!=='TWD'||!(x.amount===null||Number.isSafeInteger(x.amount)&&x.amount>=100&&x.amount<=2147483647))return null;
  seen.add(x.id);rows.push({id:x.id,displayName:x.displayName,amount:x.amount,currency:'TWD'});
 }
 return rows;
}
