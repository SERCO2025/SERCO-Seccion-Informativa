"use strict";

const REPO = "SERCO2025/SERCO-Seccion-Informativa";
const BRANCH = "desarrollo";
const REGISTRY_PATH = "tests/automations.json";
const WORKFLOW_PATH = "prueba-integral-serco.yml";
const BASE = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const PUBLIC_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || "";
const ADMIN_EMAIL = (process.env.SERCO_ADMIN_EMAIL || "").trim().toLowerCase();
const GITHUB_TOKEN = (process.env.SERCO_GITHUB_AUTOMATION_TOKEN || "").trim();

const BUILTIN = [
  { id: "serco-e2e-consent", name: "Recorrido de visitante · sin búsqueda externa", description: "Comprueba la pregunta precargada, la cobertura de la biblioteca oficial y la autorización para investigar. No inicia Tavily ni consume créditos de búsqueda.", type: "builtin", mode: "consent-only", script: "scripts/run-serco-e2e.js", status: "active", cost: "Sin créditos de búsqueda" },
  { id: "serco-e2e-full", name: "Investigación externa completa", description: "Comprueba el flujo de búsqueda, síntesis y verificación independiente. Puede consumir créditos de Tavily.", type: "builtin", mode: "full", script: "scripts/run-serco-e2e.js", status: "active", cost: "Puede consumir créditos de búsqueda" }
];

function send(res, status, payload) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  return res.status(status).json(payload);
}
function parseBody(req) {
  if (typeof req.body === "string") {
    try { return JSON.parse(req.body); } catch { throw new Error("JSON_INVALID"); }
  }
  return req.body && typeof req.body === "object" ? req.body : {};
}
async function adminFromRequest(req) {
  const authorization = req.headers && req.headers.authorization || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token || !BASE || !PUBLIC_KEY || !ADMIN_EMAIL) return null;
  const response = await fetch(BASE + "/auth/v1/user", { headers: { apikey: PUBLIC_KEY, Authorization: "Bearer " + token } });
  const user = await response.json().catch(() => ({}));
  if (!response.ok || !user.id || String(user.email || "").toLowerCase() !== ADMIN_EMAIL) return null;
  return user;
}
function githubHeaders(extra = {}) {
  return {
    Authorization: "Bearer " + GITHUB_TOKEN,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
    ...extra
  };
}
async function githubRequest(path, options = {}) {
  const response = await fetch("https://api.github.com" + path, {
    method: options.method || "GET",
    headers: githubHeaders(),
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.message || "GitHub no pudo completar la operación.");
    error.status = response.status;
    throw error;
  }
  return payload;
}
function decodeFile(file) {
  return Buffer.from(String(file.content || "").replace(/\n/g, ""), "base64").toString("utf8");
}
async function readRegistry() {
  try {
    const file = await githubRequest("/repos/" + REPO + "/contents/" + REGISTRY_PATH + "?ref=" + BRANCH);
    const parsed = JSON.parse(decodeFile(file));
    return { version: 1, automations: Array.isArray(parsed.automations) ? parsed.automations : BUILTIN, drafts: Array.isArray(parsed.drafts) ? parsed.drafts : [], sha: file.sha };
  } catch (error) {
    if (error.status === 404) return { version: 1, automations: BUILTIN, drafts: [], sha: null };
    throw error;
  }
}
async function writeFile(path, content, message, sha) {
  const payload = { message, content: Buffer.from(content, "utf8").toString("base64"), branch: BRANCH };
  if (sha) payload.sha = sha;
  return githubRequest("/repos/" + REPO + "/contents/" + path, { method: "PUT", body: payload });
}
function slugify(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
}
module.exports = async function automationTests(req, res) {
  let user;
  try { user = await adminFromRequest(req); } catch { return send(res, 502, { error: { message: "No fue posible verificar la sesión administrativa." } }); }
  if (!user) return send(res, 401, { error: { message: "Se requiere una sesión administrativa válida." } });

  if (req.method === "GET") {
    if (!GITHUB_TOKEN) return send(res, 200, { configured: false, automations: BUILTIN, drafts: [], message: "Falta configurar SERCO_GITHUB_AUTOMATION_TOKEN en Vercel para ejecutar pruebas y guardar nuevos scripts." });
    try {
      const registry = await readRegistry();
      return send(res, 200, { configured: true, automations: registry.automations, drafts: registry.drafts });
    } catch (error) {
      return send(res, 502, { error: { message: "No se pudo leer el catálogo de GitHub: " + error.message } });
    }
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return send(res, 405, { error: { message: "Método no permitido." } });
  }
  if (!GITHUB_TOKEN) return send(res, 503, { error: { message: "Falta configurar SERCO_GITHUB_AUTOMATION_TOKEN en las variables de entorno de Vercel." } });

  let body;
  try { body = parseBody(req); } catch { return send(res, 400, { error: { message: "La solicitud no contiene JSON válido." } }); }

  if (body.action === "run") {
    const mode = String(body.mode || "");
    const previewUrl = String(body.previewUrl || "");
    if (!["consent-only", "full"].includes(mode)) return send(res, 400, { error: { message: "Modalidad de prueba no permitida." } });
    let parsed;
    try { parsed = new URL(previewUrl); } catch { return send(res, 400, { error: { message: "La URL de Preview no es válida." } }); }
    if (parsed.protocol !== "https:" || !/^seccion-informativa-[a-z0-9-]+-luca-team6\.vercel\.app$/i.test(parsed.hostname)) {
      return send(res, 400, { error: { message: "La URL no pertenece al Preview autorizado de Sección Informativa SERCO." } });
    }
    try {
      await githubRequest("/repos/" + REPO + "/actions/workflows/" + WORKFLOW_PATH + "/dispatches", {
        method: "POST",
        body: { ref: BRANCH, inputs: { mode, preview_url: parsed.origin } }
      });
      return send(res, 202, { started: true, mode, message: "GitHub Actions recibió la solicitud. La prueba se ejecutará sobre el Preview actual." });
    } catch (error) {
      return send(res, error.status || 502, { error: { message: "No se pudo iniciar la prueba: " + error.message } });
    }
  }

  if (body.action === "save_draft") {
    const name = String(body.name || "").trim();
    const description = String(body.description || "").trim();
    const objective = String(body.objective || "").trim();
    const acceptance = String(body.acceptance || "").trim();
    const scriptContent = String(body.scriptContent || "");
    const slug = slugify(name);
    if (name.length < 4 || name.length > 90 || description.length < 15 || objective.length < 15 || acceptance.length < 10) {
      return send(res, 422, { error: { message: "Completa nombre, descripción, objetivo y criterio de aceptación con suficiente detalle." } });
    }
    if (!slug || scriptContent.trim().length < 20 || scriptContent.length > 100000) {
      return send(res, 422, { error: { message: "El script debe contener al menos 20 caracteres y no superar 100 KB." } });
    }
    if (!/^(?:"use strict";|'use strict';)/.test(scriptContent.trim())) {
      return send(res, 422, { error: { message: 'El script debe iniciar con "use strict";.' } });
    }
    const registry = await readRegistry();
    const id = "custom-" + slug;
    const path = "scripts/automations/" + slug + ".js";
    if (registry.drafts.some(item => item.id === id) || registry.automations.some(item => item.id === id)) {
      return send(res, 409, { error: { message: "Ya existe una automatización con ese nombre. Usa un nombre diferente." } });
    }
    const draft = {
      id, name, description, objective, acceptance, type: "custom", status: "draft",
      script: path, createdAt: new Date().toISOString(), createdBy: String(user.email || "")
    };
    try {
      await writeFile(path, scriptContent.endsWith("\n") ? scriptContent : scriptContent + "\n", "Crear borrador de automatización SERCO: " + name);
      const next = { version: 1, automations: registry.automations, drafts: [...registry.drafts, draft] };
      await writeFile(REGISTRY_PATH, JSON.stringify(next, null, 2) + "\n", "Registrar borrador de automatización SERCO: " + name, registry.sha);
      return send(res, 201, { saved: true, draft, message: "Script guardado en GitHub como borrador. Requiere revisión técnica antes de habilitar su ejecución." });
    } catch (error) {
      return send(res, error.status || 502, { error: { message: "No se pudo guardar el borrador en GitHub: " + error.message } });
    }
  }

  return send(res, 400, { error: { message: "Acción no reconocida." } });
};
