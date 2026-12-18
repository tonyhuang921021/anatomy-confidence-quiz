import { createHmac, timingSafeEqual } from 'node:crypto';
export function readFormalConfiguration(env) {
  if (env.OEN_CHECKOUT_MODE !== 'production' || env.OEN_PRODUCTION_ENABLED !== 'true') return { enabled:false };
  for (const key of ['OEN_PRODUCTION_TOKEN','OEN_PAYMENT_WEBHOOK_SECRET','OEN_PRODUCTION_ORIGIN','OEN_PRODUCTION_EGRESS_APPROVED']) if (!env[key]) throw Error('INCOMPLETE_FORMAL_CONFIGURATION');
  if (env.OEN_PRODUCTION_EGRESS_APPROVED !== 'true') throw Error('EGRESS_NOT_APPROVED');
  const origin=new URL(env.OEN_PRODUCTION_ORIGIN);
  if(origin.protocol!=='https:'||origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash||origin.hostname.endsWith('.testing.oen.tw'))throw Error('INVALID_ORIGIN');
  if(!env.OEN_PAYMENT_WEBHOOK_SECRET.startsWith('pay_whsec_'))throw Error('INVALID_SIGNING_SECRET');
  return {enabled:true,environment:'production',apiOrigin:'https://payment-api.oen.tw',checkoutOrigin:'https://sinjmed.oen.tw',origin:origin.origin,token:env.OEN_PRODUCTION_TOKEN,webhookSecret:env.OEN_PAYMENT_WEBHOOK_SECRET};
}
export function verifyOenSignature(rawBody,header,secret,nowSeconds=Math.floor(Date.now()/1000)) {
  if(!Buffer.isBuffer(rawBody)||rawBody.length>65536||typeof secret!=='string'||!secret.startsWith('pay_whsec_')||typeof header!=='string'||header.length>256||!Number.isSafeInteger(nowSeconds))return false;
  const fields=header.split(',').map(s=>s.trim());
  if(fields.length!==2)return false;
  const ts=fields.find(x=>/^t=[0-9]{1,12}$/.test(x));
  const sig=fields.find(x=>/^v1=[a-fA-F0-9]{64}$/.test(x));
  if(!ts||!sig)return false;
  const t=ts.slice(2);if(Math.abs(nowSeconds-Number(t))>300)return false;
  const expected=createHmac('sha256',secret).update(t+'.').update(rawBody).digest();
  return timingSafeEqual(expected,Buffer.from(sig.slice(3),'hex'));
}
