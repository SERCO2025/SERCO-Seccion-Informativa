"use strict";

const { createTavilySearchProvider } = require("../src/services/research/tavily-search-provider");
const { createSequentialResearchProvider, createProviderAdapters, validateDefinitionOpening } = require("../src/services/research/sequential-research-provider");
const { createClaimEvidenceVerifier } = require("../src/services/research/claim-evidence-verifier");
const { createResearchHttpHandler } = require("../src/services/research/research-http-handler");
const { createArticlePersistence } = require("../src/services/editor/article-persistence");
const { createPublicRateLimiter } = require("../src/services/security/public-api-rate-limiter");
const { getCitationOrder } = require("../src/services/research/citation-order");
const { discoverPublisherMediaCandidates } = require("../src/services/publisher/media-candidate-discovery");

const tavilySearchProvider = createTavilySearchProvider();
// Reserva hasta 51 segundos para síntesis secuencial dentro del máximo de 60 segundos de Vercel.
// Gemini recibe 25 segundos con razonamiento MEDIUM; Groq conserva su límite breve y Cloudflare queda como último respaldo.
const researchAdapters = createProviderAdapters({ geminiThinkingLevel: "MEDIUM", geminiTimeoutMs: 25000, groqTimeoutMs: 8000, cloudflareTimeoutMs: 22000 });
const provider = createSequentialResearchProvider({ searchProvider: tavilySearchProvider, providers: researchAdapters });
// La verificación usa un modelo Gemini Flash-Lite separado de la síntesis,
// también con razonamiento MEDIUM para profundizar la revisión independiente.
const verifierAdapters = createProviderAdapters({
  geminiModel: "gemini-3.5-flash-lite",
  geminiThinkingLevel: "MEDIUM",
  geminiTimeoutMs: 18000,
  cloudflareTimeoutMs: 18000
});
// Los verificadores siguen siendo independientes del proveedor que redactó la síntesis.
// Si ninguno responde dentro del presupuesto, el expediente permanece privado.
const claimEvidenceVerifier = createClaimEvidenceVerifier({
  providers: [verifierAdapters.find((item) => item.provider === "gemini"), verifierAdapters.find((item) => item.provider === "cloudflare-workers-ai")].filter(Boolean),
  perProviderTimeoutMs: 18000,
  totalTimeoutMs: 30000
});
const persistence = createArticlePersistence();

function escapeHtml(value) {
  return String(value || "").replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[char]));
}

function reportToHtml(report) {
  const lines = String(report || "").split(/\r?\n/);
  const output = [];
  let list = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) { if (list) { output.push("</ul>"); list = false; } continue; }
    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    const bullet = line.match(/^[-*]\s+(.+)$/);
    if (heading) { if (list) { output.push("</ul>"); list = false; } const level = Math.min(4, heading[1].length + 1); output.push("<h" + level + ">" + escapeHtml(heading[2]) + "</h" + level + ">"); }
    else if (bullet) { if (!list) { output.push("<ul>"); list = true; } output.push("<li>" + escapeHtml(bullet[1]) + "</li>"); }
    else { if (list) { output.push("</ul>"); list = false; } output.push("<p>" + escapeHtml(line) + "</p>"); }
  }
  if (list) output.push("</ul>");
  return output.join("\n");
}

function summaryFromReport(report, query) {
  const plain = String(report || "").replace(/[#*\x60_>]/g, " ").replace(/\s+/g, " ").trim();
  const summary = plain.split(/(?<=[.!?])\s+/).slice(0, 3).join(" ").slice(0, 650);
  return summary.length >= 30 ? summary : ("Investigación documental sobre " + query + ". " + plain).slice(0, 650);
}

function sanitizeDiagnosticMessage(error) {
  return String(error && error.message || "")
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")
    .replace(/(service[_-]?role|secret|api[_-]?key|token)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .slice(0, 500);
}

function buildPartialResearchReport(result, verification = null) {
  const verificationUnavailable = verification && [
    "VERIFIER_ALL_PROVIDERS_FAILED",
    "VERIFIER_PROVIDER_UNAVAILABLE",
    "VERIFIER_DEADLINE_EXCEEDED",
    "VERIFIER_EXECUTION_FAILED"
  ].includes(verification.code);
  const lines = [
    "# Expediente parcial de investigación",
    "",
    "Consulta: " + result.query,
    "",
    result.status === "verification_failed"
      ? verificationUnavailable
        ? "Estado: la síntesis se generó, pero no fue posible completar la verificación independiente por indisponibilidad temporal de los verificadores."
        : "Estado: la síntesis se generó, pero no superó la verificación independiente de afirmaciones y citas."
      : result.fallbackReason === "no_relevant_research_source"
        ? "Estado: las fuentes recuperadas fueron evaluadas y ninguna resultó directamente pertinente; no se elaboró una respuesta sustantiva."
        : "Estado: Tavily recuperó fuentes, pero ninguno de los proveedores de síntesis completó una explicación validada.",
    "Este expediente conserva la evidencia disponible y los intentos técnicos. No constituye una respuesta aprobada ni habilitada para recuperación.",
    "",
    "## Fuentes recuperadas"
  ];
  for (const source of result.sources || []) {
    lines.push(
      "",
      "### [" + source.id + "] " + source.title,
      "URL: " + source.url,
      "Extracto: " + (source.excerpt || "No disponible"),
      source.extractedContent ? "Contenido extraído: " + source.extractedContent : "Contenido completo: no disponible."
    );
  }
  lines.push("", "## Intentos de síntesis");
  for (const attempt of result.providerAttempts || []) {
    lines.push("- " + attempt.provider + " (" + (attempt.model || "modelo no especificado") + "): " +
      (attempt.code || "PROVIDER_ERROR") + (attempt.subcode ? " / " + attempt.subcode : ""));
  }
  return lines.join("\n");
}

function buildCompletedPublicHtml(result) {
  return [
    "<h2>Respuesta inicial</h2>",
    reportToHtml(result.visitorAnswer),
    "<h2>Explicación ampliada</h2>",
    reportToHtml(result.expandedAnswer)
  ].join("\n");
}

function mapResearchSources(sources) {
  return (Array.isArray(sources) ? sources : [])
    .filter((source) => source && source.url && source.title)
    .map((source, index) => ({
      title: source.title,
      source_type: "website",
      source_url: source.url,
      published_date: /^\d{4}-\d{2}-\d{2}$/.test(String(source.publishedDate || "")) ? source.publishedDate : null,
      metadata: {
        citation_order: getCitationOrder(source, index),
        score: typeof source.score === "number" ? source.score : null,
        excerpt: source.excerpt || "",
        extracted_content: source.extractedContent || "",
        evidence_origin: source.evidenceOrigin || "tavily_search_excerpt"
      }
    }));
}

function diagnosePersistedSourceRelevance(sources, value) {
  if (!Array.isArray(sources) || !sources.length) return "SOURCE_RELEVANCE_NO_SOURCES";
  const sourceIds = new Set();
  for (const source of sources) {
    if (!source || !Number.isInteger(source.id) || source.id < 1 || sourceIds.has(source.id)) {
      return "SOURCE_RELEVANCE_INVALID_SOURCE_IDS";
    }
    sourceIds.add(source.id);
  }
  if (!Array.isArray(value)) return "SOURCE_RELEVANCE_NOT_ARRAY";
  if (value.length !== sourceIds.size) return "SOURCE_RELEVANCE_COVERAGE_MISMATCH";
  const allowedClassifications = new Set(["direct", "related_insufficient", "irrelevant"]);
  const seen = new Set();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return "SOURCE_RELEVANCE_INVALID_ITEM";
    if (!Number.isInteger(item.sourceId) || !sourceIds.has(item.sourceId)) return "SOURCE_RELEVANCE_SOURCE_ID_MISMATCH";
    if (seen.has(item.sourceId)) return "SOURCE_RELEVANCE_DUPLICATE_SOURCE_ID";
    seen.add(item.sourceId);
    if (!allowedClassifications.has(item.classification)) return "SOURCE_RELEVANCE_INVALID_CLASSIFICATION";
    if (typeof item.reason !== "string" || item.reason.trim().length < 12 || item.reason.trim().length > 500) {
      return "SOURCE_RELEVANCE_INVALID_REASON";
    }
  }
  if (seen.size !== sourceIds.size) return "SOURCE_RELEVANCE_COVERAGE_MISMATCH";
  return value.some((item) => item.classification === "direct") ? null : "NO_DIRECTLY_RELEVANT_SOURCE";
}

function createPersistingResearchProvider(researchProvider, articlePersistence, options = {}) {
  if (!researchProvider || typeof researchProvider.research !== "function") {
    throw new TypeError("Se requiere un proveedor de investigación.");
  }
  if (!articlePersistence || typeof articlePersistence.save !== "function") {
    throw new TypeError("Se requiere un servicio de persistencia editorial.");
  }
  const now = typeof options.now === "function" ? options.now : () => new Date();
  const verifier = options.verifier || null;

  return {
    async research(input) {
      const requestStartedAt = Date.now();
      const requestId = typeof input?.requestId === "string" ? input.requestId : null;
      const result = await researchProvider.research(input);
      let verification = { passed: false, code: "NOT_VERIFIED", method: "independent_semantic_evidence_check", claims: [] };
      const verificationStartedAt = Date.now();
      if (result.status === "completed" && verifier && typeof verifier.verify === "function") {
        try {
          verification = await verifier.verify({
            query: result.query,
            answerProvider: result.answerProvider,
            visitorAnswer: result.visitorAnswer,
            expandedAnswer: result.expandedAnswer,
            claimEvidence: result.claimEvidence,
            sources: result.sources,
            // Reserva 5 segundos del límite de Vercel para persistencia y respuesta HTTP.
            timeoutMs: Math.max(0, 55000 - (Date.now() - requestStartedAt))
          });
        } catch (error) {
          verification = {
            passed: false,
            code: "VERIFIER_EXECUTION_FAILED",
            method: "independent_semantic_evidence_check",
            claims: [],
            errorCode: typeof error.code === "string" ? error.code : "VERIFIER_ERROR"
          };
        }
      }
      let verificationIsIndependent = verification.passed === true &&
        typeof verification.provider === "string" && verification.provider !== result.answerProvider &&
        verification.method === "independent_semantic_evidence_check";
      if (verification.passed === true && !verificationIsIndependent) {
        verification = { ...verification, passed: false, code: "VERIFIER_NOT_INDEPENDENT" };
      }
      const publishableVisitorAnswer = verificationIsIndependent && typeof verification.visitorAnswer === "string"
        ? verification.visitorAnswer
        : result.visitorAnswer;
      const finalDefinitionOpeningFailure = result.status === "completed"
        ? validateDefinitionOpening(result.query, publishableVisitorAnswer)
        : null;
      if (verificationIsIndependent && finalDefinitionOpeningFailure) {
        verification = {
          ...verification,
          passed: false,
          code: finalDefinitionOpeningFailure,
          definitionOpeningValidation: "failed"
        };
        verificationIsIndependent = false;
        console.warn("[research:verification] final_answer_definition_rejected", {
          requestId,
          code: finalDefinitionOpeningFailure
        });
      }
      const publishableExpandedAnswer = verificationIsIndependent && typeof verification.expandedAnswer === "string"
        ? verification.expandedAnswer
        : result.expandedAnswer;
      const verificationDurationMs = Date.now() - verificationStartedAt;
      const verificationAttempts = Array.isArray(verification.attempts)
        ? verification.attempts.map((attempt) => ({
          provider: attempt && attempt.provider || null,
          model: attempt && attempt.model || null,
          code: attempt && attempt.code || null,
          subcode: attempt && attempt.subcode || null,
          durationMs: Number.isFinite(attempt && attempt.durationMs) ? attempt.durationMs : null,
          timeoutMs: Number.isFinite(attempt && attempt.timeoutMs) ? attempt.timeoutMs : null
        }))
        : [];
      console.info("[research:verification] completed", {
        requestId,
        passed: verificationIsIndependent,
        code: verification.code || null,
        provider: verification.provider || null,
        model: verification.model || null,
        method: verification.method || null,
        errorCode: verification.errorCode || null,
        durationMs: verificationDurationMs,
        providerDurationMs: Number.isFinite(verification.durationMs) ? verification.durationMs : null,
        attempts: Array.isArray(verification.attempts)
          ? verification.attempts.map((attempt) => ({
            provider: attempt && attempt.provider || null,
            model: attempt && attempt.model || null,
            code: attempt && attempt.code || null,
            subcode: attempt && attempt.subcode || null,
            durationMs: Number.isFinite(attempt && attempt.durationMs) ? attempt.durationMs : null,
            timeoutMs: Number.isFinite(attempt && attempt.timeoutMs) ? attempt.timeoutMs : null
          }))
          : []
      });
      const researchSources = Array.isArray(result.sources) ? result.sources : [];
      const sourceRelevanceValidationCode = diagnosePersistedSourceRelevance(researchSources, result.sourceRelevance);
      const sourceRelevanceSchemaValid = sourceRelevanceValidationCode === null ||
        sourceRelevanceValidationCode === "NO_DIRECTLY_RELEVANT_SOURCE";
      const sourceRelevanceIsValid = sourceRelevanceValidationCode === null;
      const sourceRelevanceHasNoDirectSource = sourceRelevanceValidationCode === "NO_DIRECTLY_RELEVANT_SOURCE";
      const sourceRelevanceById = new Map(
        (Array.isArray(result.sourceRelevance) ? result.sourceRelevance : [])
          .filter((item) => item && typeof item === "object" && !Array.isArray(item))
          .map((item) => [item.sourceId, item])
      );
      const directlyRelevantSources = sourceRelevanceIsValid
        ? researchSources.filter((source) => sourceRelevanceById.get(source.id)?.classification === "direct")
        : [];
      const completed = result.status === "completed" && verificationIsIndependent && sourceRelevanceIsValid;
      const verificationStatus = completed
        ? "completed"
        : result.status === "completed" && !verificationIsIndependent
          ? "verification_failed"
          : "sources_only";
      // Las fuentes sin clasificación íntegra se conservan en la ficha de revisión,
      // pero nunca habilitan recuperación ni selección de multimedia.
      const editorialSources = sourceRelevanceSchemaValid && sourceRelevanceIsValid
        ? directlyRelevantSources
        : researchSources;
      const sources = mapResearchSources(editorialSources);
      const mediaCandidates = sourceRelevanceIsValid
        ? discoverPublisherMediaCandidates(directlyRelevantSources, {
          topic: result.query,
          query: result.query,
          focus: result.query
        })
        : [];
      const internalReport = result.status === "completed"
        ? String(result.internalReport || "")
        : buildPartialResearchReport(result, verification);

      console.info("[research:persistence] report_ready", {
        requestId,
        sourceCount: sources.length,
        status: verificationStatus
      });

      try {
        if (!sources.length) throw new Error("La investigación no devolvió fuentes bibliográficas registrables.");

        const sourceRelevanceInvalid = result.status === "completed" && !sourceRelevanceSchemaValid;
        const noDirectlyRelevantSource = result.status === "completed" && sourceRelevanceHasNoDirectSource;
        const publicContent = completed
          ? buildCompletedPublicHtml({
            ...result,
            visitorAnswer: publishableVisitorAnswer,
            expandedAnswer: publishableExpandedAnswer
          }) + (verification.partial
            ? reportToHtml("Nota de verificación: se muestran únicamente las afirmaciones con respaldo suficiente. Se omitieron " +
              String(verification.partialCount || 0) + " afirmaciones parcialmente respaldadas y " +
              String(verification.unsupportedCount || 0) + " sin respaldo suficiente.")
            : "")
          : reportToHtml([
            "# Expediente pendiente de elaboración editorial",
            "",
            sourceRelevanceInvalid
              ? "La síntesis no se habilitó porque la clasificación de pertinencia de las fuentes falta, está incompleta o no coincide con las fuentes recuperadas. Se conservaron los materiales para revisión editorial; no se habilitó recuperación ni multimedia."
              : noDirectlyRelevantSource
                ? "La clasificación de las fuentes se completó, pero ninguna resultó directamente pertinente. No se elaboró una respuesta sustantiva ni se habilitó recuperación o multimedia."
                : verificationStatus === "verification_failed"
              ? (verification.code && [
                "VERIFIER_ALL_PROVIDERS_FAILED",
                "VERIFIER_PROVIDER_UNAVAILABLE",
                "VERIFIER_DEADLINE_EXCEEDED",
                "VERIFIER_EXECUTION_FAILED"
              ].includes(verification.code)
                ? "La síntesis se generó, pero no fue posible completar la verificación independiente porque los servicios verificadores no respondieron. No se habilitó para recuperación."
                : "La síntesis se generó, pero no superó la verificación independiente de afirmaciones y citas.")
              : result.fallbackReason === "no_relevant_research_source"
                ? "Las fuentes recuperadas no resultaron directamente pertinentes para la consulta. Se conservaron para revisión editorial, pero no se elaboró una respuesta sustantiva."
                : "La búsqueda externa recuperó fuentes, pero la síntesis de IA no pudo completarse.",
            "El expediente y los extractos se conservaron en el registro privado de investigación.",
            "Esta ficha no es una explicación validada y no está habilitada para recuperación por el asistente."
          ].join("\n"));
        const summarySource = completed
          ? publishableVisitorAnswer + (verification.partial ? " Algunas afirmaciones se omitieron por respaldo parcial o insuficiente." : "")
          : "Expediente parcial de investigación externa sobre " + result.query +
            (sourceRelevanceInvalid
              ? ". La clasificación de pertinencia de las fuentes no es íntegra; el contenido quedó bloqueado para recuperación y multimedia."
              : noDirectlyRelevantSource
                ? ". Ninguna fuente recuperada resultó directamente pertinente; no se habilitó recuperación ni multimedia."
                : verificationStatus === "verification_failed"
              ? (verification.code && [
                "VERIFIER_ALL_PROVIDERS_FAILED",
                "VERIFIER_PROVIDER_UNAVAILABLE",
                "VERIFIER_DEADLINE_EXCEEDED",
                "VERIFIER_EXECUTION_FAILED"
              ].includes(verification.code)
                ? ". No fue posible completar la verificación independiente por indisponibilidad temporal de los verificadores; no se habilitó para recuperación."
                : ". La síntesis no superó la verificación independiente y no se habilitó para recuperación.")
              : result.fallbackReason === "no_relevant_research_source"
                ? ". Las fuentes recuperadas no fueron directamente pertinentes; se conservaron para revisión editorial sin elaborar una respuesta sustantiva."
                : ". Las fuentes se conservaron para revisión editorial; la síntesis de IA no pudo completarse.");
        const researchDate = now().toISOString();

        console.info("[research:persistence] save_started", {
          requestId,
          sourceCount: sources.length,
          researchStatus: verificationStatus
        });

        const saved = await articlePersistence.save({
          requestId,
          document: {
            title: ("Investigación: " + result.query).slice(0, 240),
            summary: summaryFromReport(summarySource, result.query),
            content_type: "research",
            content_html: publicContent,
            status: "review",
            author_name: "SERCO · Investigación asistida por IA",
            origin: "ai_research",
            specialty: "Investigación e innovación",
            categories: ["Investigación e innovación", "Investigación técnica"],
            tags: ["Investigación IA", "Fuentes externas", ...String(result.query).split(/\s+/).filter((word) => word.length > 3).slice(0, 8)],
            sources,
            assets: [],
            relations: [],
            featured: false,
            ai_retrieval_enabled: completed,
            ...(completed ? {
              visitorAnswer: publishableVisitorAnswer,
              expandedAnswer: publishableExpandedAnswer
            } : {}),
            search_metadata: {
              title: result.query,
              description: summaryFromReport(summarySource, result.query),
              query: result.query,
              research_status: verificationStatus
            },
            editorial_metadata: {
              provider: result.provider || "tavily",
              model: result.model || null,
              research_date: researchDate,
              external_research: true,
              research_status: verificationStatus,
              synthesis_completed: result.status === "completed",
              independent_verification_passed: completed,
              source_count: sources.length,
              recovered_source_count: Array.isArray(result.sources) ? result.sources.length : 0,
              directly_relevant_source_count: directlyRelevantSources.length,
              source_relevance_valid: sourceRelevanceSchemaValid,
              source_relevance_has_direct_source: sourceRelevanceIsValid,
              source_relevance_validation_code: sourceRelevanceValidationCode,
              review_reason: sourceRelevanceInvalid
                ? "SOURCE_RELEVANCE_INVALID"
                : noDirectlyRelevantSource ? "NO_DIRECTLY_RELEVANT_SOURCE" : null,
              media_candidate_count: mediaCandidates.length
            },
            _research_private: {
              research_status: verificationStatus,
              verification: {
                passed: verificationIsIndependent,
                code: verification.code || null,
                provider: verification.provider || null,
                model: verification.model || null,
                method: verification.method || null,
                partial: verification.partial === true,
                supportedCount: Number.isInteger(verification.supportedCount) ? verification.supportedCount : null,
                partialCount: Number.isInteger(verification.partialCount) ? verification.partialCount : null,
                unsupportedCount: Number.isInteger(verification.unsupportedCount) ? verification.unsupportedCount : null,
                claims: Array.isArray(verification.claims) ? verification.claims : [],
                attempts: Array.isArray(verification.attempts) ? verification.attempts : []
              },
              internal_report: internalReport,
              internal_report_html: reportToHtml(internalReport),
              visitor_answer: String(result.visitorAnswer || ""),
              expanded_answer: String(result.expandedAnswer || ""),
              claim_evidence: Array.isArray(result.claimEvidence) ? result.claimEvidence : [],
              source_relevance: Array.isArray(result.sourceRelevance) ? result.sourceRelevance : [],
              source_relevance_validation: {
                valid: sourceRelevanceSchemaValid,
                has_direct_source: sourceRelevanceIsValid,
                code: sourceRelevanceValidationCode
              },
              sources_snapshot: (Array.isArray(result.sources) ? result.sources : []).map((source) => ({
                id: source.id,
                title: source.title,
                url: source.url,
                published_date: source.publishedDate || null,
                score: source.score,
                excerpt: source.excerpt || "",
                extracted_content: source.extractedContent || "",
                evidence_text: source.evidenceText || source.excerpt || "",
                evidence_origin: source.evidenceOrigin || "tavily_search_excerpt",
                images: Array.isArray(source.images) ? source.images.slice(0, 12) : [],
                relevance_classification: sourceRelevanceById.get(source.id)?.classification || null,
                relevance_reason: sourceRelevanceById.get(source.id)?.reason || null
              })),
              provider_attempts: Array.isArray(result.providerAttempts) ? result.providerAttempts : [],
              research_metadata: {
                query: result.query,
                provider: result.provider || "tavily",
                answer_provider: result.answerProvider || null,
                model: result.model || null,
                search_provider: result.searchProvider || "tavily",
                search_request_id: result.searchRequestId || null,
                search_queries: Array.isArray(result.searchQueries) ? result.searchQueries : [],
                search_usage: result.searchUsage || null,
                claim_evidence_method: result.claimEvidenceMethod || null,
                source_relevance_valid: sourceRelevanceSchemaValid,
                source_relevance_has_direct_source: sourceRelevanceIsValid,
                source_relevance_validation_code: sourceRelevanceValidationCode,
                verification_provider: verification.provider || null,
                verification_model: verification.model || null,
                verification_method: verification.method || null,
                verification_code: verification.code || null,
                verification_error_code: verification.errorCode || null,
                verification_duration_ms: verificationDurationMs,
                verification_attempts: verificationAttempts,
                media_candidates: mediaCandidates,
                researched_at: researchDate
              }
            }
          }
        });

        if (!saved || !saved.saved || typeof saved.saved.article_id !== "string" ||
            typeof saved.saved.public_id !== "string" || !Number.isInteger(saved.saved.version_number) ||
            !Number.isInteger(saved.chunk_count)) {
          const persistenceError = new Error("PERSISTENCE_RESPONSE_INVALID");
          persistenceError.code = "PERSISTENCE_RESPONSE_INVALID";
          throw persistenceError;
        }

        console.info("[research:persistence] save_completed", {
          requestId,
          responseValid: true,
          indexedChunks: saved.chunk_count,
          researchStatus: verificationStatus
        });

        return {
          ...result,
          ...(completed ? {
            visitorAnswer: publishableVisitorAnswer,
            expandedAnswer: publishableExpandedAnswer
          } : {}),
          status: verificationStatus,
          mediaCandidates: completed ? mediaCandidates : [],
          verification: {
            passed: verification.passed === true,
            code: verification.code || null,
            provider: verification.provider || null,
            model: verification.model || null,
            method: verification.method || null,
            partial: verification.partial === true,
            supportedCount: Number.isInteger(verification.supportedCount) ? verification.supportedCount : null,
            partialCount: Number.isInteger(verification.partialCount) ? verification.partialCount : null,
            unsupportedCount: Number.isInteger(verification.unsupportedCount) ? verification.unsupportedCount : null
          },
          persistence: completed ? "saved_for_review" : "saved_partial_for_review",
          publication: {
            id: saved.saved.article_id,
            publicId: saved.saved.public_id,
            version: saved.saved.version_number
          },
          indexedChunks: saved.chunk_count
        };
      } catch (error) {
        console.error("[research:persistence] save_failed", {
          requestId,
          name: error && error.name,
          code: error && error.code,
          message: sanitizeDiagnosticMessage(error)
        });
        return {
          ...result,
          persistence: "failed",
          persistenceMessage: "La investigación se recuperó, pero no pudo registrarse en el expediente editorial."
        };
      }
    }
  };
}

const persistingProvider = createPersistingResearchProvider(provider, persistence, { verifier: claimEvidenceVerifier });
const rateLimiter = createPublicRateLimiter();
const handler = createResearchHttpHandler(persistingProvider, {
  // La consulta ya fue validada por el handler antes de reservar cuota.
  beforeResearch: (req) => rateLimiter.reserve(req, "research"),
  // Una investigación recuperada conserva su cuota aunque su síntesis quede pendiente.
  onResearchSuccess: (reservation) => rateLimiter.complete(reservation.reservationId),
  // Una investigación fallida antes de obtener un resultado devuelve la reserva.
  onResearchFailure: (reservation) => rateLimiter.release(reservation.reservationId)
});

module.exports = async function publicResearchApi(req, res) {
  res.setHeader("Cache-Control", "no-store");
  return handler(req, res);
};

module.exports.createPersistingResearchProvider = createPersistingResearchProvider;
module.exports.buildPartialResearchReport = buildPartialResearchReport;
module.exports.buildCompletedPublicHtml = buildCompletedPublicHtml;