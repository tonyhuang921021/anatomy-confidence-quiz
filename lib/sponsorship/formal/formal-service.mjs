import {confirmedNetCents} from './sponsorship-totals.mjs';
import { normalizeDonorPreferences } from '../donor-projection.mjs';
import { verifyOenSignature } from './formal-security.mjs';
const ID=/^[A-Za-z0-9]{27}$/;
const ORDER=/^support_[A-Za-z0-9_-]{8,64}$/;
const KEY=/^support_[A-Za-z0-9_-]{8,100}$/;
function config(c){if(!c?.enabled||c.environment!=='production'||c.apiOrigin!=='https://payment-api.oen.tw'||c.checkoutOrigin!=='https://sinjmed.oen.tw'||!c.token)throw Error('FORMAL_DISABLED');}
function storeCheck(s){if(!s?.durable||s.environment!=='production'||s.schema!=='sponsorship_production_private')throw Error('FORMAL_STORE_REQUIRED');}
function amount(a){return Number.isSafeInteger(a)&&a>=100&&a<=2147483647;}
async function api(c,path,method,body,key,fetchImpl){
 config(c);const response=await fetchImpl(c.apiOrigin+path,{method,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(8000),headers:{Authorization:`Bearer ${c.token}`,Accept:'application/json',...(body?{'Content-Type':'application/json','Idempotency-Key':key}:{})},...(body?{body:JSON.stringify(body)}:{})});
 if(!response.ok||response.redirected||!/^application\/json(?:;|$)/i.test(response.headers.get('content-type')||''))throw Error('OEN_UNAVAILABLE');
 const reader=response.body.getReader();let bytes=0,chunks=[];try{while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>65536)throw Error('OEN_RESPONSE_TOO_LARGE');chunks.push(value);}}finally{await reader.cancel();}
 const text=Buffer.concat(chunks).toString('utf8');const data=JSON.parse(text);if(data?.code!=='S0000')throw Error('OEN_UNAVAILABLE');return data.data;
}
export async function requestFormalCheckout({configuration:c,store:s,ownerId,requestKey,amount:a,orderId,idempotencyKey,termsAccepted,termsVersion='2026-11-12',preferences={}},fetchImpl){
 config(c);storeCheck(s);if(!preferences||typeof preferences!=='object'||Array.isArray(preferences)||typeof fetchImpl!=='function'||!amount(a)||!ORDER.test(orderId)||!KEY.test(idempotencyKey)||!/^[A-Za-z0-9_-]{8,100}$/.test(requestKey)||typeof ownerId!=='string'||!ownerId||termsAccepted!==true)throw Error('INVALID_REQUEST');
 // reserve must be atomic and enforce owner+requestKey+amount+consent consistency.
 const {created,order}=await s.reserve({ownerId,requestKey,amount:a,orderId,idempotencyKey,environment:'production',termsAccepted:true,termsVersion,preferences:normalizeDonorPreferences({...preferences,displayName:preferences?.displayName??''})});
 if(order.environment!=='production'||order.ownerId!==ownerId||order.amount!==a||!ORDER.test(order.orderId)||!KEY.test(order.idempotencyKey))throw Error('ORDER_MISMATCH');
 if(!created)throw Object.assign(Error('RECONCILIATION_REQUIRED'),{orderId:order.orderId});
 const startedAt=Date.now();
 try{
  const data=await api(c,'/checkout','POST',{merchantId:'sinjmed',currency:'TWD',amount:a,orderId:order.orderId,successUrl:c.origin+'/payment-return?order='+encodeURIComponent(order.orderId),failureUrl:c.origin+'/payment-failure/'+encodeURIComponent(order.orderId),productDetails:[{productionCode:'website-support',description:'網站維護贊助',quantity:1,unit:'次',unitPrice:a}]},order.idempotencyKey,fetchImpl);
  if(!ID.test(data?.id))throw Error('INVALID_CHECKOUT');
  await s.saveCheckout(order.orderId,{checkoutId:data.id,checkoutExpiresAt:startedAt+300000});
  return {orderId:order.orderId,checkoutUrl:c.checkoutOrigin+'/checkout/'+data.id};
 }catch{await s.markUncertain(order.orderId);throw Object.assign(Error('RECONCILIATION_REQUIRED'),{orderId:order.orderId});}
}
export async function verifyFormalOrder({configuration:c,store:s,order},fetchImpl){
 config(c);storeCheck(s);if(order.environment!=='production'||!ORDER.test(order.orderId)||!amount(order.amount))throw Error('INVALID_ORDER');
 if(!order.checkoutId){
  const found=await api(c,'/order/'+encodeURIComponent(order.orderId)+'/transactions','GET',null,null,fetchImpl);
  if(!Array.isArray(found?.transactions))throw Error('INVALID_ORDER_QUERY');
  if(found.transactions.length===0)return {state:'no_transaction'};
  if(found.transactions.length!==1){await s.markReview(order.orderId);return {state:'multiple_transactions'};}
  const t=found.transactions[0];
  if(!ID.test(t?.transactionId)||t.orderId!==order.orderId||t.amount!==order.amount||(t.action&&t.action!=='onetime')){await s.markReview(order.orderId);return {state:'mismatch'};}
  if(!Number.isSafeInteger(order.createdAt))throw Error('INVALID_ORDER');
  await s.saveCheckout(order.orderId,{checkoutId:t.transactionId,checkoutExpiresAt:order.createdAt+300000});order={...order,checkoutId:t.transactionId};
 }
 if(!ID.test(order.checkoutId))throw Error('INVALID_ORDER');
 const mismatch=async()=>{await s.markReview(order.orderId);return {state:'mismatch'};};
 const data=await api(c,'/transactions/'+order.checkoutId,'GET',null,null,fetchImpl);
 if(data?.transactionId!==order.checkoutId||data?.orderId!==order.orderId||data?.amount!==order.amount||(data.currency!==undefined&&String(data.currency).toUpperCase()!=='TWD')||(data.action!==undefined&&data.action!=='onetime'))return mismatch();
 const refund=data.refundAmount??0;if(!Number.isSafeInteger(refund)||refund<0||refund>order.amount)return mismatch();
 let state='pending';if(data.status==='refunding')state='refund_pending';else if(refund>0)state=refund===order.amount?'refunded':'partial_refund';else if(['refunded','refundedPostPayout'].includes(data.status))state='refunded';else if(['charged','claimed'].includes(data.status))state='verified_paid';else if(['failed','cancelled'].includes(data.status))state=data.status;else if(!['initiated','charging','authorized'].includes(data.status))state='mismatch';
 if(state==='mismatch')return mismatch();
 const net=confirmedNetCents(data,order.amount,refund);
 if(state!=='mismatch')await s.applyVerifiedState({orderId:order.orderId,checkoutId:order.checkoutId,expectedAmount:order.amount,state,refundAmount:refund,...(net===null?{}:{settledNetCents:net})});
 return {state};
}
export async function acceptFormalWebhook({configuration:c,store:s,rawBody,signature,nowSeconds}){
 config(c);storeCheck(s);if(!verifyOenSignature(rawBody,signature,c.webhookSecret,nowSeconds))return {status:401};
 let event;try{event=JSON.parse(rawBody.toString('utf8'));}catch{return {status:400};}
 if(!event||typeof event!=='object'||Array.isArray(event))return {status:400};
 if(!['charge','refund'].includes(event.purpose))return {status:200};
 if(event.merchantId!=='sinjmed'||!ID.test(event.transactionId||event.id)||!ORDER.test(event.orderId))return {status:400};
 // Hint only. Durable queue must be idempotent; no paid mutation from webhook payload.
 await s.queueHint({checkoutId:event.transactionId||event.id,orderId:event.orderId});return {status:200};
}
