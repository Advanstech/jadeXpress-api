const fs=require('fs');const {Client}=require('pg');
const env={};for(const l of fs.readFileSync('/Users/nana/SCEnv/AntiGravityIDEnv/JADEXPRESS/api/.env','utf8').split('\n')){const m=l.match(/^([A-Z0-9_]+)=(.*)$/);if(m)env[m[1]]=m[2].trim();}
(async()=>{const db=new Client({connectionString:env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await db.connect();
const r=await db.query(`select * from storefront_order order by created_at desc limit 3`);
for(const row of r.rows){console.log({num:row.order_number,status:row.payment_status,ref:row.payment_reference,total:row.total_pesewas,created:row.created_at});}
await db.end();})();
