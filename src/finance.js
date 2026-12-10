import {receiptPdf} from "./receipt.js";
// Sincronización únicamente cuando todos los stands originales siguen asignados.
const owned = `EXISTS (SELECT 1 FROM reservation_stands rs WHERE rs.reservation_id=c.reservation_id)
 AND NOT EXISTS (SELECT 1 FROM reservation_stands rs LEFT JOIN stands s ON s.id=rs.stand_id
 WHERE rs.reservation_id=c.reservation_id AND (s.id IS NULL OR s.reservation_id IS NOT c.reservation_id OR s.status NOT IN ('reserved','occupied')))
 AND NOT EXISTS (SELECT 1 FROM stands s WHERE s.reservation_id=c.reservation_id AND NOT EXISTS (SELECT 1 FROM reservation_stands rs WHERE rs.reservation_id=c.reservation_id AND rs.stand_id=s.id))`;
function syncStatements(db, selector, args, user) {
  const scope = `SELECT c.id AS cid,c.reservation_id AS rid,
    CASE WHEN f.contracted_amount>0 AND COALESCE((SELECT SUM(amount) FROM finance_payments WHERE account_id=f.id AND status='confirmed'),0)>=f.contracted_amount THEN 1 ELSE 0 END AS full
    FROM finance_accounts f JOIN crm_opportunities c ON c.id=f.opportunity_id JOIN reservations r ON r.id=c.reservation_id
    WHERE (${selector}) AND ${owned} AND r.status IN ('pending','partial','confirmed')
    AND EXISTS (SELECT 1 FROM finance_payments p WHERE p.account_id=f.id AND (p.status='confirmed' OR p.confirmed_at IS NOT NULL))`;
  return [
    db.prepare(`WITH x AS (${scope}) INSERT INTO activity_log(stand_id,reservation_id,action,previous_status,new_status,performed_by,reason)
      SELECT s.id,s.reservation_id,'finance_sync',s.status,CASE WHEN x.full=1 THEN 'occupied' ELSE 'reserved' END,?,'Sincronización financiera' FROM stands s JOIN x ON x.rid=s.reservation_id WHERE s.status<>CASE WHEN x.full=1 THEN 'occupied' ELSE 'reserved' END OR s.expires_at IS NOT NULL`).bind(...args,user.email),
    db.prepare(`WITH x AS (${scope}) UPDATE stands SET status=CASE WHEN (SELECT full FROM x WHERE rid=stands.reservation_id)=1 THEN 'occupied' ELSE 'reserved' END,expires_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE reservation_id IN (SELECT rid FROM x)`).bind(...args),
    db.prepare(`WITH x AS (${scope}) UPDATE reservations SET status=CASE WHEN (SELECT full FROM x WHERE rid=reservations.id)=1 THEN 'confirmed' ELSE 'pending' END,updated_at=CURRENT_TIMESTAMP WHERE id IN (SELECT rid FROM x)`).bind(...args),
    db.prepare(`WITH x AS (${scope}) INSERT INTO crm_activities(opportunity_id,user_id,activity_type,description,previous_stage,new_stage) SELECT c.id,?,'finance_sync','Sincronización financiera',c.stage,CASE WHEN x.full=1 THEN 'won' ELSE 'pending_payment' END FROM crm_opportunities c JOIN x ON x.cid=c.id WHERE c.stage<>CASE WHEN x.full=1 THEN 'won' ELSE 'pending_payment' END`).bind(...args,user.id),
    db.prepare(`WITH x AS (${scope}) UPDATE crm_opportunities SET stage=CASE WHEN (SELECT full FROM x WHERE cid=crm_opportunities.id)=1 THEN 'won' ELSE 'pending_payment' END,updated_at=CURRENT_TIMESTAMP WHERE id IN (SELECT cid FROM x)`).bind(...args)
  ];
}


const validId = n => Number.isSafeInteger(n) && n > 0;

const validAmount = n =>
  Number.isSafeInteger(n) && n >= 0 && n <= 100000000000000;

const validDate = s =>
  typeof s === 'string' &&
  /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  Number.isFinite(Date.parse(s)) &&
  new Date(s).toISOString().slice(0, 10) === s;

export async function finance(req, db, user, p, reply) {

  const m = req.method;

  if (!['admin', 'director', 'sales'].includes(user.role)) {
    return reply({error: 'Sin permiso'}, 403);
  }

  // CONSULTAR FINANZAS

  if (p === '/finance' && m === 'GET') {

    const scope = user.role === 'sales'
      ? 'WHERE c.assigned_user_id = ?'
      : '';

    const args = user.role === 'sales' ? [user.id] : [];

    const accounts = await db.prepare(`
      SELECT
        c.id AS opportunity_id,
        c.stage,
        c.assigned_user_id,
        r.company_name,
        r.folio,
        f.id AS account_id,
        f.contracted_amount,
        f.due_date,
        f.notes,
        COALESCE((
          SELECT SUM(amount)
          FROM finance_payments
          WHERE account_id = f.id
          AND status = 'confirmed'
        ), 0) AS paid_amount,
        COALESCE((
          SELECT SUM(amount)
          FROM finance_payments
          WHERE account_id = f.id
          AND status = 'pending'
        ), 0) AS pending_validation
      FROM crm_opportunities c
      JOIN reservations r ON r.id = c.reservation_id
      LEFT JOIN finance_accounts f
        ON f.opportunity_id = c.id
      ${scope}
      ORDER BY c.id DESC
    `).bind(...args).all();

    const rows = accounts.results.map(a => ({
      ...a,
      balance: a.account_id
        ? a.contracted_amount - a.paid_amount
        : null
    }));

    return reply({accounts: rows});
  }

  // HISTORIAL DE PAGOS

  if (p === '/finance/payments' && m === 'GET') {

    const id = Number(
      new URL(req.url).searchParams.get('account_id')
    );

    if (!validId(id)) {
      return reply({error: 'Cuenta inválida'}, 400);
    }

    const account = await db.prepare(`
      SELECT f.id, c.assigned_user_id
      FROM finance_accounts f
      JOIN crm_opportunities c
        ON c.id = f.opportunity_id
      WHERE f.id = ?
    `).bind(id).first();

    if (!account) {
      return reply({error: 'Cuenta inexistente'}, 404);
    }

    if (
      user.role === 'sales' &&
      account.assigned_user_id !== user.id
    ) {
      return reply({error: 'Sin permiso'}, 403);
    }

    const fields = user.role === 'sales'
      ? 'p.id,p.amount,p.payment_date,p.status'
      : 'p.*';

    const payments = await db.prepare(`
      SELECT ${fields}
      FROM finance_payments p
      JOIN finance_accounts f ON f.id = p.account_id
      JOIN crm_opportunities c ON c.id = f.opportunity_id
      WHERE p.account_id = ?
      AND (? <> 'sales' OR c.assigned_user_id = ?)
      ORDER BY p.id DESC
    `).bind(id, user.role, user.id).all();

    const emails = await db.prepare(`
      SELECT e.id,e.payment_id,e.status,e.attempts,e.sent_at,e.created_at
      ${user.role === 'sales' ? '' : ',e.recipient,e.last_error'}
      FROM finance_receipt_emails e JOIN finance_payments p ON p.id=e.payment_id
      JOIN finance_accounts f ON f.id=p.account_id JOIN crm_opportunities c ON c.id=f.opportunity_id
      WHERE p.account_id=? AND (?<>'sales' OR c.assigned_user_id=?)
      ORDER BY e.id DESC
    `).bind(id,user.role,user.id).all();
    return reply({payments: payments.results.map(p=>({...p,receipt_emails:emails.results.filter(e=>e.payment_id===p.id)}))});
  }

  if (p === '/finance/receipt' && m === 'GET') {
    const id=Number(new URL(req.url).searchParams.get('id'));
    if(!validId(id)) return reply({error:'Pago inválido'},400);
    const d=await db.prepare(`SELECT p.id,p.amount,p.payment_date,p.payment_method,p.payment_reference,p.status,f.contracted_amount,r.company_name,c.assigned_user_id,u.email AS validator,
      (SELECT GROUP_CONCAT(s.stand_number, ', ') FROM reservation_stands rs JOIN stands s ON s.id=rs.stand_id WHERE rs.reservation_id=r.id) AS stands,
      COALESCE((SELECT SUM(amount) FROM finance_payments WHERE account_id=f.id AND status='confirmed'),0) AS paid
      FROM finance_payments p JOIN finance_accounts f ON f.id=p.account_id JOIN crm_opportunities c ON c.id=f.opportunity_id JOIN reservations r ON r.id=c.reservation_id LEFT JOIN admin_users u ON u.id=p.confirmed_by WHERE p.id=? AND (?<>'sales' OR c.assigned_user_id=?)`).bind(id,user.role,user.id).first();
    if(!d) return reply({error:'Pago no disponible'},404);
    if(d.status!=='confirmed') return reply({error:'Pago no confirmado'},409);
    if(user.role==='sales'){delete d.payment_method;delete d.payment_reference;delete d.validator;}
    return new Response(receiptPdf(d),{headers:{'Content-Type':'application/pdf','Content-Disposition':`attachment; filename="EXPO-2027-${id}.pdf"`,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}});
  }

  // SOLO SUPERADMINISTRADOR PUEDE MODIFICAR

  if (user.role !== 'admin') {
    return reply({error: 'Sin permiso financiero'}, 403);
  }

  if (m !== 'POST') {
    return reply({error: 'Ruta no disponible'}, 404);
  }

  let b;

  try {
    b = await req.json();
  } catch {
    return reply({error: 'JSON inválido'}, 400);
  }

  if (!b || typeof b !== 'object') {
    return reply({error: 'Datos inválidos'}, 400);
  }

  if (p === '/finance/receipt/resend') {
    if (!validId(b.id)) return reply({error:'Pago inválido'},400);
    const result=await db.prepare(`
      INSERT INTO finance_receipt_emails(payment_id,recipient)
      SELECT p.id,r.email FROM finance_payments p
      JOIN finance_accounts f ON f.id=p.account_id
      JOIN crm_opportunities c ON c.id=f.opportunity_id
      JOIN reservations r ON r.id=c.reservation_id
      WHERE p.id=? AND p.status='confirmed' AND trim(r.email)<>''
      AND NOT EXISTS (SELECT 1 FROM finance_receipt_emails e WHERE e.payment_id=p.id AND e.status IN ('pending','processing'))
      ON CONFLICT DO NOTHING
    `).bind(b.id).run();
    return result.meta.changes ? reply({ok:true},201) : reply({error:'Pago no confirmado, correo inexistente o envío ya en cola'},409);
  }

  // CREAR O ACTUALIZAR CUENTA FINANCIERA

  if (p === '/finance/account') {

    if (
      !validId(b.opportunity_id) ||
      !validAmount(b.contracted_amount) ||
      !(b.due_date == null || validDate(b.due_date))
    ) {
      return reply({error: 'Datos inválidos'}, 400);
    }

    const opportunity = await db.prepare(`
      SELECT id FROM crm_opportunities WHERE id = ?
    `).bind(b.opportunity_id).first();

    if (!opportunity) {
      return reply({error: 'Prospecto inexistente'}, 404);
    }

    const result = await db.prepare(`
      INSERT INTO finance_accounts (
        opportunity_id,
        contracted_amount,
        due_date,
        notes
      )
      VALUES (?, ?, ?, ?)
      ON CONFLICT(opportunity_id) DO UPDATE SET
        contracted_amount = excluded.contracted_amount,
        due_date = excluded.due_date,
        notes = excluded.notes,
        updated_at = CURRENT_TIMESTAMP
      WHERE (excluded.contracted_amount = finance_accounts.contracted_amount OR NOT EXISTS (SELECT 1 FROM finance_payments WHERE account_id=finance_accounts.id AND (status='confirmed' OR confirmed_at IS NOT NULL)))
      AND excluded.contracted_amount >= COALESCE((
        SELECT SUM(amount)
        FROM finance_payments
        WHERE account_id = finance_accounts.id
        AND status IN ('confirmed','pending')
      ), 0)
    `).bind(
      b.opportunity_id,
      b.contracted_amount,
      b.due_date || null,
      String(b.notes || '').slice(0, 4000)
    ).run();

    return result.meta.changes
      ? reply({ok: true})
      : reply({
          error: 'Importe incompatible con pagos registrados o previamente confirmados'
        }, 409);
  }

  // Conciliación explícita de cuentas anteriores (solo administrador).
  if (p === '/finance/sync') {
    if (!validId(b.account_id)) return reply({error:'Cuenta inválida'},400);
    const results=await db.batch(syncStatements(db,'f.id=?',[b.account_id],user));
    return results[4].meta.changes ? reply({ok:true}) : reply({error:'Cuenta sin pagos confirmados o conflicto de asignación'},409);
  }

  // REGISTRAR PAGO

  if (p === '/finance/payment') {

    if (
      !validId(b.account_id) ||
      !validAmount(b.amount) ||
      b.amount === 0 ||
      !validDate(b.payment_date) ||
      !['transfer','cash','card','other']
        .includes(b.payment_method)
    ) {
      return reply({error: 'Datos de pago inválidos'}, 400);
    }

    const result = await db.prepare(`
      INSERT INTO finance_payments (
        account_id,
        amount,
        payment_method,
        payment_reference,
        payment_date,
        status,
        notes,
        created_by
      )
      SELECT
        f.id, ?, ?, ?, ?, 'pending', ?, ?
      FROM finance_accounts f
      WHERE f.id = ?
      AND f.contracted_amount >= ? + COALESCE((
        SELECT SUM(amount)
        FROM finance_payments
        WHERE account_id = f.id
        AND status IN ('pending','confirmed')
      ), 0)
    `).bind(
      b.amount,
      b.payment_method,
      String(b.payment_reference || '').slice(0, 250),
      b.payment_date,
      String(b.notes || '').slice(0, 2000),
      user.id,
      b.account_id,
      b.amount
    ).run();

    return result.meta.changes
      ? reply({ok: true}, 201)
      : reply({
          error: 'Cuenta inexistente o importe superior al saldo disponible'
        }, 409);
  }

  // CONFIRMAR PAGO

  if (p === '/finance/confirm') {

    if (!validId(b.id)) {
      return reply({error: 'Pago inválido'}, 400);
    }

    const results = await db.batch([
      db.prepare(`UPDATE finance_payments SET status='confirmed',confirmed_by=?,confirmed_at=CURRENT_TIMESTAMP
        WHERE id=? AND status='pending' AND EXISTS (
          SELECT 1 FROM finance_accounts f JOIN crm_opportunities c ON c.id=f.opportunity_id JOIN reservations r ON r.id=c.reservation_id
          WHERE f.id=finance_payments.account_id AND r.status IN ('pending','partial','confirmed') AND ${owned}
        )`).bind(user.id,b.id),
      db.prepare(`INSERT INTO finance_receipt_emails(payment_id,recipient)
        SELECT p.id,r.email FROM finance_payments p
        JOIN finance_accounts f ON f.id=p.account_id
        JOIN crm_opportunities c ON c.id=f.opportunity_id
        JOIN reservations r ON r.id=c.reservation_id
        WHERE p.id=? AND p.status='confirmed' AND changes()=1
        AND NOT EXISTS (SELECT 1 FROM finance_receipt_emails e WHERE e.payment_id=p.id)`).bind(b.id),
      ...syncStatements(db, "f.id=(SELECT account_id FROM finance_payments WHERE id=? AND status='confirmed')", [b.id], user)
    ]);
    return results[0].meta.changes ? reply({ok:true}) : reply({error:'Pago no pendiente o conflicto de asignación de stands'},409);
  }

  // CANCELAR PAGO SIN ELIMINAR HISTORIAL

  if (p === '/finance/cancel') {

    const reason = String(b.reason || '').trim();

    if (
      !validId(b.id) ||
      !reason ||
      reason.length > 1000
    ) {
      return reply({error: 'Indica el motivo de cancelación'}, 400);
    }

    const results = await db.batch([
      db.prepare(`UPDATE finance_payments SET status='cancelled',cancelled_by=?,cancelled_at=CURRENT_TIMESTAMP,cancellation_reason=? WHERE id=? AND status IN ('pending','confirmed')`).bind(user.id,reason,b.id),
      ...syncStatements(db, "f.id=(SELECT account_id FROM finance_payments WHERE id=? AND status='cancelled' AND confirmed_at IS NOT NULL)", [b.id], user)
    ]);
    return results[0].meta.changes ? reply({ok:true}) : reply({error:'El pago no puede cancelarse'},409);
  }

  return reply({error: 'Ruta financiera no disponible'}, 404);
}
