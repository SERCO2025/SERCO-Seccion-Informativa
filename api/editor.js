"use strict";

const { randomUUID } = require("node:crypto");
const { createArticlePersistence } = require("../src/services/editor/article-persistence");
const { normalizeSourceMetadata } = require("../src/services/editor/source-metadata");
const articlePersistence = createArticlePersistence();
const BASE = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const PUBLIC_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || "";
const SECRET_KEY = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const ADMIN_EMAIL = (process.env.SERCO_ADMIN_EMAIL || "").trim().toLowerCase();
const MAX_BODY_BYTES = 900000;

function send(res, status, payload) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  return res.status(status).json(payload);
}
function parseBody(req) {
  if (typeof req.body === "string") {
    try { return JSON.parse(req.body); } catch { throw new Error("JSON_INVALID"); }
  }
  if (req.body && typeof req.body === "object") return req.body;
  return {};
}
function stripHtml(value) {
  return String(value || "").replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ").trim();
}
function sanitizeHtml(html) {
  let value = String(html || "").slice(0, 500000);
  value = value.replace(/<!--[\s\S]*?-->/g, "");
  value = value.replace(/<(script|style|iframe|object|embed|form|input|button|meta|link|svg|math)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  value = value.replace(/<(script|style|iframe|object|embed|form|input|button|meta|link|svg|math)\b[^>]*\/?>/gi, "");
  const allowed = new Set(["p","br","h1","h2","h3","h4","h5","h6","strong","b","em","i","u","ul","ol","li","blockquote","table","thead","tbody","tfoot","tr","th","td","a","hr","figure","figcaption","img"]);
  return value.replace(/<\/?([a-z0-9]+)\b([^>]*)>/gi, (whole, rawTag, rawAttrs) => {
    const tag = rawTag.toLowerCase();
    if (!allowed.has(tag)) return "";
    if (whole.startsWith("</")) return "</" + tag + ">";
    let attrs = "";
    if (tag === "a") {
      const href = rawAttrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      const target = rawAttrs.match(/\btarget\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      const url = href && (href[1] || href[2] || href[3] || "");
      if (url && /^(https?:\/\/|mailto:)/i.test(url)) attrs += ' href="' + url.replace(/&/g,"&amp;").replace(/"/g,"&quot;") + '" rel="noopener noreferrer"';
      if (target && (target[1] || target[2]) === "_blank") attrs += ' target="_blank"';
    }
    if (tag === "img") {
      const src = rawAttrs.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      const alt = rawAttrs.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      const url = src && (src[1] || src[2] || src[3] || "");
      if (!url || !/^https:\/\//i.test(url)) return "";
      attrs += ' src="' + url.replace(/&/g,"&amp;").replace(/"/g,"&quot;") + '"';
      if (alt) attrs += ' alt="' + (alt[1] || alt[2] || "").replace(/&/g,"&amp;").replace(/"/g,"&quot;") + '"';
      attrs += ' loading="lazy"';
    }
    if (["th","td"].includes(tag)) {
      const colspan = rawAttrs.match(/\bcolspan\s*=\s*["']?([1-9][0-9]?)["']?/i);
      const rowspan = rawAttrs.match(/\browspan\s*=\s*["']?([1-9][0-9]?)["']?/i);
      if (colspan) attrs += ' colspan="' + colspan[1] + '"';
      if (rowspan) attrs += ' rowspan="' + rowspan[1] + '"';
    }
    return "<" + tag + attrs + ">";
  });
}
function makeChunks(html, text) {
  const parts = [];
  const source = String(html || "");
  const matches = source.match(/<(h[1-6])[^>]*>([\s\S]*?)<\/\1>|<p[^>]*>[\s\S]*?<\/p>|<li[^>]*>[\s\S]*?<\/li>|<blockquote[^>]*>[\s\S]*?<\/blockquote>/gi) || [];
  let current = { heading: null, content: "" };
  const flush = () => {
    const content = current.content.trim();
    if (content) parts.push({ chunk_index: parts.length, heading: current.heading, content, metadata: {} });
    current = { heading: null, content: "" };
  };
  for (const fragment of matches) {
    const headingMatch = fragment.match(/^<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>$/i);
    if (headingMatch) {
      flush();
      current.heading = stripHtml(headingMatch[1]);
      continue;
    }
    const plain = stripHtml(fragment);
    if (!plain) continue;
    if ((current.content.length + plain.length) > 1600) flush();
    current.content += (current.content ? "\n\n" : "") + plain;
  }
  flush();
  if (!parts.length && text) {
    for (let i = 0; i < text.length; i += 1400) {
      parts.push({ chunk_index: parts.length, heading: null, content: text.slice(i, i + 1400), metadata: {} });
    }
  }
  return parts;
}
async function adminFromRequest(req) {
  const authorization = req.headers && req.headers.authorization || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token) return null;
  const response = await fetch(BASE + "/auth/v1/user", {
    headers: { apikey: PUBLIC_KEY, Authorization: "Bearer " + token }
  });
  const user = await response.json().catch(() => ({}));
  if (!response.ok || !user.id || String(user.email || "").toLowerCase() !== ADMIN_EMAIL) return null;
  return user;
}
function serviceRoleHeaders(extra = {}) {
  return {
    apikey: SECRET_KEY,
    ...(SECRET_KEY.startsWith("sb_secret_") ? {} : { Authorization: "Bearer " + SECRET_KEY }),
    ...extra
  };
}
async function supabaseRest(path, options = {}) {
  const response = await fetch(BASE + path, {
    method: options.method || "GET",
    headers: serviceRoleHeaders({
      "Content-Type": "application/json",
      Prefer: options.prefer || "return=representation"
    }),
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(payload && (payload.message || payload.details || payload.hint) || "Supabase request failed");
    error.status = response.status;
    throw error;
  }
  return payload;
}
module.exports = async function editorApi(req, res) {
  if (!BASE || !PUBLIC_KEY || !SECRET_KEY || !ADMIN_EMAIL) {
    return send(res, 503, { error: { code: "EDITOR_BACKEND_NOT_CONFIGURED", message: "El editor necesita SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, SUPABASE_SECRET_KEY y SERCO_ADMIN_EMAIL en el servidor." } });
  }
  let user;
  try { user = await adminFromRequest(req); } catch { return send(res, 502, { error: { code: "AUTH_UNAVAILABLE", message: "No fue posible verificar la sesión." } }); }
  if (!user) return send(res, 401, { error: { code: "UNAUTHORIZED", message: "Se requiere una sesión administrativa válida." } });
  try {
    if (req.method === "GET") {
      if (req.query?.view === "settings") {
        const configured = (name) => Boolean(String(process.env[name] || "").trim());
        const enabledUnlessFalse = (name) => process.env[name] !== "false";
        const enabledOnlyTrue = (name) => process.env[name] === "true";
        return send(res, 200, {
          readOnly: true,
          generatedAt: new Date().toISOString(),
          research: {
            search: {
              provider: "Tavily",
              configured: configured("TAVILY_API_KEY"),
              depth: "basic",
              maxResults: 8,
              timeoutMs: 15000,
              images: enabledUnlessFalse("TAVILY_INCLUDE_IMAGES_ENABLED"),
              extract: enabledOnlyTrue("TAVILY_EXTRACT_ENABLED"),
              extractNote: "La extracción consume créditos adicionales y requiere activación explícita."
            },
            synthesis: {
              order: ["gemini", "groq", "cloudflare-workers-ai"],
              providers: [
                { id: "gemini", name: "Gemini", configured: configured("GEMINI_API_KEY"), model: process.env.GEMINI_RESEARCH_MODEL || "gemini-3.8-flash", thinking: "MEDIUM", timeoutMs: 25000 },
                { id: "groq", name: "Groq", configured: configured("GROQ_API_KEY"), model: process.env.GROQ_MODEL || "openai/gpt-oss-120b", timeoutMs: 8000 },
                { id: "cloudflare-workers-ai", name: "Cloudflare Workers AI", configured: configured("CLOUDFLARE_ACCOUNT_ID") && configured("CLOUDFLARE_API_TOKEN"), model: process.env.CLOUDFLARE_AI_MODEL || "@cf/zai-org/glm-4.7-flash", timeoutMs: 18000 }
              ]
            },
            verification: {
              method: "Verificación semántica independiente de afirmaciones y evidencias citadas",
              providers: [
                { id: "gemini", name: "Gemini", configured: configured("GEMINI_API_KEY"), model: "gemini-3.5-flash-lite", thinking: "MEDIUM", timeoutMs: 18000 },
                { id: "cloudflare-workers-ai", name: "Cloudflare Workers AI", configured: configured("CLOUDFLARE_ACCOUNT_ID") && configured("CLOUDFLARE_API_TOKEN"), model: process.env.CLOUDFLARE_AI_MODEL || "@cf/zai-org/glm-4.7-flash", timeoutMs: 18000 }
              ],
              totalTimeoutMs: 30000,
              acceptance: "La verificación independiente debe aprobar las afirmaciones; si no hay respaldo suficiente, el expediente permanece privado."
            },
            editorial: {
              currentMode: "Verificación semántica independiente; no existe todavía un nivel graduado seleccionable.",
              humanApprovalRequired: true,
              approvalAndPublicationSeparate: true,
              profiles: ["Permisivo", "Muy flexible", "Flexible", "Equilibrado", "Exigente", "Muy riguroso"],
              profilesStatus: "Propuestos para configuración futura; no modifican el criterio activo."
            }
          }
        });
      }
      const id = typeof req.query?.id === "string" ? req.query.id : "";
      if (id) {
        const articles = await supabaseRest("/rest/v1/articles?select=*&id=eq." + encodeURIComponent(id) + "&limit=1");
        if (!articles.length) return send(res, 404, { error: { code: "NOT_FOUND", message: "No se encontró la publicación." } });
        const article = articles[0];
        const versions = await supabaseRest("/rest/v1/article_versions?select=*&article_id=eq." + article.id + "&order=version_number.desc");
        const activeVersion = versions[0] || null;
        const legacyReviewVersion = !!activeVersion && !article.published_version_id &&
          activeVersion.workflow_status === "draft" &&
          Date.parse(activeVersion.created_at || "") < Date.parse("2026-12-11T14:30:00Z");
        const [sources,assets,categories,tags,relations,researchRecords] = activeVersion ? await Promise.all(legacyReviewVersion ? [
          supabaseRest("/rest/v1/article_sources?select=*&article_id=eq." + article.id),
          supabaseRest("/rest/v1/article_assets?select=*&article_id=eq." + article.id),
          supabaseRest("/rest/v1/article_categories?select=category:categories(*)&article_id=eq." + article.id),
          supabaseRest("/rest/v1/article_tags?select=tag:tags(*)&article_id=eq." + article.id),
          supabaseRest("/rest/v1/article_relations?select=relation_type,related:articles!article_relations_related_article_id_fkey(public_id,title)&article_id=eq." + article.id),
          article.origin === "ai_research"
            ? supabaseRest("/rest/v1/rpc/get_article_research_records", { method: "POST", body: { p_article_id: article.id } })
            : Promise.resolve([])
        ] : [
          supabaseRest("/rest/v1/article_version_sources?select=*&article_version_id=eq." + activeVersion.id + "&order=created_at.asc"),
          supabaseRest("/rest/v1/article_version_assets?select=*&article_version_id=eq." + activeVersion.id + "&order=created_at.asc"),
          supabaseRest("/rest/v1/article_version_categories?select=is_primary,category:categories(*)&article_version_id=eq." + activeVersion.id),
          supabaseRest("/rest/v1/article_version_tags?select=tag:tags(*)&article_version_id=eq." + activeVersion.id),
          supabaseRest("/rest/v1/article_version_relations?select=relation_type,related:articles!article_version_relations_related_article_id_fkey(public_id,title)&article_version_id=eq." + activeVersion.id),
          article.origin === "ai_research"
            ? supabaseRest("/rest/v1/rpc/get_article_research_records", { method: "POST", body: { p_article_id: article.id } })
            : Promise.resolve([])
        ]) : [[],[],[],[],[],[]];
        return send(res,200,{
          article,versions,sources,assets,categories:categories.map(x=>x.category),
          tags:tags.map(x=>x.tag),relations,
          research_records:Array.isArray(researchRecords)?researchRecords:[]
        });
      }
      const articles = await supabaseRest("/rest/v1/articles?select=id,public_id,slug,title,summary,status,content_type,author_name,origin,specialty,featured,ai_retrieval_enabled,created_at,updated_at,published_version_id&order=updated_at.desc&limit=100");
      return send(res,200,{articles});
    }
    if (req.method === "POST") {
      const body = parseBody(req);
      if (body.action === "approve_version" || body.action === "reject_version" || body.action === "publish_version") {
        const articleId = String(body.article_id || "");
        const versionId = String(body.version_id || "");
        const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        if (!uuid.test(articleId) || !uuid.test(versionId)) {
          return send(res, 400, { error: { code: "INVALID_VERSION_TARGET", message: "Identificador de publicación o versión no válido." } });
        }
        const action = body.action === "approve_version" ? "approve_article_version"
          : body.action === "reject_version" ? "reject_article_version" : "publish_article_version";
        const args = body.action === "approve_version"
          ? { p_article_id: articleId, p_version_id: versionId, p_actor_id: user.id, p_reason: String(body.reason || "").trim() || null }
          : body.action === "reject_version"
            ? { p_article_id: articleId, p_version_id: versionId, p_actor_id: user.id, p_reason: String(body.reason || "").trim() }
            : { p_article_id: articleId, p_version_id: versionId, p_actor_id: user.id };
        const result = await supabaseRest("/rest/v1/rpc/" + action, { method: "POST", body: args });
        return send(res, 200, { result });
      }
      if (body.action === "reserve") {
        const articleId = String(body.article_id || "");
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(articleId)) {
          return send(res, 400, { error: { code: "INVALID_ARTICLE_ID", message: "Identificador interno no válido." } });
        }
        const title = String(body.title || "").trim();
        const summary = String(body.summary || "").trim();
        if (title.length < 5 || summary.length < 30) {
          return send(res, 422, { error: { code: "VALIDATION_ERROR", message: "Completa título y resumen antes de preparar los archivos." } });
        }
        const slug = title.normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") + "-" + articleId.slice(0, 8);
        const reserved = await supabaseRest("/rest/v1/articles", {
          method: "POST",
          body: { id: articleId, slug, title, summary, content_type: body.content_type || "article", status: "draft",
            author_name: String(body.author_name || "").trim(), origin: body.origin || "manual",
            specialty: body.specialty || null, featured: !!body.featured,
            ai_retrieval_enabled: body.ai_retrieval_enabled !== false }
        });
        return send(res, 200, { article: Array.isArray(reserved) ? reserved[0] : reserved });
      }
      const document = body.document;
      if (!document || typeof document !== "object") return send(res,400,{error:{code:"INVALID_DOCUMENT",message:"Falta el documento editorial."}});
      const contentHtml = sanitizeHtml(document.content_html || "");
      const contentText = stripHtml(contentHtml);
      let stableSlug = String(document.slug || "").trim();
      if (!stableSlug) {
        if (body.article_id) {
          const current = await supabaseRest("/rest/v1/articles?select=slug&id=eq." + encodeURIComponent(body.article_id) + "&limit=1");
          stableSlug = current[0]?.slug || "";
        }
        if (!stableSlug) {
          stableSlug = String(document.title || "").normalize("NFD").replace(/[\\u0300-\\u036f]/g, "")
            .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") + "-" + randomUUID().slice(0, 8);
        }
      }
      const normalized = {
        ...document,
        slug: stableSlug,
        content_html: contentHtml,
        content_text: contentText,
        author_name: String(document.author_name || document.author || "").trim(),
        ai_retrieval_enabled: document.ai_retrieval_enabled !== false && document.include_in_knowledge !== false,
        created_by: user.id,
        sources: Array.isArray(document.sources) ? document.sources.map(s=>({
          title:String(s.title||"").trim(),source_type:s.source_type||s.type||"website",
          source_url:String(s.source_url||s.url||"").trim(),author:s.author||null,
          published_date:s.published_date||s.date||null,metadata:normalizeSourceMetadata(s.metadata)
        })) : [],
        assets: Array.isArray(document.assets) ? document.assets : [],
        categories: Array.isArray(document.categories) ? document.categories : [],
        tags: Array.isArray(document.tags) ? document.tags : [],
        relations: Array.isArray(document.relations) ? document.relations : [],
        search_metadata: {
          title: document.search_title || "",
          description: document.search_description || "",
          synonyms: document.synonyms || [],
          concepts: document.concepts || []
        }
      };
      const persisted = await articlePersistence.save({
        articleId: body.article_id || null,
        document: normalized,
        userId: user.id
      });
      return send(res,200,persisted);
    }
    res.setHeader("Allow","GET, POST");
    return send(res,405,{error:{code:"METHOD_NOT_ALLOWED",message:"Usa GET o POST."}});
  } catch(error) {
    const message=String(error.message||"");
    const validation=message.includes("VALIDATION:");
    const notFound=message.includes("NOT_FOUND:") || message.includes("ARTICLE_NOT_FOUND") || message.includes("ARTICLE_VERSION_NOT_FOUND");
    const workflowErrors = {
      VERSION_NOT_APPROVED: "Esta versión todavía no cuenta con aprobación editorial.",
      VERSION_NOT_APPROVABLE: "El estado actual de esta versión no permite aprobarla.",
      VERSION_NOT_REJECTABLE: "El estado actual de esta versión no permite rechazarla.",
      REJECTION_REASON_REQUIRED: "Escribe el motivo del rechazo para dejar constancia editorial.",
      REJECTION_VERSION_NOT_LATEST: "Existe una versión más reciente. Recarga el documento antes de rechazar.",
      REJECTION_ACTOR_REQUIRED: "No se pudo identificar al administrador que realiza el rechazo.",
      APPROVAL_VERSION_NOT_LATEST: "Existe una versión más reciente. Recarga el documento antes de aprobar.",
      PUBLICATION_VERSION_NOT_LATEST: "Existe una versión más reciente. Recarga el documento antes de publicar.",
      MEDIA_RIGHTS_NOT_APPROVED: "La versión contiene recursos multimedia cuyos derechos todavía no están aprobados.",
      APPROVAL_ACTOR_REQUIRED: "No se pudo identificar al administrador que realiza la aprobación.",
      PUBLICATION_ACTOR_REQUIRED: "No se pudo identificar al administrador que realiza la publicación."
    };
    const workflowCode = Object.keys(workflowErrors).find(code => message.includes(code));
    const status = validation ? 422 : notFound ? 404 : workflowCode ? 409 : error.status || 500;
    return send(res,status,{
      error:{
        code:validation?"VALIDATION_ERROR":notFound?"NOT_FOUND":workflowCode||"EDITOR_SAVE_FAILED",
        message:validation||notFound?message.split(":").slice(1).join(":").trim():
          workflowCode?workflowErrors[workflowCode]:"No fue posible completar la operación editorial."
      }
    });
  }
};
