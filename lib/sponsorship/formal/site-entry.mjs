import {paymentDatabaseOptions} from './payment-db-config.mjs';
import {createReceiverEntry} from './receiver-entry.mjs';
import {createPullCloud} from './pull-runtime.mjs';
import {createFormalAuthenticator} from './formal-auth.mjs';

const refused=()=>new Response(null,{status:503,headers:{'Cache-Control':'no-store'}});
const readOperation=new Set(['status','health','donors']);
const writeOperation=new Set(['checkout','donor-consent']);
/** Next entry points share this binding; a request pins its two clients through completion. */
export function createSiteEntry({env={},reviewOnly=true,openClient,authenticate}={}){
 return async function serve(operation,request){
  if(operation==='webhook'&&env.OEN_WEBHOOK_RECEIVE_ONLY==='true')return createReceiverEntry({env,openClient})(request);
  if(reviewOnly||env.OEN_CHECKOUT_MODE!=='production'||env.OEN_PRODUCTION_ENABLED!=='true'||env.OEN_PULL_CLOUD_ENABLED!=='true')return refused();
  const method=readOperation.has(operation)?'GET':writeOperation.has(operation)||operation==='webhook'?'POST':null;
  if(!method)return new Response(null,{status:404});
  if(request.method!==method)return new Response(null,{status:405,headers:{Allow:method}});
  let canonical;
  try {
   const publicOrigin=new URL(env.OEN_PRODUCTION_ORIGIN);
   const original=new URL(request.url);
   if(publicOrigin.protocol!=='https:'||original.pathname!=='/api/sponsorship/'+operation||
       (request.headers.has('host')?request.headers.get('host')!==publicOrigin.host:original.origin!==publicOrigin.origin))
    return new Response(null,{status:403});
   canonical=original.origin===publicOrigin.origin?request:new Request(new URL(original.pathname+original.search,publicOrigin),request);
  } catch {return refused();}
  if(env.OEN_PUBLIC_CHECKOUT_ENABLED!=='true'&&!['status','health'].includes(operation))return refused();
  const authenticated=operation!=='donors'&&operation!=='webhook';
  if(authenticated&&!/^Bearer [^\s]{1,16384}$/.test(request.headers.get('authorization')??''))
   return new Response(null,{status:401,headers:{'Cache-Control':'no-store'}});
  const clients=[];
  try{
   const verify=!authenticated?null:authenticate??createFormalAuthenticator({publishableKey:env.NEXT_PUBLIC_SUPABASE_ANON_KEY});
   // Verify identity before leasing DB connections. Reuse only this request's token result.
   const token=request.headers.get('authorization')?.slice(7);
   const user=authenticated?await verify(token):null;
   if(authenticated&&(!user?.id||user.isAnonymous||(env.OEN_PUBLIC_CHECKOUT_ENABLED!=='true'&&user.id!==env.OEN_RELEASE_CANARY_USER_ID)))return new Response(null,{status:403,headers:{'Cache-Control':'no-store'}});
   const open=openClient??(async()=>{
    const options=siteDatabaseOptions(env.OEN_WEBSITE_DATABASE_URL,env.OEN_DATABASE_CA_PEM);
    const {Client}=await import('pg');
    const client=new Client(options);
    client.on('error',()=>{});
    try{await client.connect();return client;}
    catch(error){await client.end().catch(()=>{});throw error;}
   });
   // Invalid webhook bodies and signatures never use a database connection.
   // Wait for even an in-flight connection to close if a handler deadline fires.
   const lazy=()=>{
    let pending;
    clients.push(()=>pending?.then(client=>client.end(),()=>{}));
    return {query:async (...args)=>(await (pending??=open())).query(...args)};
   };
   const events=lazy();
   const checkout=lazy();
   const cloud=createPullCloud({env,reviewOnly:false,checkoutClient:checkout,eventClient:events,authenticate:async t=>t===token?user:null});
   if(operation==='donors') {
    if(new URL(canonical.url).search||env.OEN_PUBLIC_CHECKOUT_ENABLED!=='true')return refused();
    const donors=await cloud.publicDonors();const totals=await cloud.publicTotals().catch(()=>null);
    return Response.json({environment:'production',donors,totals},{headers:{'Cache-Control':'no-store','Referrer-Policy':'no-referrer'}});
   }
   return await (operation==='webhook'?cloud.webhook(canonical):cloud.handle(operation,canonical));
  }catch{return refused();}
  finally{await Promise.allSettled(clients.map(close=>close()));}
 };
}

export const siteDatabaseOptions=(raw,ca)=>paymentDatabaseOptions(raw,'web',ca);
