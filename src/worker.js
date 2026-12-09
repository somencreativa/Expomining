import {admin} from "./admin.js";
const json=(data,status=200)=>Response.json(data,{status,headers:{'Cache-Control':'no-store'}});
async function expire(db){await db.batch([db.prepare("INSERT INTO activity_log(stand_id,reservation_id,action,previous_status,new_status,reason) SELECT id,reservation_id,'expired','reserved','available','72 horas sin renovación' FROM stands WHERE status='reserved' AND expires_at<=CURRENT_TIMESTAMP"),db.prepare("UPDATE stands SET status='available',company_name=NULL,reservation_id=NULL,reserved_at=NULL,expires_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE status='reserved' AND expires_at<=CURRENT_TIMESTAMP"),db.prepare("UPDATE reservations SET status='expired',updated_at=CURRENT_TIMESTAMP WHERE status='pending' AND expires_at<=CURRENT_TIMESTAMP AND NOT EXISTS (SELECT 1 FROM stands WHERE reservation_id=reservations.id)")]);}
export default {async scheduled(event,env){await expire(env.DB)},async fetch(request,env){const url=new URL(request.url);try{
if(url.pathname==='/admin'){url.pathname='/admin.html';return env.ASSETS.fetch(new Request(url,request));}
if(url.pathname.startsWith('/api/admin/'))return await admin(request,env,expire);
if(url.pathname==='/api/stands'&&request.method==='GET'){await expire(env.DB);const {results}=await env.DB.prepare('SELECT stand_number,status,company_name FROM stands ORDER BY id').all();return json({stands:results,total:results.length});}
if(url.pathname==='/api/reservations'&&request.method==='POST'){
if(request.headers.get('Origin')!==url.origin)return json({error:'Origen no autorizado'},403);
const b=await request.json();const fields=['company','name','email','phone'];if(fields.some(k=>typeof b[k]!=='string'||!b[k].trim()||b[k].length>250)||!Array.isArray(b.stands)||!b.stands.length||b.stands.length>108||b.stands.some(x=>typeof x!=='string'||!/^([1-9][0-9]?|[A-W])$/.test(x)))return json({error:'Datos inválidos'},400);
const ids=[...new Set(b.stands)], q=ids.map(()=>'?').join(','),folio=crypto.randomUUID();await expire(env.DB);
const db=env.DB;const result=await db.batch([
db.prepare(`INSERT INTO reservations(folio,full_name,company_name,email,phone,expires_at) SELECT ?,?,?,?,?,datetime('now','+72 hours') WHERE (SELECT COUNT(*) FROM stands WHERE stand_number IN (${q}) AND status='available')=?`).bind(folio,b.name.trim(),b.company.trim(),b.email.trim(),b.phone.trim(),...ids,ids.length),
db.prepare(`UPDATE stands SET status='reserved',company_name=?,reservation_id=(SELECT id FROM reservations WHERE folio=?),reserved_at=CURRENT_TIMESTAMP,expires_at=datetime('now','+72 hours'),updated_at=CURRENT_TIMESTAMP WHERE stand_number IN (${q}) AND status='available' AND EXISTS(SELECT 1 FROM reservations WHERE folio=?)`).bind(b.company.trim(),folio,...ids,folio),
db.prepare('INSERT INTO reservation_stands(reservation_id,stand_id) SELECT reservation_id,id FROM stands WHERE reservation_id=(SELECT id FROM reservations WHERE folio=?)').bind(folio),
db.prepare("INSERT INTO activity_log(stand_id,reservation_id,action,previous_status,new_status,reason) SELECT id,reservation_id,'reservation','available','reserved','Solicitud web' FROM stands WHERE reservation_id=(SELECT id FROM reservations WHERE folio=?)").bind(folio)]);
if(!result[0].meta.changes)return json({error:'Uno o más stands ya no están disponibles. Revisa tu selección.'},409);return json({folio},201);
}if(url.pathname.startsWith('/api/'))return json({error:'Ruta no disponible'},404);return env.ASSETS.fetch(request);
}catch(e){console.error(e);return json({error:'No se pudo completar la operación'},500)}}};
