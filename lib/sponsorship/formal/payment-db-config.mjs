import {X509Certificate} from 'node:crypto';
const project='ejyniduhsyurxocabqqp';
const roles={web:'oen_checkout_web_login',worker:'oen_checkout_worker_login'};

// Require a verified TLS session on the project, not a transaction pool or admin user.
export function paymentDatabaseOptions(raw,service,ca){
 if(!Object.hasOwn(roles,service)||typeof raw!=='string')throw Error('PAYMENT_DB_CONFIG');
 const url=new URL(raw);
 const sessionPooler=/^[a-z0-9-]+\.pooler\.supabase\.com$/.test(url.hostname);
 const expectedUser=roles[service]+(sessionPooler?'.'+project:'');
 if(!['postgres:','postgresql:'].includes(url.protocol)
   ||(!sessionPooler&&url.hostname!==`db.${project}.supabase.co`)
   ||url.port!=='5432'||url.username!==expectedUser||!url.password
   ||url.pathname!=='/postgres'||url.search||url.hash)throw Error('PAYMENT_DB_CONFIG');
 if(typeof ca!=='string'||ca.length>10000||!ca.trimStart().startsWith('-----BEGIN CERTIFICATE-----'))throw Error('PAYMENT_DB_CA_REQUIRED');
 let cert;try{cert=new X509Certificate(ca);}catch{throw Error('PAYMENT_DB_CA_INVALID');}
 if(!cert.ca)throw Error('PAYMENT_DB_CA_INVALID');
 return {connectionString:raw,ssl:{rejectUnauthorized:true,ca},connectionTimeoutMillis:3500,statement_timeout:4500,
         query_timeout:5500,application_name:'oen-'+service};
}
