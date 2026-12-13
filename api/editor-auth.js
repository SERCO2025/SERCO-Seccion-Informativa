"use strict";

const BASE = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const PUBLIC_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || "";
const ADMIN_EMAIL = (process.env.SERCO_ADMIN_EMAIL || "").trim().toLowerCase();

function reply(res, status, payload) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  return res.status(status).json(payload);
}
function cookieToken(req) {
  const raw = String(req.headers && req.headers.cookie || "");
  const match = raw.match(/(?:^|;\\s*)serco_editor_session=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : "";
}
function setSessionCookie(res, token, maxAge) {
  res.setHeader("Set-Cookie", "serco_editor_session=" + encodeURIComponent(token || "") + "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=" + maxAge);
}
function bodyOf(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") {
    try { return JSON.parse(req.body); } catch {}
  }
  return {};
}
function recoveryRedirect(req) {
  const origin = String(req.headers && req.headers.origin || "");
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "https:" || !(parsed.hostname === "vercel.app" || parsed.hostname.endsWith(".vercel.app"))) return "";
    return parsed.origin + "/editor-reset-password.html";
  } catch {
    return "";
  }
}
module.exports = async function editorAuth(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return reply(res, 405, { error: { code: "METHOD_NOT_ALLOWED", message: "Usa POST." } });
  }
  if (!BASE || !PUBLIC_KEY || !ADMIN_EMAIL) {
    return reply(res, 503, { error: { code: "EDITOR_AUTH_NOT_CONFIGURED", message: "Falta configurar SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY y SERCO_ADMIN_EMAIL en el servidor." } });
  }
  const body = bodyOf(req);
  const action = body.action || "login";
  const token = typeof body.access_token === "string" && body.access_token ? body.access_token : cookieToken(req);
  try {
    if (action === "request_recovery") {
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const redirectTo = recoveryRedirect(req);
      if (email !== ADMIN_EMAIL) return reply(res, 200, { ok: true, message: "Si el correo corresponde a la cuenta autorizada, recibirás instrucciones." });
      if (!redirectTo) return reply(res, 400, { error: { code: "INVALID_RECOVERY_ORIGIN", message: "No se pudo validar el dominio de esta página. Abre el editor desde su dirección segura de Vercel." } });
      const response = await fetch(BASE + "/auth/v1/recover?redirect_to=" + encodeURIComponent(redirectTo), {
        method: "POST",
        headers: { apikey: PUBLIC_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ email })
      });
      if (!response.ok) return reply(res, 502, { error: { code: "RECOVERY_REQUEST_FAILED", message: "Supabase no pudo enviar el correo de recuperación. Inténtalo más tarde." } });
      return reply(res, 200, { ok: true, message: "Si el correo corresponde a la cuenta autorizada, recibirás instrucciones para restablecer la contraseña." });
    }
    if (action === "update_password") {
      const recoveryToken = typeof body.access_token === "string" ? body.access_token : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (!recoveryToken) return reply(res, 401, { error: { code: "RECOVERY_SESSION_MISSING", message: "El enlace de recuperación no contiene una sesión válida. Solicita uno nuevo." } });
      if (password.length < 12 || password.length > 1024) return reply(res, 400, { error: { code: "INVALID_PASSWORD", message: "La contraseña debe tener al menos 12 caracteres." } });
      const userResponse = await fetch(BASE + "/auth/v1/user", {
        headers: { apikey: PUBLIC_KEY, Authorization: "Bearer " + recoveryToken }
      });
      const user = await userResponse.json().catch(() => ({}));
      if (!userResponse.ok || String(user.email || "").toLowerCase() !== ADMIN_EMAIL) {
        return reply(res, 401, { error: { code: "INVALID_RECOVERY_SESSION", message: "El enlace expiró o no pertenece a la cuenta administradora." } });
      }
      const updateResponse = await fetch(BASE + "/auth/v1/user", {
        method: "PUT",
        headers: { apikey: PUBLIC_KEY, Authorization: "Bearer " + recoveryToken, "Content-Type": "application/json" },
        body: JSON.stringify({ password })
      });
      const updated = await updateResponse.json().catch(() => ({}));
      if (!updateResponse.ok || !updated.id) {
        return reply(res, 502, { error: { code: "PASSWORD_UPDATE_FAILED", message: "Supabase no pudo actualizar la contraseña. Solicita un enlace nuevo e inténtalo otra vez." } });
      }
      return reply(res, 200, { ok: true, message: "Contraseña actualizada. Ya puedes iniciar sesión." });
    }
    if (action === "login") {
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (email !== ADMIN_EMAIL) return reply(res, 403, { error: { code: "ADMIN_ONLY", message: "Esta cuenta no está autorizada para el editor." } });
      if (!password || password.length > 1024) return reply(res, 400, { error: { code: "INVALID_CREDENTIALS", message: "Introduce la contraseña de la cuenta autorizada." } });
      const response = await fetch(BASE + "/auth/v1/token?grant_type=password", {
        method: "POST",
        headers: { apikey: PUBLIC_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ email, password })
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.access_token || !result.user) {
        return reply(res, 401, { error: { code: "LOGIN_FAILED", message: "No se pudo iniciar sesión. Revisa las credenciales y la confirmación del correo." } });
      }
      if (String(result.user.email || "").toLowerCase() !== ADMIN_EMAIL) {
        return reply(res, 403, { error: { code: "ADMIN_ONLY", message: "La cuenta autenticada no está autorizada." } });
      }
      setSessionCookie(res, result.access_token, Math.max(60, Number(result.expires_in) || 3600));
      return reply(res, 200, { access_token: result.access_token, refresh_token: result.refresh_token, expires_in: result.expires_in, user: { id: result.user.id, email: result.user.email } });
    }
    if (action === "verify") {
      if (!token) return reply(res, 401, { error: { code: "UNAUTHORIZED", message: "Sesión no válida." } });
      const response = await fetch(BASE + "/auth/v1/user", { headers: { apikey: PUBLIC_KEY, Authorization: "Bearer " + token } });
      const user = await response.json().catch(() => ({}));
      if (!response.ok || String(user.email || "").toLowerCase() !== ADMIN_EMAIL) {
        return reply(res, 401, { error: { code: "UNAUTHORIZED", message: "La sesión no pertenece a la cuenta administradora autorizada." } });
      }
      return reply(res, 200, { access_token: token, user: { id: user.id, email: user.email } });
    }
    if (action === "logout") {
      if (token) await fetch(BASE + "/auth/v1/logout", { method: "POST", headers: { apikey: PUBLIC_KEY, Authorization: "Bearer " + token } }).catch(() => {});
      setSessionCookie(res, "", 0);
      return reply(res, 200, { ok: true });
    }
    return reply(res, 400, { error: { code: "INVALID_ACTION", message: "Acción no reconocida." } });
  } catch {
    return reply(res, 502, { error: { code: "AUTH_UPSTREAM_ERROR", message: "No fue posible comunicarse con Supabase Auth." } });
  }
};
