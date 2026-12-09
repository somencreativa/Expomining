
import {
  sendEmail,
  sendReservationConfirmation,
  sendSalesNotification
} from "./email.js";

const MAX_ATTEMPTS = 5;

// Preparar notificaciones dentro de la transacción
// de registro de una nueva reserva.
export function reservationNotifications(
  env,
  db,
  folio,
  data
) {

  const message = JSON.stringify(data);

  const prepare = (type, recipient, subject, date) =>
    db.prepare(`
      INSERT INTO notifications (
        reservation_id,
        type,
        recipient,
        subject,
        message,
        status,
        scheduled_at
      )
      SELECT
        id, ?, ?, ?, ?, 'pending', ${date}
      FROM reservations
      WHERE folio = ?
    `).bind(
      type,
      recipient,
      subject,
      message,
      folio
    );

  return [

    // Confirmación inmediata al expositor
    prepare(
      "reservation_confirmation",
      data.email,
      "Confirmación de reserva | ExpoMining",
      "CURRENT_TIMESTAMP"
    ),

    // Aviso inmediato al equipo comercial
    prepare(
      "sales_notification",
      env.SALES_EMAIL || "",
      "Nueva reserva de stands | ExpoMining",
      "CURRENT_TIMESTAMP"
    ),

    // Recordatorio 24 horas antes del vencimiento
    prepare(
      "reservation_reminder",
      data.email,
      "Tu reserva está próxima a vencer",
      "datetime(expires_at, '-24 hours')"
    ),

    // Aviso al equipo comercial al vencer
    prepare(
      "reservation_expired",
      env.SALES_EMAIL || "",
      "Reserva vencida | ExpoMining",
      "expires_at"
    )

  ];
}

// Procesar notificaciones pendientes
export async function processNotifications(env) {

  const db = env.DB;

  // Recuperar procesos interrumpidos
  await db.prepare(`
    UPDATE notifications
    SET status = CASE
      WHEN attempts >= ? THEN 'failed'
      ELSE 'pending'
    END
    WHERE status = 'processing'
    AND scheduled_at <= CURRENT_TIMESTAMP
    AND type IN (
      'reservation_confirmation',
      'sales_notification',
      'reservation_reminder',
      'reservation_expired'
    )
  `).bind(MAX_ATTEMPTS).run();

  const { results } = await db.prepare(`
    SELECT *
    FROM notifications
    WHERE status = 'pending'
    AND attempts < ?
    AND scheduled_at <= CURRENT_TIMESTAMP
    AND type IN (
      'reservation_confirmation',
      'sales_notification',
      'reservation_reminder',
      'reservation_expired'
    )
    ORDER BY scheduled_at, id
    LIMIT 10
  `).bind(MAX_ATTEMPTS).all();

  for (const notification of results) {

    // Evitar que dos procesos reclamen el mismo envío
    const claim = await db.prepare(`
      UPDATE notifications
      SET
        status = 'processing',
        attempts = attempts + 1,
        scheduled_at = datetime('now', '+5 minutes')
      WHERE id = ?
      AND status = 'pending'
      AND scheduled_at <= CURRENT_TIMESTAMP
    `).bind(notification.id).run();

    if (!claim.meta.changes) {
      continue;
    }

    try {

      const reservation = await db.prepare(`
        SELECT *
        FROM reservations
        WHERE id = ?
      `).bind(
        notification.reservation_id
      ).first();

      if (!reservation) {
        await cancelNotification(
          db,
          notification.id,
          "Reserva inexistente"
        );
        continue;
      }

      const data = JSON.parse(notification.message);

      data.folio = reservation.folio;

      // Las fechas de SQLite están almacenadas en UTC
      data.expiresAt =
        reservation.expires_at.replace(" ", "T") + "Z";

      // Consultar stands que siguen reservados
      const { results: activeStands } =
        await db.prepare(`
          SELECT stand_number
          FROM stands
          WHERE reservation_id = ?
          AND status = 'reserved'
          AND expires_at > CURRENT_TIMESTAMP
          ORDER BY id
        `).bind(reservation.id).all();

      const activeNumbers = activeStands.map(
        stand => stand.stand_number
      );

      const mailEnv = {
        RESEND_API_KEY: env.RESEND_API_KEY,
        EMAIL_FROM: env.EMAIL_FROM,
        EMAIL_FROM_NAME: env.EMAIL_FROM_NAME,
        SALES_EMAIL: env.SALES_EMAIL
      };

      if (
        notification.type ===
        "reservation_confirmation"
      ) {

        if (
          reservation.status !== "pending" ||
          !activeNumbers.length
        ) {
          await cancelNotification(
            db,
            notification.id,
            "La reserva ya no está activa"
          );
          continue;
        }

        await sendReservationConfirmation(
          mailEnv,
          data
        );

      } else if (
        notification.type === "sales_notification"
      ) {

        await sendSalesNotification(
          mailEnv,
          data
        );

      } else if (
        notification.type === "reservation_reminder"
      ) {

        if (
          reservation.status !== "pending" ||
          !activeNumbers.length
        ) {
          await cancelNotification(
            db,
            notification.id,
            "La reserva ya no está activa"
          );
          continue;
        }

        const remaining =
          new Date(data.expiresAt).getTime() -
          Date.now();

        // Si se renovó la reserva, reprogramar aviso
        if (remaining > 24 * 60 * 60 * 1000) {

          await db.prepare(`
            UPDATE notifications
            SET
              status = 'pending',
              attempts = attempts - 1,
              scheduled_at = datetime(?, '-24 hours')
            WHERE id = ?
          `).bind(
            reservation.expires_at,
            notification.id
          ).run();

          continue;
        }

        await sendEmail(mailEnv, {
          to: notification.recipient,
          subject: notification.subject,
          text: [
            `Hola ${data.name}.`,
            "",
            "Tu reserva de ExpoMining Sinaloa 2027",
            "está próxima a vencer.",
            "",
            `Empresa: ${data.company}`,
            `Stands: ${activeNumbers.join(", ")}`,
            `Folio: ${data.folio}`,
            "",
            "Contacta a nuestro equipo comercial",
            "para continuar con tu contratación.",
            "",
            `Contacto: ${env.SALES_EMAIL}`
          ].join("\n"),
          idempotencyKey:
            `reservation-reminder-${data.folio}`
        });

      } else if (
        notification.type === "reservation_expired"
      ) {

        if (reservation.status === "pending" &&
            activeNumbers.length) {

          await db.prepare(`
            UPDATE notifications
            SET
              status = 'pending',
              attempts = attempts - 1,
              scheduled_at = datetime(
                MAX(?, datetime('now', '+5 minutes'))
              )
            WHERE id = ?
          `).bind(
            reservation.expires_at,
            notification.id
          ).run();

          continue;
        }

        if (reservation.status !== "expired") {

          await cancelNotification(
            db,
            notification.id,
            "La reserva no tiene estado vencido"
          );

          continue;
        }

        await sendEmail(mailEnv, {
          to: env.SALES_EMAIL,
          subject: notification.subject,
          text: [
            "Una reserva de ExpoMining ha vencido.",
            "",
            `Empresa: ${data.company}`,
            `Contacto: ${data.name}`,
            `Correo: ${data.email}`,
            `Teléfono: ${data.phone}`,
            `Stands solicitados: ${data.stands.join(", ")}`,
            `Folio: ${data.folio}`,
            "",
            "Consulta la disponibilidad actual",
            "en el panel administrativo.",
            "",
            "https://expominingsinaloa2027.somencreativa.com/admin"
          ].join("\n"),
          idempotencyKey:
            `reservation-expired-${data.folio}`
        });

      }

      // Registrar envío aceptado por Resend
      await db.prepare(`
        UPDATE notifications
        SET
          status = 'sent',
          sent_at = CURRENT_TIMESTAMP,
          last_error = NULL
        WHERE id = ?
      `).bind(notification.id).run();

    } catch (error) {

      const attempts = notification.attempts + 1;

      await db.prepare(`
        UPDATE notifications
        SET
          status = ?,
          last_error = ?,
          scheduled_at = datetime('now', '+5 minutes')
        WHERE id = ?
      `).bind(
        attempts >= MAX_ATTEMPTS
          ? "failed"
          : "pending",
        String(error.message).slice(0, 500),
        notification.id
      ).run();

    }

  }

}

// Cancelar notificaciones que ya no aplican
async function cancelNotification(db, id, reason) {

  await db.prepare(`
    UPDATE notifications
    SET
      status = 'cancelled',
      last_error = ?
    WHERE id = ?
  `).bind(reason, id).run();

}
