"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createResearchHttpHandler } = require("../src/services/research/research-http-handler");
const { createGeminiResearchProvider } = require("../src/services/research/gemini-research-provider");

function responseRecorder() {
  return {
    statusCode: null,
    headers: {},
    payload: null,
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
}

test("rechaza métodos distintos de POST", async () => {
  const handler = createResearchHttpHandler({ async research() { return {}; } });
  const res = responseRecorder();
  await handler({ method: "GET", headers: {}, body: {} }, res);
  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.Allow, "POST");
});

test("rechaza cuerpo JSON inválido y exceso de tamaño", async () => {
  const handler = createResearchHttpHandler({ async research() { return {}; } });
  const invalid = responseRecorder();
  await handler({ method: "POST", headers: {}, body: "{" }, invalid);
  assert.equal(invalid.statusCode, 400);
  const large = responseRecorder();
  await handler({ method: "POST", headers: { "content-length": "8193" }, body: {} }, large);
  assert.equal(large.statusCode, 413);
});

test("envía consulta al proveedor y devuelve las respuestas pública y ampliada", async () => {
  let received;
  const handler = createResearchHttpHandler({
    async research(input) {
      received = input;
      return {
        status: "completed",
        answerProvider: "gemini",
        model: "gemini-3.8-flash",
        verification: { passed: true, provider: "groq", method: "independent_model_and_exact_quote_check" },
        query: input.query,
        visitorAnswer: "Respuesta breve",
        expandedAnswer: "Respuesta ampliada",
        sources: [{ id: 1, url: "https://example.org/concreto", title: "Especificaciones de concreto", excerpt: "Información técnica pertinente." }],
        sourceRelevance: [{ sourceId: 1, classification: "direct", reason: "La fuente aborda directamente la consulta técnica." }],
        sourceCount: 1,
        persistence: "not_configured"
      };
    }
  });
  const res = responseRecorder();
  await handler({
    method: "POST",
    headers: {},
    body: { query: "Investigar especificaciones de concreto" }
  }, res);
  assert.equal(received.query, "Investigar especificaciones de concreto");
  assert.match(received.requestId, /^[0-9a-f-]{36}$/i);
  assert.equal(received.platformRequestId, null);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.answerProvider, "gemini");
  assert.equal(res.payload.model, "gemini-3.8-flash");
  assert.equal(res.payload.visitorAnswer, "Respuesta breve");
  assert.equal(res.payload.expandedAnswer, "Respuesta ampliada");
  assert.equal(res.headers["Cache-Control"], "no-store");
});

test("no expone el contenido extraído interno de las páginas en la respuesta pública", async () => {
  const handler = createResearchHttpHandler({
    async research(input) {
      return {
        status: "completed",
        answerProvider: "gemini",
        verification: { passed: true, provider: "groq", method: "independent_model_and_exact_quote_check" },
        query: input.query,
        visitorAnswer: "Respuesta breve",
        expandedAnswer: "Respuesta ampliada",
        sources: [{
          id: 1,
          url: "https://example.org/source",
          title: "Fuente",
          publishedDate: "2026-11-01",
          score: 0.9,
          excerpt: "Extracto público",
          extractedContent: "Contenido interno extraído de la página",
          evidenceText: "Texto interno de evidencia",
          evidenceOrigin: "tavily_extract"
        }],
        sourceRelevance: [{ sourceId: 1, classification: "direct", reason: "La fuente aborda directamente la consulta técnica." }],
        sourceCount: 1
      };
    }
  });
  const res = responseRecorder();
  await handler({ method: "POST", headers: {}, body: { query: "Consulta válida" } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.sources[0].excerpt, "Extracto público");
  assert.equal(Object.hasOwn(res.payload.sources[0], "extractedContent"), false);
  assert.equal(Object.hasOwn(res.payload.sources[0], "evidenceText"), false);
  assert.equal(Object.hasOwn(res.payload.sources[0], "evidenceOrigin"), false);
});



test("informa cuando ninguna fuente es pertinente y conserva su clasificación editorial", async () => {
  const handler = createResearchHttpHandler({
    async research(input) {
      return {
        status: "sources_only",
        fallbackReason: "no_relevant_research_source",
        query: input.query,
        visitorAnswer: "No se encontró evidencia directamente pertinente.",
        sourceRelevance: [
          { sourceId: 1, classification: "irrelevant", reason: "La fuente trata de un apellido, no del concepto consultado." }
        ],
        sources: [{ id: 1, url: "https://example.org/persona", title: "Origen de un apellido", excerpt: "Extracto biográfico" }],
        sourceCount: 1
      };
    }
  });
  const res = responseRecorder();
  await handler({ method: "POST", headers: {}, body: { query: "¿Qué significa Trabe?" } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.status, "sources_only");
  assert.match(res.payload.message, /no encontró fuentes directamente pertinentes/);
  assert.equal(res.payload.fallbackReason, "no_relevant_research_source");
  assert.deepEqual(res.payload.sources, []);
  assert.equal(res.payload.sourceCount, 1);
  assert.equal(Object.hasOwn(res.payload, "sourceRelevance"), false);
  assert.equal(Object.hasOwn(res.payload, "visitorAnswer"), false);
});

test("distingue la falta de síntesis por indisponibilidad de IA de una clasificación inválida", async () => {
  const handler = createResearchHttpHandler({
    async research(input) {
      return {
        status: "sources_only",
        fallbackReason: "all_ai_providers_unavailable",
        query: input.query,
        sourceRelevance: null,
        sources: [{ id: 1, url: "https://example.org/source", title: "Fuente recuperada", excerpt: "Extracto conservado." }],
        sourceCount: 1,
        persistence: "saved_partial_for_review"
      };
    }
  });
  const res = responseRecorder();
  await handler({ method: "POST", headers: {}, body: { query: "Consulta técnica" } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.status, "sources_only");
  assert.equal(res.payload.fallbackReason, "all_ai_providers_unavailable");
  assert.match(res.payload.message, /no pudieron completar la síntesis ni la clasificación/i);
  assert.deepEqual(res.payload.sources, []);
  assert.equal(Object.hasOwn(res.payload, "visitorAnswer"), false);
  assert.equal(Object.hasOwn(res.payload, "expandedAnswer"), false);
});

test("bloquea respuestas y referencias si falta una clasificación de pertinencia íntegra", async () => {
  const scenarios = [
    { name: "clasificación ausente", configure(result) { delete result.sourceRelevance; } },
    { name: "cobertura incompleta", configure(result) { result.sourceRelevance = []; } },
    { name: "fuente no clasificada", configure(result) {
      result.sourceRelevance = [{ sourceId: 2, classification: "direct", reason: "La fuente aborda directamente la consulta técnica." }];
    } }
  ];
  for (const scenario of scenarios) {
    const handler = createResearchHttpHandler({
      async research(input) {
        const result = {
          status: "completed",
          answerProvider: "gemini",
          verification: { passed: true, provider: "groq", method: "independent_model_and_exact_quote_check" },
          query: input.query,
          visitorAnswer: "No debe salir",
          expandedAnswer: "Tampoco debe salir",
          sources: [
            { id: 1, url: "https://example.org/directa", title: "Fuente directa", excerpt: "Extracto público." },
            { id: 2, url: "https://example.net/otra", title: "Otra fuente", excerpt: "Otro extracto." }
          ],
          sourceCount: 2
        };
        scenario.configure(result);
        return result;
      }
    });
    const res = responseRecorder();
    await handler({ method: "POST", headers: {}, body: { query: "Consulta válida" } }, res);
    assert.equal(res.statusCode, 200, scenario.name);
    assert.equal(res.payload.status, "sources_only", scenario.name);
    assert.equal(res.payload.fallbackReason, "source_relevance_invalid", scenario.name);
    assert.match(res.payload.message, /clasificación de pertinencia/i, scenario.name);
    assert.deepEqual(res.payload.sources, [], scenario.name);
    assert.equal(Object.hasOwn(res.payload, "visitorAnswer"), false, scenario.name);
    assert.equal(Object.hasOwn(res.payload, "expandedAnswer"), false, scenario.name);
    assert.equal(Object.hasOwn(res.payload, "sourceRelevance"), false, scenario.name);
  }
});

test("publica únicamente fuentes directas cuando la clasificación completa es válida", async () => {
  const handler = createResearchHttpHandler({
    async research(input) {
      return {
        status: "completed",
        answerProvider: "gemini",
        verification: { passed: true, provider: "groq", method: "independent_model_and_exact_quote_check" },
        query: input.query,
        visitorAnswer: "Respuesta validada",
        expandedAnswer: "Ampliación validada",
        sources: [
          { id: 1, url: "https://example.org/directa", title: "Fuente directa", excerpt: "Extracto directo." },
          { id: 2, url: "https://example.net/irrelevante", title: "Fuente irrelevante", excerpt: "Extracto no pertinente." }
        ],
        sourceRelevance: [
          { sourceId: 1, classification: "direct", reason: "La fuente aborda directamente la consulta técnica." },
          { sourceId: 2, classification: "irrelevant", reason: "La fuente no aborda el concepto consultado." }
        ],
        sourceCount: 2
      };
    }
  });
  const res = responseRecorder();
  await handler({ method: "POST", headers: {}, body: { query: "Consulta válida" } }, res);
  assert.equal(res.payload.status, "completed");
  assert.equal(res.payload.visitorAnswer, "Respuesta validada");
  assert.deepEqual(res.payload.sources.map((source) => source.id), [1]);
});

test("bloquea las respuestas cuando la síntesis no tiene verificación independiente aprobada", async () => {
  const handler = createResearchHttpHandler({
    async research(input) {
      return {
        status: "verification_failed",
        verification: { passed: false, code: "VERIFIER_UNSUPPORTED_CLAIM" },
        query: input.query,
        visitorAnswer: "No debe salir",
        expandedAnswer: "Tampoco debe salir",
        sources: [{ id: 1, url: "https://example.org", title: "Fuente", excerpt: "Extracto" }],
        sourceRelevance: [{ sourceId: 1, classification: "direct", reason: "La fuente aborda directamente la consulta técnica." }],
        sourceCount: 1,
        persistence: "saved_partial_for_review"
      };
    }
  });
  const res = responseRecorder();
  await handler({ method: "POST", headers: {}, body: { query: "Consulta válida" } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.status, "verification_failed");
  assert.equal(Object.hasOwn(res.payload, "visitorAnswer"), false);
  assert.equal(Object.hasOwn(res.payload, "expandedAnswer"), false);
  assert.equal(res.payload.sources.length, 1);
  assert.match(res.payload.message, /verificación independiente/);
});

test("no expone fuentes de revisión sin clasificación de pertinencia", async () => {
  const handler = createResearchHttpHandler({
    async research(input) {
      return {
        status: "sources_only",
        query: input.query,
        sources: [{ id: 1, url: "https://example.org/source", title: "Fuente sin clasificar", excerpt: "Extracto." }],
        sourceCount: 1,
        persistence: "saved_partial_for_review"
      };
    }
  });
  const res = responseRecorder();
  await handler({ method: "POST", headers: {}, body: { query: "Consulta válida" } }, res);
  assert.equal(res.payload.status, "sources_only");
  assert.equal(res.payload.fallbackReason, "source_relevance_invalid");
  assert.deepEqual(res.payload.sources, []);
  assert.match(res.payload.message, /clasificación de pertinencia/i);
});

test("bloquea defensivamente un resultado marcado completed sin verification.passed", async () => {
  const handler = createResearchHttpHandler({
    async research(input) {
      return {
        status: "completed",
        query: input.query,
        visitorAnswer: "No debe salir",
        expandedAnswer: "Tampoco debe salir",
        sources: [],
        sourceCount: 0
      };
    }
  });
  const res = responseRecorder();
  await handler({ method: "POST", headers: {}, body: { query: "Consulta válida" } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.status, "verification_failed");
  assert.equal(Object.hasOwn(res.payload, "visitorAnswer"), false);
  assert.equal(Object.hasOwn(res.payload, "expandedAnswer"), false);
});

test("reserva HTTP 429 para el límite público y devuelve 503 si Gemini está limitado", async () => {
  const { ResearchProviderError } = require("../src/services/research/gemini-research-provider");
  const handler = createResearchHttpHandler({
    async research() {
      throw new ResearchProviderError("Gemini agotó su cuota", "RESEARCH_RATE_LIMITED");
    }
  });
  const res = responseRecorder();
  await handler({ method: "POST", headers: {}, body: { query: "Investigar especificaciones de concreto" } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.payload.error.code, "RESEARCH_PROVIDER_RATE_LIMITED");
  assert.equal(res.payload.error.message.includes("cuota"), false);
});

test("responde 503 si falta configurar la clave de Gemini", async () => {
  const provider = createGeminiResearchProvider({ apiKey: "", fetchImpl: async () => { throw new Error("No debe llamar"); } });
  const handler = createResearchHttpHandler(provider);
  const res = responseRecorder();
  await handler({ method: "POST", headers: {}, body: { query: "Investigar especificaciones de concreto" } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.payload.error.code, "RESEARCH_NOT_CONFIGURED");
});

test("no expone detalles internos del proveedor", async () => {
  const handler = createResearchHttpHandler({
    async research() {
      const error = new Error("detalle privado de credencial");
      error.code = "RESEARCH_UPSTREAM_ERROR";
      const { ResearchProviderError } = require("../src/services/research/gemini-research-provider");
      throw new ResearchProviderError(error.message, error.code);
    }
  });
  const res = responseRecorder();
  await handler({ method: "POST", headers: {}, body: { query: "Investigar especificaciones de concreto" } }, res);
  assert.equal(res.statusCode, 502);
  assert.equal(res.payload.error.message.includes("credencial"), false);
});

test("reserva cuota después de validar la consulta", async () => {
  let reserved = 0;
  let researched = 0;
  const handler = createResearchHttpHandler({
    async research() { researched += 1; return {}; }
  }, {
    async beforeResearch() { reserved += 1; return { allowed: true, reservationId: "reservation-1" }; }
  });
  const invalid = responseRecorder();
  await handler({ method: "POST", headers: {}, body: { query: "x" } }, invalid);
  assert.equal(invalid.statusCode, 400);
  assert.equal(reserved, 0);
  assert.equal(researched, 0);

  const valid = responseRecorder();
  await handler({ method: "POST", headers: {}, body: { query: "Consulta válida" } }, valid);
  assert.equal(reserved, 1);
  assert.equal(researched, 1);
});

test("no inicia investigación cuando la reserva alcanza el límite público e informa cuándo reintentar", async () => {
  let researched = 0;
  const handler = createResearchHttpHandler({
    async research() { researched += 1; return {}; }
  }, {
    async beforeResearch() { return { allowed: false, reservationId: null }; }
  });
  const res = responseRecorder();
  await handler({ method: "POST", headers: {}, body: { query: "Consulta válida" } }, res);
  assert.equal(res.statusCode, 429);
  assert.equal(res.payload.error.code, "PUBLIC_RATE_LIMITED");
  assert.match(res.payload.error.message, /siguiente hora/);
  assert.ok(Number(res.headers["Retry-After"]) >= 1);
  assert.ok(Number(res.headers["Retry-After"]) <= 3600);
  assert.equal(researched, 0);
});

test("devuelve la reserva cuando el proveedor falla", async () => {
  let released = null;
  const { ResearchProviderError } = require("../src/services/research/gemini-research-provider");
  const handler = createResearchHttpHandler({
    async research() { throw new ResearchProviderError("Falla temporal", "RESEARCH_UPSTREAM_ERROR"); }
  }, {
    async beforeResearch() { return { allowed: true, reservationId: "reservation-2" }; },
    async onResearchFailure(reservation) { released = reservation.reservationId; }
  });
  const res = responseRecorder();
  await handler({ method: "POST", headers: {}, body: { query: "Consulta válida" } }, res);
  assert.equal(res.statusCode, 502);
  assert.equal(released, "reservation-2");
});

test("finaliza la reserva sin devolver cuota si la investigación se completó", async () => {
  let completed = 0;
  let released = 0;
  const handler = createResearchHttpHandler({
    async research(input) {
      return {
        status: "completed",
        answerProvider: "gemini",
        verification: { passed: true, provider: "groq", method: "independent_model_and_exact_quote_check" },
        query: input.query,
        visitorAnswer: "Respuesta",
        expandedAnswer: "Ampliación",
        sources: [{ id: 1, url: "https://example.org/concreto", title: "Especificaciones de concreto", excerpt: "Información técnica pertinente." }],
        sourceRelevance: [{ sourceId: 1, classification: "direct", reason: "La fuente aborda directamente la consulta técnica." }],
        sourceCount: 1
      };
    }
  }, {
    async beforeResearch() { return { allowed: true, reservationId: "reservation-3" }; },
    async onResearchSuccess(reservation) {
      assert.equal(reservation.reservationId, "reservation-3");
      completed += 1;
    },
    async onResearchFailure() { released += 1; }
  });
  const res = responseRecorder();
  await handler({ method: "POST", headers: {}, body: { query: "Consulta válida" } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(completed, 1);
  assert.equal(released, 0);
});


test("oculta fuentes parciales cuando Tavily no obtuvo una clasificación de pertinencia validada", async () => {
  const handler = createResearchHttpHandler({
    async research(input) {
      return {
        status: "sources_only",
        query: input.query,
        sources: [{
          id: 1,
          url: "https://example.org/source",
          title: "Fuente externa",
          excerpt: "Extracto público"
        }],
        sourceCount: 1,
        persistence: "saved_partial_for_review"
      };
    }
  });
  const res = responseRecorder();
  await handler({
    method: "POST",
    headers: {},
    body: { query: "Consulta válida" }
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.status, "sources_only");
  assert.equal(res.payload.sources.length, 0);
  assert.equal(res.payload.fallbackReason, "source_relevance_invalid");
  assert.match(res.payload.message, /clasificación de pertinencia/i);
  assert.equal(Object.hasOwn(res.payload, "visitorAnswer"), false);
  assert.equal(Object.hasOwn(res.payload, "expandedAnswer"), false);
});


test("distingue la indisponibilidad de verificadores de una verificación que rechaza afirmaciones", async () => {
  const handler = createResearchHttpHandler({
    async research(input) {
      return {
        status: "verification_failed",
        verification: { passed: false, code: "VERIFIER_ALL_PROVIDERS_FAILED" },
        query: input.query,
        sources: [],
        sourceCount: 0
      };
    }
  });
  const res = responseRecorder();
  await handler({ method: "POST", headers: {}, body: { query: "Consulta vial" } }, res);
  assert.match(res.payload.message, /no fue posible completar la verificación independiente/);
  assert.doesNotMatch(res.payload.message, /no superó la verificación/);
});
