import {randomUUID} from 'node:crypto';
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

function projection(job){
 const result={environment:'production',orderId:job.orderId,state:job.state,checkoutState:job.checkoutState,workerOnline:job.workerOnline===true};
 if(job.checkoutState==='completed'&&job.state==='pending'&&/^[A-Za-z0-9]{27}$/.test(job.checkoutId||'')&&job.checkoutExpiresAt>Date.now())result.checkoutUrl='https://sinjmed.oen.tw/checkout/'+job.checkoutId;
 return result;
}
export async function handlePullRequest(operation,request,{configuration:c,store,authenticate,rateLimit,reviewOnly=true}={}){
 if(reviewOnly||!c?.enabled)return reply(503,{code:'CHECKOUT_DISABLED'});
 if(!['checkout','status','health'].includes(operation))return reply(404,{code:'NOT_FOUND'});
 try{
  if(typeof authenticate!=='function'||typeof rateLimit!=='function'||!store)throw Error('NOT_CONFIGURED');
  const url=new URL(request.url),method=operation==='checkout'?'POST':'GET';
  if(request.method!==method)return reply(405,{code:'METHOD_NOT_ALLOWED'});
  if(url.origin!==c.origin||url.pathname!==`/api/sponsorship/${operation}`||url.username||url.password)return reply(403,{code:'ORIGIN_DENIED'});
  const origin=request.headers.get('origin'),site=request.headers.get('sec-fetch-site');
  if((method==='POST'&&origin!==c.origin)||(origin&&origin!==c.origin)||(site&&!['same-origin','none'].includes(site)))return reply(403,{code:'ORIGIN_DENIED'});
  const token=/^Bearer ([^\s]{1,16384})$/.exec(request.headers.get('authorization')||'');if(!token)return reply(401,{code:'AUTHENTICATION_REQUIRED'});
  const user=await authenticate(token[1]);if(!UUID.test(user?.id||'')||user.isAnonymous)return reply(403,{code:'ACCESS_DENIED'});
  if(await rateLimit(user.id,operation==='health'?'status':operation)!==true)return reply(429,{code:'RATE_LIMITED'});
  if(operation==='health'){if(url.search)throw Error('INVALID_REQUEST');return reply(200,{workerOnline:await store.isWorkerReady()});}
  if(operation==='status'){
   if([...url.searchParams.keys()].some(k=>k!=='orderId')||url.searchParams.getAll('orderId').length!==1||!ORDER.test(url.searchParams.get('orderId')||''))throw Error('INVALID_REQUEST');
   const job=await store.getCheckoutJob(user.id,url.searchParams.get('orderId'));return job?reply(200,projection(job)):reply(404,{code:'ORDER_NOT_FOUND'});
  }
  if(url.search)throw Error('INVALID_REQUEST');const body=await readJson(request);exactKeys(body,['requestKey','amount','termsAccepted','termsVersion','preferences']);
  if(!/^[A-Za-z0-9_-]{8,100}$/.test(body.requestKey||''))throw Error('INVALID_REQUEST');
  if(Object.keys(body).length===1){const job=await store.getCheckoutByRequest(user.id,body.requestKey);return job?reply(200,projection(job)):reply(404,{code:'ORDER_NOT_FOUND'});}
  if(body.termsVersion!=='2026-11-12')return reply(409,{code:'TERMS_CHANGED'});
  if(!Number.isSafeInteger(body.amount)||body.amount<100||body.amount>2147483647||body.termsAccepted!==true||!body.preferences||typeof body.preferences!=='object'||Array.isArray(body.preferences))throw Error('INVALID_REQUEST');
  exactKeys(body.preferences,['displayName','publishDisplayName','publishAmount']);
  if(typeof body.preferences.displayName!=='string'||body.preferences.displayName.length>40||typeof body.preferences.publishDisplayName!=='boolean'||typeof body.preferences.publishAmount!=='boolean')throw Error('INVALID_REQUEST');
  const id='support_'+randomUUID().replaceAll('-','');
  const result=await store.reserveCheckout({ownerId:user.id,...body,orderId:id,idempotencyKey:id,environment:'production',ttlSeconds:120});
  const job=await store.getCheckoutJob(user.id,result.order.orderId);if(!job)throw Error('UNAVAILABLE');return reply(202,projection(job));
 }catch(e){const codes={INVALID_REQUEST:400,IDEMPOTENCY_CONFLICT:409,WORKER_OFFLINE:503};const code=Object.hasOwn(codes,e?.message)?e.message:'UNAVAILABLE';return reply(codes[code]??503,{code,workerOnline:code==='WORKER_OFFLINE'?false:undefined});}
}
