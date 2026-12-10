import { sendEmail } from './email.js';
const TYPE = 'commercial_digest';
export async function commercialReminders(env) {
  const db = env.DB;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone:'America/Mazatlan', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', hourCycle:'h23'
  }).formatToParts(new Date()).map(p=>[p.type,p.value]));
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  // Generate one daily digest per active assignee, from 09:00 local time.
  if (Number(parts.hour) >= 9) {
    const {results} = await db.prepare(`SELECT c.id,c.next_contact_at,r.company_name,r.expires_at,u.email,
      CASE WHEN r.status='pending' AND EXISTS(SELECT 1 FROM stands s WHERE s.reservation_id=r.id AND s.status='reserved' AND s.expires_at>CURRENT_TIMESTAMP AND s.expires_at<=datetime('now','+24 hours')) THEN 1 ELSE 0 END AS expiring
      FROM crm_opportunities c JOIN reservations r ON r.id=c.reservation_id JOIN admin_users u ON u.id=c.assigned_user_id
      WHERE u.active=1 AND c.stage NOT IN ('won','lost') ORDER BY c.id`).all();
    const groups = new Map();
    for (const x of results) {
      const due = x.next_contact_at && x.next_contact_at<=today;
      if (!due && !x.expiring) continue;
      const lines=groups.get(x.email)||[];
      if(due) lines.push(`${x.company_name} (#${x.id}): ${x.next_contact_at<today?'Seguimiento atrasado':'Seguimiento de hoy'} (${x.next_contact_at})`);
      if(x.expiring) lines.push(`${x.company_name} (#${x.id}): reserva próxima a vencer`);
      groups.set(x.email,lines);
    }
    for(const [email,lines] of groups) {
      await db.prepare(`INSERT OR IGNORE INTO notifications(type,recipient,subject,message,status,scheduled_at) VALUES (?,?,?,?, 'pending',CURRENT_TIMESTAMP)`).bind(TYPE,email,`Seguimiento comercial | ${today}`,['ExpoMining Sinaloa 2027','',...lines,'','Consulta el panel: https://expominingsinaloa2027.somencreativa.com/admin'].join('\n')).run();
    }
  }
  await db.prepare(`UPDATE notifications SET status=CASE WHEN attempts>=5 THEN 'failed' ELSE 'pending' END WHERE type=? AND status='processing' AND scheduled_at<=CURRENT_TIMESTAMP`).bind(TYPE).run();
  const {results:jobs}=await db.prepare(`SELECT * FROM notifications WHERE type=? AND status='pending' AND attempts<5 AND scheduled_at<=CURRENT_TIMESTAMP ORDER BY id LIMIT 10`).bind(TYPE).all();
  for(const job of jobs) {
    const claim=await db.prepare(`UPDATE notifications SET status='processing',attempts=attempts+1,scheduled_at=datetime('now','+5 minutes') WHERE id=? AND status='pending' AND scheduled_at<=CURRENT_TIMESTAMP`).bind(job.id).run();
    if(!claim.meta.changes) continue;
    try {
      if(!await db.prepare('SELECT id FROM admin_users WHERE email=? AND active=1').bind(job.recipient).first()) {
        await db.prepare("UPDATE notifications SET status='cancelled',last_error='Usuario inactivo' WHERE id=?").bind(job.id).run(); continue;
      }
      await sendEmail(env,{to:job.recipient,subject:job.subject,text:job.message,idempotencyKey:`commercial-digest-${job.id}`});
      await db.prepare("UPDATE notifications SET status='sent',sent_at=CURRENT_TIMESTAMP,last_error=NULL WHERE id=?").bind(job.id).run();
    } catch(error) {
      await db.prepare("UPDATE notifications SET status=?,last_error=?,scheduled_at=datetime('now','+5 minutes') WHERE id=?").bind(job.attempts+1>=5?'failed':'pending',String(error.message).slice(0,500),job.id).run();
    }
  }
}
