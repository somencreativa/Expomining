import { dashboard } from "./dashboard.js";
import { inbox } from "./inbox.js";
import { crm } from "./crm.js";
import { finance } from "./finance.js";

const enc = new TextEncoder();

const hex = b =>
  Array.from(
    new Uint8Array(b),
    x => x.toString(16).padStart(2, '0')
  ).join('');

const random = () =>
  hex(crypto.getRandomValues(new Uint8Array(32)));

const digest = async s =>
  hex(await crypto.subtle.digest(
    'SHA-256',
    enc.encode(s)
  ));

// Hash de contraseña compatible con Cloudflare Workers
async function hash(p, s) {
  const k = await crypto.subtle.importKey(
    'raw',
    enc.encode(p),
    'PBKDF2',
    false,
    ['deriveBits']
  );

  return hex(
    await crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        hash: 'SHA-256',
        salt: enc.encode(s),
        iterations: 100000
      },
      k,
      256
    )
  );
}

// Comparación de credenciales
const equal = (a, b) => {
  let n = a.length ^ b.length;

  for (let i = 0; i < a.length; i++) {
    n |= a.charCodeAt(i) ^ (b.charCodeAt(i) || 0);
  }

  return n === 0;
};

// Respuestas JSON
const reply = (d, status = 200, headers = {}) =>
  Response.json(d, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      ...headers
    }
  });

// Cookie segura de sesión
const cookie = (t, age) =>
  `expo_session=${t}; Path=/api/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`;

// API administrativa
export async function admin(req, env, expire) {

  const u = new URL(req.url);
  const p = u.pathname.replace('/api/admin', '');
  const db = env.DB;
  const m = req.method;

  // Validación de origen
  if (
    m !== 'GET' &&
    req.headers.get('Origin') !== u.origin
  ) {
    return reply({
      error: 'Origen inválido'
    }, 403);
  }

  // ==========================================
  // INICIO DE SESIÓN
  // ==========================================

  if (p === '/login' && m === 'POST') {

    const b = await req.json();

    const email = String(b.email || '')
      .trim()
      .toLowerCase();

    const pass = String(b.password || '');

    if (
      !email ||
      !pass ||
      email.length > 254 ||
      pass.length > 256
    ) {
      return reply({
        error: 'Datos inválidos'
      }, 400);
    }

    // Protección contra intentos repetidos
    const key = await digest(
      req.headers.get('CF-Connecting-IP') || 'unknown'
    );

    const now = Math.floor(Date.now() / 1000);

    const limit = await db.prepare(`
      INSERT INTO admin_login_limits
      VALUES (?, 1, ?)
      ON CONFLICT(key) DO UPDATE SET
        attempts = CASE
          WHEN window_start < ? THEN 1
          ELSE attempts + 1
        END,
        window_start = CASE
          WHEN window_start < ?
          THEN excluded.window_start
          ELSE window_start
        END
      RETURNING attempts
    `).bind(
      key,
      now,
      now - 900,
      now - 900
    ).first();

    if (limit.attempts > 10) {
      return reply({
        error: 'Demasiados intentos. Intenta en 15 minutos.'
      }, 429);
    }

    // Buscar usuario activo
    let user = await db.prepare(`
      SELECT *
      FROM admin_users
      WHERE email = ?
      AND active = 1
    `).bind(email).first();

    // Creación inicial del administrador
    // mediante los secretos de Cloudflare
    if (
      !user &&
      env.ADMIN_EMAIL &&
      env.ADMIN_PASSWORD &&
      email === env.ADMIN_EMAIL.trim().toLowerCase() &&
      pass.length >= 12 &&
      equal(pass, env.ADMIN_PASSWORD)
    ) {

      const salt = random();
      const passwordHash = await hash(pass, salt);

      await db.prepare(`
        INSERT OR IGNORE INTO admin_users (
          email,
          password_hash,
          salt,
          role
        )
        VALUES (?, ?, ?, 'admin')
      `).bind(
        email,
        passwordHash,
        salt
      ).run();

      user = await db.prepare(`
        SELECT *
        FROM admin_users
        WHERE email = ?
        AND active = 1
      `).bind(email).first();
    }

    // Validación de contraseña
    const calculated = await hash(
      pass,
      user?.salt || 'dummy-salt'
    );

    if (
      !user ||
      !equal(calculated, user.password_hash)
    ) {
      return reply({
        error: 'Credenciales incorrectas'
      }, 401);
    }

    // Crear sesión de ocho horas
    const t = random();

    await db.batch([

      db.prepare(`
        DELETE FROM admin_sessions
        WHERE expires_at <= CURRENT_TIMESTAMP
      `),

      db.prepare(`
        INSERT INTO admin_sessions
        VALUES (
          ?,
          ?,
          datetime('now', '+8 hours')
        )
      `).bind(
        await digest(t),
        user.id
      )

    ]);

    return reply({
      email: user.email,
      role: user.access_role || user.role
    }, 200, {
      'Set-Cookie': cookie(t, 28800)
    });
  }

  // ==========================================
  // VALIDACIÓN DE SESIÓN
  // ==========================================

  const t = req.headers
    .get('Cookie')
    ?.match(
      /(?:^|;\s*)expo_session=([a-f0-9]{64})(?:;|$)/
    )?.[1];

  const token = t ? await digest(t) : '';

  const user = await db.prepare(`
    SELECT
      u.id,
      u.email,
      COALESCE(u.access_role,u.role) AS role
    FROM admin_sessions s
    JOIN admin_users u
      ON u.id = s.user_id
    WHERE s.token_hash = ?
    AND s.expires_at > CURRENT_TIMESTAMP
    AND u.active = 1
  `).bind(token).first();

  if (!user) {
    return reply({
      error: 'Inicia sesión'
    }, 401);
  }

  if (!['admin','director','sales'].includes(user.role)) return reply({error:'Perfil inválido'},403);
  if (user.role !== 'admin' && ['/users','/disable','/users/manage','/users/audit'].includes(p)) return reply({error:'Sin permiso'},403);
  if (user.role !== 'admin' && p === '/stand') return reply({error:'Sin permiso'},403);
  if (user.role === 'director' && (p === '/notes' || p === '/crm/update')) return reply({error:'Perfil de consulta'},403);

  if (p === '/inbox' || p === '/inbox/read') {
    return await inbox(req, db, user, p, reply, expire);
  }

  if (p === '/crm' || p.startsWith('/crm/')) {
    return await crm(req, db, user, p, reply);
  }

  if (p === '/dashboard') return await dashboard(req, db, user, reply, expire);

  if (p === '/finance' || p.startsWith('/finance/')) {
    return await finance(req, db, user, p, reply);
  }

  // ==========================================
  // CERRAR SESIÓN
  // ==========================================

  if (p === '/logout' && m === 'POST') {

    await db.prepare(`
      DELETE FROM admin_sessions
      WHERE token_hash = ?
    `).bind(token).run();

    return reply({}, 200, {
      'Set-Cookie': cookie('', 0)
    });
  }

  // ==========================================
  // DATOS DEL PANEL ADMINISTRATIVO
  // ==========================================

  if (p === '/data' && m === 'GET') {

    await expire(db);

    const [s, r, l] = await db.batch([

      db.prepare(`
        SELECT ${user.role==='sales' ? `s.id,s.stand_number,s.status,CASE WHEN c.assigned_user_id=${Number(user.id)} THEN s.company_name END AS company_name,CASE WHEN c.assigned_user_id=${Number(user.id)} THEN s.reservation_id END AS reservation_id,CASE WHEN c.assigned_user_id=${Number(user.id)} THEN s.expires_at END AS expires_at` : 's.*'}
        FROM stands s LEFT JOIN crm_opportunities c ON c.reservation_id=s.reservation_id
        ORDER BY s.id
      `),

      db.prepare(`
        SELECT r.*,
          (
            SELECT group_concat(s.stand_number)
            FROM reservation_stands rs
            JOIN stands s
              ON s.id = rs.stand_id
            WHERE rs.reservation_id = r.id
          ) AS stands
        FROM reservations r
        ${user.role==='sales' ? 'WHERE EXISTS (SELECT 1 FROM crm_opportunities c WHERE c.reservation_id=r.id AND c.assigned_user_id='+Number(user.id)+')' : ''}
        ORDER BY r.id DESC
      `),

      db.prepare(`
        SELECT *
        FROM activity_log
        ${user.role==='sales' ? 'WHERE 0' : ''}
        ORDER BY id DESC
        LIMIT 500
      `)

    ]);

    return reply({
      user,
      stands: s.results,
      reservations: r.results,
      history: l.results
    });
  }

  // ==========================================
  // MODIFICAR ESTADO DE UN STAND
  // ==========================================

  if (p === '/stand' && m === 'POST') {

    const b = await req.json();

    if (
      !['available', 'reserved', 'occupied']
        .includes(b.status) ||
      !Number.isInteger(b.id)
    ) {
      return reply({
        error: 'Datos inválidos'
      }, 400);
    }

    await expire(db);

    const s = await db.prepare(`
      SELECT *
      FROM stands
      WHERE id = ?
    `).bind(b.id).first();

    if (!s) {
      return reply({
        error: 'Stand inexistente'
      }, 404);
    }

    const company = String(
      b.company || s.company_name || ''
    ).trim();

    if (
      b.status !== 'available' &&
      (!company || company.length > 250)
    ) {
      return reply({
        error: 'Indica la empresa'
      }, 400);
    }

    const reason = String(
      b.reason || 'Cambio comercial'
    ).slice(0, 500);

    const result = await db.batch([

      // Registrar movimiento
      db.prepare(`
        INSERT INTO activity_log (
          stand_id,
          reservation_id,
          action,
          previous_status,
          new_status,
          performed_by,
          reason
        )
        SELECT
          id,
          reservation_id,
          'manual',
          status,
          ?,
          ?,
          ?
        FROM stands
        WHERE id = ?
        AND status = ?
        AND reservation_id IS ?
        AND updated_at IS ?
      `).bind(
        b.status,
        user.email,
        reason,
        s.id,
        s.status,
        s.reservation_id,
        s.updated_at
      ),

      // Actualizar stand
      db.prepare(`
        UPDATE stands
        SET
          status = ?,
          company_name = ?,

          reservation_id = CASE
            WHEN ? = 'available' THEN NULL
            ELSE reservation_id
          END,

          reserved_at = CASE
            WHEN ? = 'reserved'
            THEN CURRENT_TIMESTAMP
            ELSE NULL
          END,

          expires_at = CASE
            WHEN ? = 'reserved'
            THEN datetime('now', '+72 hours')
            ELSE NULL
          END,

          updated_at = CURRENT_TIMESTAMP

        WHERE id = ?
        AND status = ?
        AND reservation_id IS ?
        AND updated_at IS ?
      `).bind(
        b.status,
        b.status === 'available' ? null : company,
        b.status,
        b.status,
        b.status,
        s.id,
        s.status,
        s.reservation_id,
        s.updated_at
      ),

      // Actualizar estado de la reservación
      db.prepare(`
        UPDATE reservations
        SET status = CASE

          WHEN NOT EXISTS (
            SELECT 1 FROM stands
            WHERE reservation_id = reservations.id
          ) THEN 'cancelled'

          WHEN NOT EXISTS (
            SELECT 1 FROM stands
            WHERE reservation_id = reservations.id
            AND status = 'reserved'
          ) THEN 'confirmed'

          WHEN EXISTS (
            SELECT 1 FROM stands
            WHERE reservation_id = reservations.id
            AND status = 'occupied'
          ) THEN 'partial'

          ELSE 'pending'
        END,

        expires_at = COALESCE(
          (
            SELECT MAX(expires_at)
            FROM stands
            WHERE reservation_id = reservations.id
          ),
          expires_at
        ),

        updated_at = CURRENT_TIMESTAMP

        WHERE id = ?
      `).bind(s.reservation_id)

    ]);

    return result[1].meta.changes
      ? reply({ ok: true })
      : reply({
          error: 'El stand cambió; actualiza'
        }, 409);
  }

  // ==========================================
  // NOTAS Y SEGUIMIENTO COMERCIAL
  // ==========================================

  if (p === '/notes' && m === 'POST') {

    const b = await req.json();

    if(user.role==='sales' && !await db.prepare('SELECT id FROM crm_opportunities WHERE reservation_id=? AND assigned_user_id=?').bind(Number(b.id),user.id).first()) return reply({error:'Sin permiso'},403);

    await db.prepare(`
      UPDATE reservations
      SET
        sales_notes = ?,
        assigned_to = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND (? <> 'sales' OR EXISTS(SELECT 1 FROM crm_opportunities c WHERE c.reservation_id=reservations.id AND c.assigned_user_id=?))
    `).bind(
      String(b.notes || '').slice(0, 4000),
      user.email,
      Number(b.id),user.role,user.id
    ).run();

    return reply({
      ok: true
    });
  }

  // ==========================================
  // ADMINISTRACIÓN DE USUARIOS
  // ==========================================

  if (p === '/users' && user.role === 'admin') {

    // Consultar usuarios
    if (m === 'GET') {

      const users = await db.prepare(`
        SELECT
          id,
          email,
          COALESCE(access_role,role) AS role,
          active
        FROM admin_users
      `).all();

      return reply({
        users: users.results
      });
    }

    // Crear vendedor
    if (m === 'POST') {

      const b = await req.json();

      const email = String(b.email || '')
        .trim()
        .toLowerCase();

      const pass = String(b.password || '');

      if (
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        email.length > 254 ||
        pass.length < 12 ||
        pass.length > 256
      ) {
        return reply({
          error: 'Correo o contraseña inválidos (mínimo 12 caracteres)'
        }, 400);
      }

      const accessRole=b.role || 'sales';

      if(!['sales','director'].includes(accessRole)) return reply({error:'Perfil inválido'},400);

      const existing = await db.prepare(`
        SELECT id
        FROM admin_users
        WHERE email = ?
      `).bind(email).first();

      if (existing) {
        return reply({
          error: 'El correo ya está registrado'
        }, 409);
      }

      const salt = random();

      await db.prepare(`
        INSERT INTO admin_users (
          email,
          password_hash,
          salt,
          role,access_role
        )
        VALUES (?, ?, ?, 'sales',?)
      `).bind(
        email,
        await hash(pass, salt),
        salt,accessRole
      ).run();

      return reply({
        ok: true
      });
    }
  }

  // ==========================================
  // ACTIVAR O DESACTIVAR VENDEDORES
  // ==========================================

  if (p === '/users/audit' && m === 'GET' && user.role === 'admin') {

    const rows = await db.prepare(
      'SELECT * FROM admin_user_audit ORDER BY id DESC LIMIT 200'
    ).all();

    return reply({audit:rows.results});
  }

  if (['/disable','/users/manage'].includes(p) && m === 'POST' && user.role === 'admin') {

    let b;

    try {
      b=await req.json();
    } catch {
      return reply({error:'JSON inválido'},400);
    }

    if (!b || !Number.isSafeInteger(b.id)) return reply({error:'Usuario inválido'},400);

    const target=await db.prepare(
      'SELECT id,email,active,COALESCE(access_role,role) AS role FROM admin_users WHERE id=?'
    ).bind(b.id).first();

    if (!target) return reply({error:'Usuario inexistente'},404);

    if (target.role==='admin' || target.id===user.id || target.email===env.ADMIN_EMAIL?.trim().toLowerCase()) return reply({error:'Cuenta protegida'},403);

    const action=p==='/disable'?'active':b.action;

    const guard="id=? AND COALESCE(access_role,role) IN ('sales','director')";

    let update, detail;

    if(action==='active' && typeof b.active==='boolean') {

      update=db.prepare(
        'UPDATE admin_users SET active=? WHERE '+guard
      ).bind(Number(b.active),target.id);

      detail=b.active?'Activación':'Desactivación';

    } else if(action==='role' && ['sales','director'].includes(b.role)) {

      update=db.prepare(
        'UPDATE admin_users SET access_role=? WHERE '+guard
      ).bind(b.role,target.id);

      detail='Perfil: '+target.role+' → '+b.role;

    } else if(action==='password' && typeof b.password==='string' && b.password.length>=12 && b.password.length<=256) {

      const salt=random();

      update=db.prepare(
        'UPDATE admin_users SET password_hash=?,salt=? WHERE '+guard
      ).bind(await hash(b.password,salt),salt,target.id);

      detail='Restablecimiento de contraseña';

    } else if(action==='transfer' && Number.isSafeInteger(b.destination) && b.destination!==target.id) {

      const dest=await db.prepare(
        "SELECT id,email FROM admin_users WHERE id=? AND active=1 AND COALESCE(access_role,role) IN ('sales','admin')"
      ).bind(b.destination).first();

      if(!dest) return reply({error:'Responsable inválido'},400);

      const result=await db.batch([

        db.prepare(
          "INSERT INTO crm_activities(opportunity_id,user_id,activity_type,description,previous_stage,new_stage) SELECT id,?,'update',?,stage,stage FROM crm_opportunities WHERE assigned_user_id=? AND stage NOT IN ('won','lost') AND EXISTS(SELECT 1 FROM admin_users WHERE id=? AND active=1 AND COALESCE(access_role,role) IN ('sales','admin'))"
        ).bind(
          user.id,
          'Transferencia a '+dest.email,
          target.id,
          dest.id
        ),

        db.prepare(
          "UPDATE crm_opportunities SET assigned_user_id=?,updated_at=CURRENT_TIMESTAMP WHERE assigned_user_id=? AND stage NOT IN ('won','lost') AND EXISTS(SELECT 1 FROM admin_users WHERE id=? AND active=1 AND COALESCE(access_role,role) IN ('sales','admin'))"
        ).bind(
          dest.id,
          target.id,
          dest.id
        ),

        db.prepare(
          "INSERT INTO admin_user_audit(actor,target,action,detail) VALUES (?,?,?,?)"
        ).bind(
          user.email,
          target.email,
          action,
          'Transferencia de prospectos abiertos a '+dest.email
        )

      ]);

      return reply({
        ok:true,
        transferred:result[1].meta.changes
      });

    } else {

      return reply({
        error:'Datos inválidos'
      },400);

    }

    await db.batch([

      update,

      db.prepare(
        'DELETE FROM admin_sessions WHERE user_id=?'
      ).bind(target.id),

      db.prepare(
        'INSERT INTO admin_user_audit(actor,target,action,detail) VALUES (?,?,?,?)'
      ).bind(
        user.email,
        target.email,
        action,
        detail
      )

    ]);

    return reply({ok:true});
  }

  return reply({
    error: 'Ruta no autorizada'
  }, 403);
}
