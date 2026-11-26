const fs=require('fs');const {Client}=require('pg');
const env={};for(const l of fs.readFileSync('/Users/nana/SCEnv/AntiGravityIDEnv/JADEXPRESS/api/.env','utf8').split('\n')){const m=l.match(/^([A-Z0-9_]+)=(.*)$/);if(m)env[m[1]]=m[2].trim();}
(async()=>{
const db=new Client({connectionString:env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await db.connect();
for (const q of [
 `select id,status,channel,amount_pesewas,gateway_order_ref,created_at,captured_at from payment_intent order by created_at desc limit 10`,
 `select id,order_number,payment_status,payment_reference,total_pesewas,created_at from "order" order by created_at desc limit 8`,
]) { try { console.log((await db.query(q)).rows); } catch(e){ console.log('ERR', e.message); } }
await db.end();})();
