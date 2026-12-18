import {randomUUID} from 'node:crypto';
import {requestFormalCheckout,verifyFormalOrder} from './formal-service.mjs';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ORDER=/^support_[A-Za-z0-9_-]{8,64}$/;
const reply=(status,body)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',Vary:'Origin, Authorization'}});
async function readJson(request){
 if(!/^application\/json(?:;|$)/i.test(request.headers.get('content-type')||'')||request.headers.get('content-encoding'))throw Error('INVALID_REQUEST');
 const reader=request.body?.getReader();if(!reader)throw Error('INVALID_REQUEST');const chunks=[];let n=0;let timer;
 try {const read=async()=>{while(true){const {done,value}=await reader.read();if(done)break;n+=value.byteLength;if(n>4096)throw Error('INVALID_REQUEST');chunks.push(value);}return JSON.parse(Buffer.concat(chunks).toString('utf8'));};
 const value=await Promise.race([read(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('INVALID_REQUEST')),3000)})]);
 if(!value||typeof value!=='object'||Array.isArray(value))throw Error('INVALID_REQUEST');return value;
 }finally{clearTimeout(timer);void reader.cancel().catch(()=>{});}
}
function exactKeys(body,keys){if(Object.keys(body).some(k=>!keys.includes(k)))throw Error('INVALID_REQUEST');}
/** Request handler for the fixed-egress service. Auth and rateLimit are REQUIRED
 * server-owned integrations; never obtain them or actor IDs from request JSON.
 * No global fetch/store default means an unwired candidate cannot access production.
 */
export async function handleFormalRequest(operation,request,{configuration:c,store,authenticate,rateLimit,fetchImpl,reviewOnly=true}={}){
 if(reviewOnly||!c?.enabled)return reply(503,{code:'CHECKOUT_DISABLED'});
 if(!['checkout','status','reconcile','donor-consent'].includes(operation))return reply(404,{code:'NOT_FOUND'});
 try{
  if(typeof authenticate!=='function'||typeof rateLimit!=='function'||!store)throw Error('NOT_CONFIGURED');
  const url=new URL(request.url),method=operation==='status'?'GET':'POST';
  if(request.method!==method)return reply(405,{code:'METHOD_NOT_ALLOWED'});
  if(![c.origin,c.serviceOrigin].includes(url.origin)||url.pathname!==`/api/sponsorship/${operation}`||url.username||url.password)return reply(403,{code:'ORIGIN_DENIED'});
  const origin=request.headers.get('origin'),site=request.headers.get('sec-fetch-site');
  if((method==='POST'&&origin!==c.origin)||(origin&&origin!==c.origin)||(site&&!['same-origin','none'].includes(site)))return reply(403,{code:'ORIGIN_DENIED'});
  const token=/^Bearer ([^\s]{1,16384})$/.exec(request.headers.get('authorization')||'');if(!token)return reply(401,{code:'AUTHENTICATION_REQUIRED'});
  const user=await authenticate(token[1]);if(!UUID.test(user?.id||'')||user.isAnonymous)return reply(403,{code:'ACCESS_DENIED'});
  if(await rateLimit(user.id,operation)!==true)return reply(429,{code:'RATE_LIMITED'});
  if(operation==='checkout'){
   if(url.search)throw Error('INVALID_REQUEST');const body=await readJson(request);exactKeys(body,['requestKey','amount','termsAccepted','termsVersion','preferences']);
   if(body.termsVersion!=='2026-11-12')return reply(409,{code:'TERMS_CHANGED'});
   const id='support_'+randomUUID().replaceAll('-','');
   const result=await requestFormalCheckout({configuration:c,store,ownerId:user.id,...body,orderId:id,idempotencyKey:id},fetchImpl);
   return reply(200,{...result,environment:'production'});
  }
  let body;if(operation==='status'){
   if([...url.searchParams.keys()].some(k=>k!=='orderId')||url.searchParams.getAll('orderId').length!==1)throw Error('INVALID_REQUEST');body={orderId:url.searchParams.get('orderId')};
  }else {if(url.search)throw Error('INVALID_REQUEST');body=await readJson(request);exactKeys(body,operation==='donor-consent'?['orderId','withdrawDisplayName','withdrawAmount']:['orderId']);}
  if(!ORDER.test(body.orderId||''))throw Error('INVALID_REQUEST');
  const order=await store.getOrder(user.id,body.orderId);if(!order)return reply(404,{code:'ORDER_NOT_FOUND'});
  if(order.ownerId!==user.id||order.environment!=='production')return reply(404,{code:'ORDER_NOT_FOUND'});
  if(operation==='donor-consent'){
   if(typeof body.withdrawDisplayName!=='boolean'||typeof body.withdrawAmount!=='boolean'||!(body.withdrawDisplayName||body.withdrawAmount))throw Error('INVALID_REQUEST');
   await store.withdrawConsent({ownerId:user.id,...body});return reply(200,{orderId:body.orderId,consentUpdated:true});
  }
  if(operation==='reconcile'){const verification=await verifyFormalOrder({configuration:c,store,order},fetchImpl);if(['mismatch','multiple_transactions'].includes(verification.state))return reply(409,{code:'REVIEW_REQUIRED',orderId:body.orderId});}
  const fresh=await store.getOrder(user.id,body.orderId);
  if(!fresh||fresh.ownerId!==user.id||fresh.requires_review)return reply(409,{code:'REVIEW_REQUIRED',orderId:body.orderId});
  return reply(200,{environment:'production',orderId:body.orderId,state:fresh.state,amount:fresh.amount,currency:'TWD'});
 }catch(e){const codes={INVALID_REQUEST:400,IDEMPOTENCY_CONFLICT:409,RECONCILIATION_REQUIRED:202};const code=Object.hasOwn(codes,e?.message)?e.message:'UNAVAILABLE';return reply(codes[code]??503,{code,...(code==='RECONCILIATION_REQUIRED'&&ORDER.test(e.orderId||'')?{orderId:e.orderId}:{})});}
}
