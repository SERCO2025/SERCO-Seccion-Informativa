"use strict";

const { randomUUID } = require("node:crypto");

const {
  validateResearchRequest,
  ResearchConfigurationError,
  ResearchProviderError
} = require("./gemini-research-provider");
const {
  TavilyConfigurationError,
  TavilySearchError
} = require("./tavily-search-provider");

const MAX_BODY_BYTES = 8192;

function send(res, statusCode, payload) {
  return res.status(statusCode).json(payload);
}

function parseBody(req) {
  const length = Number(req.headers && req.headers["content-length"]);
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) {
    const error = new Error("El cuerpo de la solicitud supera el límite permitido.");
    error.code = "BODY_TOO_LARGE";
    throw error;
  }
  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      const error = new Error("El cuerpo de la solicitud no contiene JSON válido.");
      error.code = "INVALID_JSON";
      throw error;
    }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    const error = new Error("Se esperaba un objeto JSON.");
    error.code = "INVALID_BODY";
    throw error;
  }
  return body;
}

function diagnosePublicSourceRelevance(sources, relevance) {
  if (!Array.isArray(sources) || !sources.length) return "SOURCE_RELEVANCE_NO_SOURCES";
  const ids = new Set();
  for (const source of sources) {
    if (!source || !Number.isInteger(source.id) || source.id < 1 || ids.has(source.id)) return "SOURCE_RELEVANCE_INVALID_SOURCE_IDS";
    ids.add(source.id);
  }
  if (!Array.isArray(relevance)) return "SOURCE_RELEVANCE_NOT_ARRAY";
  if (relevance.length !== ids.size) return "SOURCE_RELEVANCE_COVERAGE_MISMATCH";
  const allowed = new Set(["direct", "related_insufficient", "irrelevant"]);
  const seen = new Set();
  for (const item of relevance) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return "SOURCE_RELEVANCE_INVALID_ITEM";
    if (!Number.isInteger(item.sourceId) || !ids.has(item.sourceId)) return "SOURCE_RELEVANCE_SOURCE_ID_MISMATCH";
    if (seen.has(item.sourceId)) return "SOURCE_RELEVANCE_DUPLICATE_SOURCE_ID";
    seen.add(item.sourceId);
    if (!allowed.has(item.classification)) return "SOURCE_RELEVANCE_INVALID_CLASSIFICATION";
    if (typeof item.reason !== "string" || item.reason.trim().length < 12 || item.reason.trim().length > 500) return "SOURCE_RELEVANCE_INVALID_REASON";
  }
  return relevance.some((item) => item.classification === "direct") ? null : "NO_DIRECTLY_RELEVANT_SOURCE";
}
function createResearchHttpHandler(provider, options = {}) {
  if (!provider || typeof provider.research !== "function") {
    throw new TypeError("Se requiere un proveedor con el método research().");
  }

  return async function researchHttpHandler(req, res) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return send(res, 405, { error: { code: "METHOD_NOT_ALLOWED", message: "Este recurso solo acepta POST." } });
    }

    let query;
    try {
      const body = parseBody(req);
      query = validateResearchRequest(body);
    } catch (error) {
      const status = error.code === "BODY_TOO_LARGE" ? 413 : 400;
      return send(res, status, { error: { code: error.code || "INVALID_REQUEST", message: error.message } });
    }

    const requestId = randomUUID();
    const platformRequestId = typeof (req.headers && req.headers["x-vercel-id"]) === "string"
      ? req.headers["x-vercel-id"].slice(0, 160)
      : null;
    let reservation = null;
    if (typeof options.beforeResearch === "function") {
      try {
        reservation = await options.beforeResearch(req, query);
        if (reservation && reservation.allowed === false) {
          const now = Date.now();
          const nextQuotaWindow = (Math.floor(now / 3600000) + 1) * 3600000;
          const retryAfterSeconds = Math.max(1, Math.ceil((nextQuotaWindow - now) / 1000));
          res.setHeader("Retry-After", String(retryAfterSeconds));
          return send(res, 429, {
            error: {
              code: "PUBLIC_RATE_LIMITED",
              message: "Se alcanzó el límite temporal de investigaciones. La cuota se renueva al inicio de la siguiente hora; vuelve a intentarlo entonces."
            }
          });
        }
      } catch (error) {
        console.error("[research:http] quota_reservation_failed", {
          requestId,
          platformRequestId,
          name: error && error.name,
          code: error && error.code
        });
        return send(res, 503, {
          error: {
            code: error && error.code === "PUBLIC_RATE_LIMIT_NOT_CONFIGURED"
              ? error.code
              : "PUBLIC_RATE_LIMIT_UNAVAILABLE",
            message: "La investigación externa no está disponible temporalmente."
          }
        });
      }
    }

    try {
      console.info("[research:http] request_accepted", { requestId, platformRequestId });
      const result = await provider.research({ query, requestId, platformRequestId });
      if (reservation && reservation.reservationId && typeof options.onResearchSuccess === "function") {
        try {
          await options.onResearchSuccess(reservation, result);
          console.info("[research:http] quota_reservation_completed", { requestId, platformRequestId });
        } catch (completionError) {
          console.error("[research:http] quota_completion_failed", {
            name: completionError && completionError.name,
            code: completionError && completionError.code
          });
        }
      }
      const researchSources = Array.isArray(result.sources) ? result.sources : [];
      const synthesisUnavailable = result.status === "sources_only" &&
        result.fallbackReason === "all_ai_providers_unavailable" &&
        !Array.isArray(result.sourceRelevance);
      const shouldValidateSourceRelevance = result.status === "completed" || (researchSources.length > 0 && !synthesisUnavailable);
      const sourceRelevanceValidationCode = shouldValidateSourceRelevance
        ? diagnosePublicSourceRelevance(researchSources, result.sourceRelevance)
        : null;
      const sourceRelevanceSchemaValid = sourceRelevanceValidationCode === null || sourceRelevanceValidationCode === "NO_DIRECTLY_RELEVANT_SOURCE";
      const sourceRelevanceHasDirectSource = sourceRelevanceValidationCode === null;
      const verificationIsIndependent = result.status === "completed" &&
        result.verification && result.verification.passed === true &&
        typeof result.answerProvider === "string" &&
        typeof result.verification.provider === "string" &&
        result.verification.provider !== result.answerProvider &&
        result.verification.method === "independent_model_and_exact_quote_check";
      const invalidSourceRelevance = !sourceRelevanceSchemaValid && (researchSources.length > 0 || verificationIsIndependent);
      const noDirectlyRelevantSources = sourceRelevanceValidationCode === "NO_DIRECTLY_RELEVANT_SOURCE";
      const independentlyVerified = verificationIsIndependent && sourceRelevanceHasDirectSource;
      const publicStatus = (invalidSourceRelevance && result.status === "completed") || noDirectlyRelevantSources ? "sources_only" :
        independentlyVerified ? "completed" :
        result.status === "completed" ? "verification_failed" : result.status;
      const noRelevantSources = publicStatus === "sources_only" && !invalidSourceRelevance &&
        (result.fallbackReason === "no_relevant_research_source" || noDirectlyRelevantSources);
      const publicSources = sourceRelevanceSchemaValid && sourceRelevanceHasDirectSource
        ? researchSources.filter((source) =>
          (result.sourceRelevance || []).some((item) => item.sourceId === source.id && item.classification === "direct"))
        : [];
      console.info("[research:http] request_completed", {
        requestId,
        platformRequestId,
        sourceCount: Array.isArray(result.sources) ? result.sources.length : 0,
        persistence: result.persistence || "unknown",
        independentlyVerified
      });
      return send(res, 200, {
        requestId,
        status: publicStatus,
        query: result.query,
        answerProvider: typeof result.answerProvider === "string" ? result.answerProvider : null,
        model: typeof result.model === "string" ? result.model : null,
        ...(independentlyVerified ? {
          visitorAnswer: result.visitorAnswer,
          expandedAnswer: result.expandedAnswer
        } : {}),
        ...(invalidSourceRelevance ? {
          fallbackReason: "source_relevance_invalid",
          message: "No se pudo validar la clasificación de pertinencia de las fuentes. La respuesta y sus referencias quedaron bloqueadas; los materiales se conservan para revisión editorial."
        } : {}),
        ...(noRelevantSources ? {
          fallbackReason: "no_relevant_research_source",
          message: "La búsqueda no encontró fuentes directamente pertinentes. Los resultados descartados se conservaron únicamente en el expediente privado para revisión editorial; no se muestran como referencias al visitante."
        } : {}),
        ...(synthesisUnavailable ? {
          fallbackReason: "all_ai_providers_unavailable",
          message: "La búsqueda recuperó fuentes, pero los servicios de IA no pudieron completar la síntesis ni la clasificación de pertinencia. No se muestran fuentes ni respuesta; el expediente quedó reservado para revisión editorial."
        } : {}),
        ...(publicStatus === "verification_failed" && !invalidSourceRelevance ? {
          message: result.verification && [
            "VERIFIER_ALL_PROVIDERS_FAILED",
            "VERIFIER_PROVIDER_UNAVAILABLE",
            "VERIFIER_DEADLINE_EXCEEDED",
            "VERIFIER_EXECUTION_FAILED"
          ].includes(result.verification.code)
            ? "La respuesta se generó, pero no fue posible completar la verificación independiente por indisponibilidad temporal de los verificadores. Se conservaron las fuentes para revisión."
            : "La síntesis no superó la verificación independiente. Se conservaron las fuentes para revisión."
        } : {}),
        sources: invalidSourceRelevance || noRelevantSources || synthesisUnavailable ? [] : publicSources.map((source) => ({
          id: source.id,
          url: source.url,
          title: source.title,
          publishedDate: source.publishedDate || null,
          score: typeof source.score === "number" ? source.score : null,
          excerpt: source.excerpt || ""
        })),
        sourceCount: result.sourceCount || 0,
        persistence: result.persistence || "unknown",
        publication: result.publication || null,
        indexedChunks: result.indexedChunks || 0
      });
    } catch (error) {
      if (reservation && reservation.reservationId && typeof options.onResearchFailure === "function") {
        try {
          await options.onResearchFailure(reservation, error);
          console.info("[research:http] quota_released_after_failure", { requestId, platformRequestId });
        } catch (releaseError) {
          console.error("[research:http] quota_release_failed", {
            name: releaseError && releaseError.name,
            code: releaseError && releaseError.code
          });
        }
      }
      console.error("[research:http] request_failed", {
        requestId,
        platformRequestId,
        name: error && error.name,
        code: error && typeof error.code === "string" ? error.code : "UNCLASSIFIED_ERROR"
      });
      if (error instanceof ResearchConfigurationError || error instanceof TavilyConfigurationError) {
        return send(res, 503, {
          error: {
            code: error.code,
            requestId,
            message: "El servicio de investigación no está configurado correctamente."
          }
        });
      }
      if (error instanceof ResearchProviderError || error instanceof TavilySearchError) {
        // El 429 público queda reservado al rate limiter de SERCO. Un límite del proveedor
        // externo es una indisponibilidad temporal y no debe mostrarse como cuota del visitante.
        const providerLimited = error.code === "RESEARCH_RATE_LIMITED";
        const status = providerLimited ? 503 : 502;
        return send(res, status, {
          error: {
            code: providerLimited ? "RESEARCH_PROVIDER_RATE_LIMITED" : error.code,
            requestId,
            message: "No fue posible completar la investigación en este momento."
          }
        });
      }
      return send(res, 500, { error: { code: "INTERNAL_ERROR", requestId, message: "Ocurrió un error interno." } });
    }
  };
}

module.exports = { createResearchHttpHandler, parseBody, MAX_BODY_BYTES };
