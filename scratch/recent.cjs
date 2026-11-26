const fs=require('fs');const {Client}=require('pg');
const env={};for(const l of fs.readFileSync('/Users/nana/SCEnv/AntiGravityIDEnv/JADEXPRESS/api/.env','utf8').split('\n')){const m=l.match(/^([A-Z0-9_]+)=(.*)$/);if(m)env[m[1]]=m[2].trim();}
(async()=>{const db=new Client({connectionString:env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await db.connect();
const t=await db.query(`select table_name from information_schema.tables where table_schema='public' and (table_name ilike '%order%' or table_name like 'sale%' or table_name like 'payment%') order by 1`);
console.log(t.rows.map(r=>r.table_name).join(', '));
try{console.log((await db.query(`select storefront_order_number,payment_status,payment_reference,total_pesewas,created_at from storefront_order order by created_at desc limit 6`)).rows);}catch(e){console.log('storefront_order ERR',e.message);}
try{console.log((await db.query(`select invoice_number,tender_type,payment_reference,total_pesewas,created_at from sale order by created_at desc limit 6`)).rows);}catch(e){console.log('sale ERR',e.message);}
await db.end();})();
