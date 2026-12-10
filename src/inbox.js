export async function inbox(req,db,user,p,reply,expire){
 if(p==='/inbox/read'&&req.method==='POST'){
  let b;try{b=await req.json()}catch{return reply({error:'JSON inválido'},400)}
  if(!Array.isArray(b?.keys)||b.keys.length<1||b.keys.length>100||b.keys.some(k=>typeof k!=='string'||k.length>150||! /^(reservation|expiry|expired|contact|mail):[0-9]+(?::[0-9T :Z.-]+)?$/.test(k)))return reply({error:'Claves inválidas'},400);
  await db.batch([...new Set(b.keys)].map(k=>db.prepare('INSERT OR IGNORE INTO admin_notification_reads(user_id,event_key) VALUES (?,?)').bind(user.id,k)));
  return reply({ok:true});
 }
 if(p!=='/inbox'||req.method!=='GET')return reply({error:'Ruta no disponible'},404);
 await expire(db);
 const day=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Mazatlan',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());
 const today=['year','month','day'].map(k=>day.find(x=>x.type===k).value).join('-');
 const sales=user.role==='sales', uid=Number(user.id);
 const [r,c,n,reads]=await db.batch([
 db.prepare(`SELECT id,company_name,status,created_at,expires_at,updated_at,EXISTS(SELECT 1 FROM stands s WHERE s.reservation_id=r.id AND s.status='reserved') AS held FROM reservations r ${sales?`WHERE EXISTS(SELECT 1 FROM crm_opportunities c WHERE c.reservation_id=r.id AND c.assigned_user_id=${uid})`:``} ORDER BY id DESC LIMIT 500`),
 db.prepare(`SELECT c.id,c.next_contact_at,r.company_name FROM crm_opportunities c JOIN reservations r ON r.id=c.reservation_id WHERE ${sales?`c.assigned_user_id=${uid} AND `:``}c.stage NOT IN ('won','lost') AND c.next_contact_at<=? ORDER BY c.next_contact_at LIMIT 500`).bind(today),
 db.prepare(`SELECT id,reservation_id,created_at,status FROM notifications WHERE status='failed' ${sales?'AND 0':''} ORDER BY id DESC LIMIT 500`),
 db.prepare('SELECT event_key FROM admin_notification_reads WHERE user_id=?').bind(user.id)]);
 const seen=new Set(reads.results.map(x=>x.event_key)),events=[];
 const add=(key,title,detail,date,target)=>events.push({key,title,detail,date,target,read:seen.has(key)});
 for(const x of r.results){
 add('reservation:'+x.id,'Nueva solicitud',x.company_name,x.created_at,'Solicitudes');
 const when=Date.parse(String(x.expires_at).replace(' ','T')+'Z');
 if(x.status==='pending'&&x.held&&when>Date.now()&&when-Date.now()<=86400000)add('expiry:'+x.id+':'+x.expires_at,'Reserva próxima a vencer',x.company_name,x.expires_at,'Solicitudes');
 if(x.status==='expired')add('expired:'+x.id,'Reserva vencida',x.company_name,x.updated_at,'Solicitudes');
 }
 for(const x of c.results)add('contact:'+x.id+':'+x.next_contact_at,x.next_contact_at<today?'Seguimiento atrasado':'Seguimiento de hoy',x.company_name,x.next_contact_at,'CRM comercial');
 for(const x of n.results)add('mail:'+x.id,'Correo con envío fallido','Notificación #'+x.id,x.created_at,'');
 events.sort((a,b)=>Number(a.read)-Number(b.read)||String(b.date).localeCompare(String(a.date)));
 return reply({events,unread:events.filter(x=>!x.read).length});
}
