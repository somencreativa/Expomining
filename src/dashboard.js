// Indicadores de solo lectura; importes en centavos MXN.
export async function dashboard(req, db, user, reply, expire) {
  if (req.method !== 'GET') return reply({error:'Método no permitido'},405);
  if (!['admin','director','sales'].includes(user.role)) return reply({error:'Sin permiso'},403);
  await expire(db);
  const scope = user.role === 'sales' ? ' WHERE c.assigned_user_id = ?' : '';
  const scoped = sql => {
    const q = db.prepare(sql + scope);
    return user.role === 'sales' ? q.bind(user.id) : q;
  };
  const [stands, crm, finance] = await db.batch([
    db.prepare('SELECT status, COUNT(*) AS total FROM stands GROUP BY status'),
    db.prepare('SELECT c.stage, COUNT(*) AS total FROM crm_opportunities c' + scope + ' GROUP BY c.stage').bind(...(user.role === 'sales' ? [user.id] : [])),
    scoped(`SELECT COALESCE(SUM(f.contracted_amount),0) AS contracted,
      COALESCE(SUM(COALESCE(p.confirmed,0)),0) AS confirmed,
      COALESCE(SUM(COALESCE(p.pending,0)),0) AS pending,
      COALESCE(SUM(MAX(f.contracted_amount-COALESCE(p.confirmed,0),0)),0) AS balance
      FROM finance_accounts f JOIN crm_opportunities c ON c.id=f.opportunity_id
      LEFT JOIN (SELECT account_id,
        SUM(CASE WHEN status='confirmed' THEN amount ELSE 0 END) AS confirmed,
        SUM(CASE WHEN status='pending' THEN amount ELSE 0 END) AS pending
        FROM finance_payments GROUP BY account_id) p ON p.account_id=f.id`)
  ]);
  const filter = user.role === 'sales' ? ' AND c.assigned_user_id = ?' : '';
  const query = (sql, tail) => {
    const q=db.prepare(sql+filter+tail);
    return user.role==='sales'?q.bind(user.id):q;
  };
  const joins = ' FROM finance_payments p JOIN finance_accounts f ON f.id=p.account_id JOIN crm_opportunities c ON c.id=f.opportunity_id JOIN reservations r ON r.id=c.reservation_id WHERE p.status=\'confirmed\'';
  const [companies, history, sellers] = await db.batch([
    query('SELECT r.company_name AS company, SUM(p.amount) AS amount'+joins,' GROUP BY r.company_name ORDER BY amount DESC LIMIT 10'),
    query('SELECT substr(p.payment_date,1,10) AS day, SUM(p.amount) AS amount'+joins,' GROUP BY day ORDER BY day DESC LIMIT 30'),
    query("SELECT COALESCE(u.email,'Sin asignar') AS seller, COUNT(*) AS won FROM crm_opportunities c LEFT JOIN admin_users u ON u.id=c.assigned_user_id WHERE c.stage='won'",' GROUP BY c.assigned_user_id,u.email ORDER BY won DESC LIMIT 10')
  ]);
  return reply({companies:companies.results,history:history.results,sellers:sellers.results,scope:user.role==='sales'?'assigned':'global',stands:stands.results,crm:crm.results,finance:finance.results[0],currency:'MXN',amount_unit:'centavos'});
}
