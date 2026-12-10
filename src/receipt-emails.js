import { sendEmail } from "./email.js";
import { receiptPdf } from "./receipt.js";

const MAX_ATTEMPTS = 5;

function toBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

export async function processReceiptEmails(env) {
  const db = env.DB;
  await db.prepare(`
    UPDATE finance_receipt_emails
    SET status = CASE WHEN attempts >= ? THEN 'failed' ELSE 'pending' END
    WHERE status = 'processing' AND scheduled_at <= CURRENT_TIMESTAMP
  `).bind(MAX_ATTEMPTS).run();

  const { results } = await db.prepare(`
    SELECT * FROM finance_receipt_emails
    WHERE status = 'pending' AND attempts < ?
    AND scheduled_at <= CURRENT_TIMESTAMP ORDER BY id LIMIT 5
  `).bind(MAX_ATTEMPTS).all();

  for (const job of results) {
    const attempts = job.attempts + 1;
    const claim = await db.prepare(`
      UPDATE finance_receipt_emails SET status = 'processing',
      attempts = attempts + 1, scheduled_at = datetime('now', '+10 minutes')
      WHERE id = ? AND status = 'pending' AND attempts = ?
      AND scheduled_at <= CURRENT_TIMESTAMP
    `).bind(job.id, job.attempts).run();
    if (!claim.meta.changes) continue;

    try {
      const payment = await db.prepare(`
        SELECT p.id,p.amount,p.payment_date,p.payment_method,p.payment_reference,
        p.status,f.contracted_amount,r.company_name,r.full_name,u.email AS validator,
        (SELECT GROUP_CONCAT(s.stand_number, ', ') FROM reservation_stands rs
         JOIN stands s ON s.id=rs.stand_id WHERE rs.reservation_id=r.id) AS stands,
        COALESCE((SELECT SUM(amount) FROM finance_payments
         WHERE account_id=f.id AND status='confirmed'),0) AS paid
        FROM finance_payments p JOIN finance_accounts f ON f.id=p.account_id
        JOIN crm_opportunities c ON c.id=f.opportunity_id
        JOIN reservations r ON r.id=c.reservation_id
        LEFT JOIN admin_users u ON u.id=p.confirmed_by WHERE p.id=?
      `).bind(job.payment_id).first();

      if (!payment || payment.status !== "confirmed") {
        await db.prepare(`
          UPDATE finance_receipt_emails SET status='cancelled',
          last_error='Pago no confirmado o inexistente'
          WHERE id=? AND status='processing' AND attempts=?
        `).bind(job.id, attempts).run();
        continue;
      }

      const pdf = receiptPdf(payment);
      const amount = new Intl.NumberFormat("es-MX", {
        style: "currency", currency: "MXN"
      }).format(payment.amount / 100);
      const folio = "EXPO-2027-" + String(payment.id).padStart(6, "0");
      const result = await sendEmail(env, {
        to: job.recipient,
        subject: `Comprobante de pago ${folio} | ExpoMining`,
        text: [
          `Hola, ${payment.full_name}.`, "",
          "Hemos confirmado la recepción de tu pago",
          "correspondiente a ExpoMining Sinaloa 2027.", "",
          `Empresa: ${payment.company_name}`,
          `Stands: ${payment.stands || "Sin información"}`,
          `Importe recibido: ${amount} MXN`,
          `Comprobante: ${folio}`, "",
          "Adjuntamos tu comprobante de pago en PDF.", "",
          "Gracias por formar parte de ExpoMining Sinaloa 2027.", "",
          "Atentamente,", "Equipo ExpoMining Sinaloa 2027", "",
          "Este correo fue generado automáticamente.",
          "El comprobante no sustituye un CFDI.", "",
          "Sistema desarrollado por SOMEN Agencia Creativa."
        ].join("\n"),
        attachments: [{ filename: `${folio}.pdf`, content: toBase64(pdf) }],
        idempotencyKey: `finance-receipt-${job.id}`
      });
      if (!result?.id) throw new Error("Resend no devolvió un identificador");
      await db.prepare(`
        UPDATE finance_receipt_emails SET status='sent', provider_message_id=?,
        sent_at=CURRENT_TIMESTAMP,last_error=NULL
        WHERE id=? AND status='processing' AND attempts=?
      `).bind(result.id, job.id, attempts).run();
    } catch (error) {
      await db.prepare(`
        UPDATE finance_receipt_emails SET status=?,last_error=?,
        scheduled_at=datetime('now','+5 minutes')
        WHERE id=? AND status='processing' AND attempts=?
      `).bind(attempts >= MAX_ATTEMPTS ? "failed" : "pending",
        String(error.message).slice(0,500),job.id,attempts).run();
    }
  }
}
