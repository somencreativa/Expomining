import { processReceiptEmails } from "./receipt-emails.js";
import { commercialReminders } from "./commercial-reminders.js";

import { admin } from "./admin.js";

import {
  reservationNotifications,
  processNotifications
} from "./notifications.js";

const json = (data, status = 200) =>
  Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store"
    }
  });

// Liberación automática de reservas vencidas
async function expire(db) {

  await db.batch([

    db.prepare(`
      INSERT INTO activity_log (
        stand_id,
        reservation_id,
        action,
        previous_status,
        new_status,
        reason
      )
      SELECT
        id,
        reservation_id,
        'expired',
        'reserved',
        'available',
        '72 horas sin renovación'
      FROM stands
      WHERE status = 'reserved'
      AND expires_at <= CURRENT_TIMESTAMP
      AND NOT EXISTS (
        SELECT 1
        FROM crm_opportunities c
        JOIN finance_accounts f ON f.opportunity_id = c.id
        JOIN finance_payments p ON p.account_id = f.id
        WHERE c.reservation_id = stands.reservation_id
        AND (p.status = 'confirmed' OR p.confirmed_at IS NOT NULL)
      )
    `),

    db.prepare(`
      UPDATE stands
      SET
        status = 'available',
        company_name = NULL,
        reservation_id = NULL,
        reserved_at = NULL,
        expires_at = NULL,
        updated_at = CURRENT_TIMESTAMP
      WHERE status = 'reserved'
      AND expires_at <= CURRENT_TIMESTAMP
      AND NOT EXISTS (
        SELECT 1
        FROM crm_opportunities c
        JOIN finance_accounts f ON f.opportunity_id = c.id
        JOIN finance_payments p ON p.account_id = f.id
        WHERE c.reservation_id = stands.reservation_id
        AND (p.status = 'confirmed' OR p.confirmed_at IS NOT NULL)
      )
    `),

    db.prepare(`
      UPDATE reservations
      SET
        status = 'expired',
        updated_at = CURRENT_TIMESTAMP
      WHERE status = 'pending'
      AND expires_at <= CURRENT_TIMESTAMP
      AND NOT EXISTS (
        SELECT 1
        FROM crm_opportunities c
        JOIN finance_accounts f ON f.opportunity_id = c.id
        JOIN finance_payments p ON p.account_id = f.id
        WHERE c.reservation_id = reservations.id
        AND (p.status = 'confirmed' OR p.confirmed_at IS NOT NULL)
      )
      AND NOT EXISTS (
        SELECT 1
        FROM stands
        WHERE reservation_id = reservations.id
      )
    `)

  ]);

}

// Procesamiento seguro de notificaciones
async function runNotifications(env) {

  try {

    await processNotifications(env);

  } catch (error) {

    console.error(
      "Error procesando notificaciones:",
      error.message
    );

  }

}

export default {

  // Ejecución automática cada 5 minutos
  async scheduled(event, env, ctx) {

    await expire(env.DB);

    await runNotifications(env);

    try {
      await processReceiptEmails(env);
    } catch (error) {
      console.error("Comprobantes por correo:", error.message);
    }

    try { await commercialReminders(env); } catch (error) {
      console.error("Recordatorios comerciales:", error.message);
    }

  },

  async fetch(request, env, ctx) {

    const url = new URL(request.url);

    try {

      // Página principal
      if (url.pathname === "/") {

        if (
          request.method !== "GET" &&
          request.method !== "HEAD"
        ) {

          return json({
            error: "Método no permitido"
          }, 405);

        }

        const homeUrl = new URL(
          "/index.html",
          url.origin
        );

        return await env.ASSETS.fetch(
          new Request(homeUrl, request)
        );

      }

      // Panel administrativo
      if (
        url.pathname === "/admin" ||
        url.pathname === "/admin/"
      ) {

        if (
          request.method !== "GET" &&
          request.method !== "HEAD"
        ) {

          return json({
            error: "Método no permitido"
          }, 405);

        }

        const adminUrl = new URL(
          "/admin.html",
          url.origin
        );

        return await env.ASSETS.fetch(
          new Request(adminUrl, request)
        );

      }

      // API administrativa
      if (url.pathname.startsWith("/api/admin/")) {

        return await admin(
          request,
          env,
          expire
        );

      }

      // Consulta pública de stands
      if (
        url.pathname === "/api/stands" &&
        request.method === "GET"
      ) {

        await expire(env.DB);

        const { results } = await env.DB.prepare(`
          SELECT
            stand_number,
            status,
            company_name
          FROM stands
          ORDER BY id
        `).all();

        return json({
          stands: results,
          total: results.length
        });

      }

      // Registro de nuevas reservaciones
      if (
        url.pathname === "/api/reservations" &&
        request.method === "POST"
      ) {

        // Validación de origen
        if (
          request.headers.get("Origin") !== url.origin
        ) {

          return json({
            error: "Origen no autorizado"
          }, 403);

        }

        let b;

        try {

          b = await request.json();

        } catch {

          return json({
            error: "Formato de datos inválido"
          }, 400);

        }

        if (!b || typeof b !== "object") {

          return json({
            error: "Datos inválidos"
          }, 400);

        }

        const fields = [
          "company",
          "name",
          "email",
          "phone"
        ];

        const invalidFields = fields.some(k =>
          typeof b[k] !== "string" ||
          !b[k].trim() ||
          b[k].length > 250
        );

        const invalidStands =
          !Array.isArray(b.stands) ||
          !b.stands.length ||
          b.stands.length > 108 ||
          b.stands.some(x =>
            typeof x !== "string" ||
            !/^([1-9]|[1-7][0-9]|8[0-5]|[A-W])$/.test(x)
          );

        if (invalidFields || invalidStands) {

          return json({
            error: "Datos inválidos"
          }, 400);

        }

        // Validar formato básico del correo
        const email = b.email.trim();

        if (
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
        ) {

          return json({
            error: "Correo electrónico inválido"
          }, 400);

        }

        const ids = [...new Set(b.stands)];

        const q = ids.map(() => "?").join(",");

        const folio = crypto.randomUUID();

        await expire(env.DB);

        const db = env.DB;

        // Datos para las notificaciones
        const reservationData = {
          folio,
          company: b.company.trim(),
          name: b.name.trim(),
          email,
          phone: b.phone.trim(),
          stands: ids
        };

        // Registrar reserva y notificaciones
        // dentro de una misma transacción
        const result = await db.batch([

          // Crear reserva
          db.prepare(`
            INSERT INTO reservations (
              folio,
              full_name,
              company_name,
              email,
              phone,
              expires_at
            )
            SELECT
              ?, ?, ?, ?, ?,
              datetime('now', '+72 hours')
            WHERE (
              SELECT COUNT(*)
              FROM stands
              WHERE stand_number IN (${q})
              AND status = 'available'
            ) = ?
          `).bind(
            folio,
            reservationData.name,
            reservationData.company,
            reservationData.email,
            reservationData.phone,
            ...ids,
            ids.length
          ),

          // Actualizar disponibilidad
          db.prepare(`
            UPDATE stands
            SET
              status = 'reserved',
              company_name = ?,
              reservation_id = (
                SELECT id
                FROM reservations
                WHERE folio = ?
              ),
              reserved_at = CURRENT_TIMESTAMP,
              expires_at = datetime(
                'now',
                '+72 hours'
              ),
              updated_at = CURRENT_TIMESTAMP
            WHERE stand_number IN (${q})
            AND status = 'available'
            AND EXISTS (
              SELECT 1
              FROM reservations
              WHERE folio = ?
            )
          `).bind(
            reservationData.company,
            folio,
            ...ids,
            folio
          ),

          // Relacionar stands con reserva
          db.prepare(`
            INSERT INTO reservation_stands (
              reservation_id,
              stand_id
            )
            SELECT reservation_id, id
            FROM stands
            WHERE reservation_id = (
              SELECT id
              FROM reservations
              WHERE folio = ?
            )
          `).bind(folio),

          // Registrar movimiento en historial
          db.prepare(`
            INSERT INTO activity_log (
              stand_id,
              reservation_id,
              action,
              previous_status,
              new_status,
              reason
            )
            SELECT
              id,
              reservation_id,
              'reservation',
              'available',
              'reserved',
              'Solicitud web'
            FROM stands
            WHERE reservation_id = (
              SELECT id
              FROM reservations
              WHERE folio = ?
            )
          `).bind(folio),

          // Crear las cuatro notificaciones
          ...reservationNotifications(
            env,
            db,
            folio,
            reservationData
          )

        ]);

        // Verificar que la reserva fue creada
        if (!result[0].meta.changes) {

          return json({
            error: "Uno o más stands ya no están disponibles. Revisa tu selección."
          }, 409);

        }

        // Procesar correos sin retrasar
        // la respuesta al usuario
        ctx.waitUntil(
          runNotifications(env)
        );

        return json({
          folio
        }, 201);

      }

      // Rutas API inexistentes
      if (url.pathname.startsWith("/api/")) {

        return json({
          error: "Ruta no disponible"
        }, 404);

      }

      // Servir archivos estáticos
      return await env.ASSETS.fetch(request);

    } catch (error) {

      console.error(error);

      return json({
        error: "No se pudo completar la operación"
      }, 500);

    }

  }

};
