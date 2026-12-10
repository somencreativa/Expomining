const stages=['new','contacted','negotiation','pending_payment','won','lost'];
export async function crm(req,db,user,p,reply){
 const scope=user.role==='sales'?' WHERE c.assigned_user_id='+Number(user.id):'';
 if(p==='/crm' && req.method==='GET'){
 const [o,u,a]=await db.batch([
 db.prepare(`SELECT c.*,r.company_name,r.full_name,r.email,r.phone,r.status AS reservation_status,r.folio,(SELECT group_concat(s.stand_number) FROM reservation_stands rs JOIN stands s ON s.id=rs.stand_id WHERE rs.reservation_id=r.id) AS stands FROM crm_opportunities c JOIN reservations r ON r.id=c.reservation_id ${scope} ORDER BY c.id DESC`),
 db.prepare('SELECT id,email FROM admin_users WHERE active=1 '+(user.role==='sales'?'AND id='+Number(user.id):'')+' ORDER BY email'),
 db.prepare('SELECT a.*,u.email AS author FROM crm_activities a JOIN crm_opportunities c ON c.id=a.opportunity_id LEFT JOIN admin_users u ON u.id=a.user_id'+scope+' ORDER BY a.id DESC')]);
 return reply({opportunities:o.results,users:u.results,activities:a.results});
 }
 if(p==='/crm/update' && req.method==='POST'){
 if(!['admin','sales'].includes(user.role))return reply({error:'Sin permiso'},403);
 let b;try{b=await req.json()}catch{return reply({error:'JSON inválido'},400)}
 if(!b||!Number.isSafeInteger(b.id)||!stages.includes(b.stage)||typeof b.estimated_value!=='number'||!Number.isFinite(b.estimated_value)||b.estimated_value<0||b.estimated_value>1e12||!(b.assigned_user_id===null||Number.isSafeInteger(b.assigned_user_id))||typeof b.note!=='string'||b.note.length>4000||typeof b.lost_reason!=='string'||b.lost_reason.length>1000||!(b.next_contact_at===null||typeof b.next_contact_at==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(b.next_contact_at)&&Number.isFinite(Date.parse(b.next_contact_at))))return reply({error:'Datos inválidos'},400);
 if(b.stage==='lost'&&!b.lost_reason.trim())return reply({error:'Indica el motivo de pérdida'},400);
 if(b.assigned_user_id!==null&&!await db.prepare('SELECT id FROM admin_users WHERE id=? AND active=1').bind(b.assigned_user_id).first())return reply({error:'Responsable inválido'},400);
 const old=await db.prepare('SELECT * FROM crm_opportunities WHERE id=?').bind(b.id).first();if(!old)return reply({error:'Oportunidad inexistente'},404);
 if(user.role==='sales'&&(old.assigned_user_id!==user.id||b.assigned_user_id!==user.id||b.stage==='won'||old.stage==='won'))return reply({error:'Sin permiso'},403);
 const guard=user.role==='sales'?" AND stage <> 'won' AND assigned_user_id="+Number(user.id):'';
 const note=b.note.trim();
 const result=await db.batch([
 db.prepare(`INSERT INTO crm_activities(opportunity_id,user_id,activity_type,description,previous_stage,new_stage) SELECT id,?,'update',?,stage,? FROM crm_opportunities WHERE id=?${guard}`).bind(user.id, note||'Actualización de datos comerciales',b.stage,b.id),
 db.prepare(`UPDATE crm_opportunities SET stage=?,assigned_user_id=?,estimated_value=?,next_contact_at=?,lost_reason=?,last_contact_at=CASE WHEN ?<>'' THEN CURRENT_TIMESTAMP ELSE last_contact_at END,updated_at=CURRENT_TIMESTAMP WHERE id=?${guard}`).bind(b.stage,b.assigned_user_id,b.estimated_value,b.next_contact_at,b.stage==='lost'?b.lost_reason.trim():null,note,b.id)]);
 return result[1].meta.changes ? reply({ok:true}) : reply({error:"La oportunidad cambió; actualiza"},409);
 }
 return reply({error:'Ruta CRM no disponible'},404);
}
