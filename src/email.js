
const SITE_URL =
  "https://expominingsinaloa2027.somencreativa.com";

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDate(value) {
  return new Intl.DateTimeFormat("es-MX", {
    dateStyle: "long",
    timeStyle: "short",
    timeZone: "America/Mazatlan"
  }).format(new Date(value));
}

// Plantilla general de correo
function template(title, content) {
  return `
<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport"
        content="width=device-width, initial-scale=1.0">
</head>
<body style="margin:0;padding:24px;background:#eeeeee;
font-family:Arial,Helvetica,sans-serif;color:#222222;">

  <div style="max-width:600px;margin:auto;
  background:#ffffff;border-radius:12px;overflow:hidden;">

    <div style="background:#111111;padding:32px;
    text-align:center;border-bottom:4px solid #d88b29;">

      <div style="color:#ffffff;font-size:30px;
      font-weight:bold;letter-spacing:2px;">
        EXPO<span style="color:#d88b29;">MINING</span>
      </div>

      <div style="color:#ffffff;font-size:15px;
      letter-spacing:4px;margin-top:8px;">
        SINALOA 2027
      </div>

    </div>

    <div style="padding:32px;line-height:1.7;">

      <h2 style="font-size:23px;margin-top:0;color:#111111;">
        ${escapeHtml(title)}
      </h2>

      ${content}

    </div>

    <div style="background:#111111;padding:24px;
    text-align:center;color:#bbbbbb;font-size:12px;">

      <strong style="color:#ffffff;">
        ExpoMining Sinaloa 2027
      </strong>

      <p>Mazatlán, Sinaloa, México</p>

      <p>Este correo fue generado automáticamente.</p>

      <p style="color:#999999;">
        Sistema de reservaciones desarrollado por
        SOMEN Agencia Creativa.
      </p>

    </div>

  </div>

</body>
</html>`;
}

// Envío mediante Resend
export async function sendEmail(env, {
  to,
  subject,
  html,
  text,
  attachments,
  idempotencyKey
}) {

  if (
    !env.RESEND_API_KEY ||
    !env.EMAIL_FROM ||
    !to
  ) {
    throw new Error(
      "Configuración de correo incompleta"
    );
  }

  const headers = {
    "Authorization": `Bearer ${env.RESEND_API_KEY}`,
    "Content-Type": "application/json"
  };

  if (idempotencyKey) {
    headers["Idempotency-Key"] = idempotencyKey;
  }

  const response = await fetch(
    "https://api.resend.com/emails",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        from: `${env.EMAIL_FROM_NAME || "ExpoMining Sinaloa 2027"} <${env.EMAIL_FROM}>`,
        to: Array.isArray(to) ? to : [to],
        subject,
        html,
        text,
        ...(attachments?.length ? { attachments } : {}),
        ...(env.SALES_EMAIL
          ? { reply_to: env.SALES_EMAIL }
          : {})
      })
    }
  );

  const result = await response.json();

  if (!response.ok) {
    throw new Error(
      `Error de Resend: ${response.status}`
    );
  }

  return result;
}

// Confirmación de reserva al expositor
export async function sendReservationConfirmation(
  env,
  reservation
) {

  const name = escapeHtml(reservation.name);
  const company = escapeHtml(reservation.company);
  const folio = escapeHtml(reservation.folio);

  const stands = reservation.stands
    .map(escapeHtml)
    .join(", ");

  const expires = formatDate(reservation.expiresAt);

  const content = `
    <p>Hola, <strong>${name}</strong>:</p>

    <p>
      Hemos recibido correctamente tu solicitud
      de reservación para participar como expositor
      en ExpoMining Sinaloa 2027.
    </p>

    <div style="background:#f5f5f5;padding:20px;
    border-left:4px solid #d88b29;border-radius:6px;">

      <p><strong>Empresa:</strong> ${company}</p>

      <p><strong>Stands reservados:</strong> ${stands}</p>

      <p><strong>Folio:</strong> ${folio}</p>

      <p><strong>Vencimiento:</strong> ${expires}</p>

      <p>
        <strong>Estado:</strong>
        <span style="color:#b87513;">
          Reservado temporalmente
        </span>
      </p>

    </div>

    <p>
      Los espacios permanecerán reservados durante
      72 horas. Nuestro equipo comercial se pondrá
      en contacto contigo para continuar con el
      proceso de contratación.
    </p>

    <p>
      Esta reservación no representa una compra
      ni una confirmación definitiva de contratación.
    </p>

    <div style="text-align:center;margin:30px 0;">

      <a href="${SITE_URL}"
      style="background:#d88b29;color:#111111;
      text-decoration:none;padding:14px 24px;
      border-radius:6px;font-weight:bold;
      display:inline-block;">
        Visitar ExpoMining
      </a>

    </div>

    <p>
      Gracias por tu interés en formar parte de
      ExpoMining Sinaloa 2027.
    </p>
  `;

  return sendEmail(env, {
    to: reservation.email,
    subject: "Confirmación de reserva | ExpoMining Sinaloa 2027",
    html: template("¡Recibimos tu reservación!", content),
    text: `Hola ${reservation.name}. Tu reserva para ${reservation.company}, stands ${reservation.stands.join(", ")}, folio ${reservation.folio}, vence el ${expires}. La reserva es temporal y no representa una compra.`,
    idempotencyKey: `reservation-confirmation-${reservation.folio}`
  });
}

// Notificación al equipo comercial
export async function sendSalesNotification(
  env,
  reservation
) {

  const name = escapeHtml(reservation.name);
  const company = escapeHtml(reservation.company);
  const email = escapeHtml(reservation.email);
  const phone = escapeHtml(reservation.phone);
  const folio = escapeHtml(reservation.folio);

  const stands = reservation.stands
    .map(escapeHtml)
    .join(", ");

  const expires = formatDate(reservation.expiresAt);

  const content = `
    <p>
      Se ha registrado una nueva solicitud
      de reservación de stands.
    </p>

    <div style="background:#f5f5f5;padding:20px;
    border-left:4px solid #d88b29;border-radius:6px;">

      <p><strong>Empresa:</strong> ${company}</p>

      <p><strong>Contacto:</strong> ${name}</p>

      <p><strong>Correo:</strong> ${email}</p>

      <p><strong>Teléfono:</strong> ${phone}</p>

      <p><strong>Stands solicitados:</strong> ${stands}</p>

      <p><strong>Folio:</strong> ${folio}</p>

      <p><strong>Vencimiento:</strong> ${expires}</p>

    </div>

    <p>
      Es necesario contactar al prospecto para
      dar seguimiento comercial antes de que
      expire su reservación.
    </p>

    <div style="text-align:center;margin:30px 0;">

      <a href="${SITE_URL}/admin"
      style="background:#d88b29;color:#111111;
      text-decoration:none;padding:14px 24px;
      border-radius:6px;font-weight:bold;
      display:inline-block;">
        Abrir panel administrativo
      </a>

    </div>
  `;

  return sendEmail(env, {
    to: env.SALES_EMAIL,
    subject: `Nueva reserva de stands | ${reservation.company}`,
    html: template("Nuevo prospecto comercial", content),
    text: `Nueva reserva. Empresa: ${reservation.company}. Contacto: ${reservation.name}. Correo: ${reservation.email}. Teléfono: ${reservation.phone}. Stands: ${reservation.stands.join(", ")}. Folio: ${reservation.folio}. Vencimiento: ${expires}. Panel: ${SITE_URL}/admin`,
    idempotencyKey: `reservation-sales-${reservation.folio}`
  });
}
