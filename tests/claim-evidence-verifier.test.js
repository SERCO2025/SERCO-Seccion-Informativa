"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildClaims,
  parseVerifierOutput,
  validateVerifierClaims,
  selectCitedSources,
  buildVerifierPrompt,
  createClaimEvidenceVerifier
} = require("../src/services/research/claim-evidence-verifier");

const sources = [{
  id: 1,
  title: "Manual estructural",
  url: "https://example.org/estructura",
  evidenceText: "Una trabe es un elemento estructural que transmite cargas hacia sus apoyos. Puede apoyarse en columnas o muros."
}];

function answerClaims() {
  return buildClaims(
    "Una trabe transmite cargas hacia sus apoyos [1].",
    "Puede apoyarse en columnas o muros [1]."
  );
}

function supportedItems() {
  return [
    {
      claimId: "visitorAnswer:0",
      assessment: "supported",
      explanation: "La fuente lo indica expresamente.",
      evidence: [{ sourceId: 1, support: "La fuente explica que la trabe conduce las cargas hacia los apoyos." }]
    },
    {
      claimId: "expandedAnswer:0",
      assessment: "supported",
      explanation: "La fuente identifica ambos tipos de apoyo.",
      evidence: [{ sourceId: "1", support: "El texto menciona columnas y muros como apoyos posibles." }]
    }
  ];
}


test("usa el índice editorial para separar afirmaciones y limitar sus fuentes candidatas", () => {
  const claims = buildClaims(
    "Una respuesta resumida [1].",
    "Una respuesta ampliada [1].",
    [
      { section: "internalReport", claim: "Afirmación interna no pública.", sourceIds: [2] },
      { section: "visitorAnswer", claim: "El peralte es la altura de la viga.", assessment: "supported", sourceIds: [1] },
      { section: "expandedAnswer", claim: "Una mayor altura suele aumentar la rigidez.", assessment: "partial", sourceIds: [1] }
    ]
  );
  assert.deepEqual(claims, [
    { id: "visitorAnswer:0", section: "visitorAnswer", text: "El peralte es la altura de la viga.", displayText: "Una respuesta resumida [1].", sourceIds: [1] },
    { id: "expandedAnswer:0", section: "expandedAnswer", text: "Una mayor altura suele aumentar la rigidez.", displayText: "Una respuesta ampliada [1].", sourceIds: [1] }
  ]);
  const selected = selectCitedSources(claims, [
    ...sources,
    { id: 2, title: "Otra fuente", url: "https://example.org/otra", evidenceText: "Contenido de una fuente no candidata." }
  ]);
  assert.deepEqual(selected.map((source) => source.id), [1]);
});

test("impide que una afirmación use una fuente distinta de las asociadas en el índice", () => {
  const claims = buildClaims("", "", [
    { section: "visitorAnswer", claim: "El peralte es la altura de la viga.", sourceIds: [1] },
    { section: "expandedAnswer", claim: "La viga transmite cargas.", sourceIds: [1] }
  ]);
  const result = validateVerifierClaims([
    {
      claimId: "visitorAnswer:0",
      assessment: "supported",
      explanation: "Prueba",
      evidence: [{ sourceId: 2, support: "La fuente dos explica el concepto." }]
    },
    {
      claimId: "expandedAnswer:0",
      assessment: "supported",
      explanation: "Prueba",
      evidence: [{ sourceId: 1, support: "La fuente uno explica la transmisión de cargas." }]
    }
  ], claims, [
    ...sources,
    { id: 2, title: "Otra fuente", url: "https://example.org/otra", evidenceText: "La fuente dos explica el concepto." }
  ]);
  assert.equal(result.passed, false);
  assert.equal(result.code, "VERIFIER_SOURCE_NOT_CITED_FOR_CLAIM");
});

test("envía al verificador únicamente las fuentes citadas por las respuestas", () => {
  const claims = answerClaims();
  const prompt = buildVerifierPrompt("¿Qué es una trabe?", claims, [
    ...sources,
    { id: 2, title: "Fuente no citada", url: "https://example.org/otra", evidenceText: "Texto ajeno a las citas." }
  ]);
  const payload = JSON.parse(prompt.user);
  assert.deepEqual(payload.sources.map((item) => item.sourceId), ["1"]);
  assert.deepEqual(payload.claims.map((item) => ({
    claimId: item.claimId,
    allowedSourceIds: item.allowedSourceIds
  })), [
    { claimId: "visitorAnswer:0", allowedSourceIds: ["1"] },
    { claimId: "expandedAnswer:0", allowedSourceIds: ["1"] }
  ]);
  assert.match(prompt.system.join ? prompt.system.join("\\n") : prompt.system, /allowedSourceIds es una lista blanca estricta y exclusiva/);
  assert.deepEqual(prompt.responseFormat, { type: "json_object" });
  assert.match(prompt.system.join ? prompt.system.join("\\n") : prompt.system, /Si se pregunta por una viga de concreto o concreto reforzado/);
  assert.match(prompt.system.join ? prompt.system.join("\\n") : prompt.system, /No transfieras definiciones geométricas particulares, propiedades ni efectos de un material a otro/);
});


test("no acepta citas de fuentes que la respuesta no citó", async () => {
  let promptSources;
  let providerCalled = false;
  const verifier = createClaimEvidenceVerifier({
    providers: [{
      provider: "groq",
      model: "groq-test",
      configured: true,
      async generate(prompt) {
        providerCalled = true;
        promptSources = JSON.parse(prompt.user).sources;
        return {
          raw: JSON.stringify({
            claims: [{
              claimId: "visitorAnswer:0",
              assessment: "supported",
              explanation: "Prueba",
              evidence: [{ sourceId: 1, support: "La fuente explica que la trabe conduce las cargas hacia los apoyos." }]
            }]
          })
        };
      }
    }]
  });
  const result = await verifier.verify({
    query: "Consulta",
    answerProvider: "gemini",
    visitorAnswer: "Una trabe es un elemento estructural.",
    expandedAnswer: "Otra explicación sin cita.",
    sources
  });
  assert.equal(providerCalled, false);
  assert.equal(promptSources, undefined);
  assert.equal(result.passed, false);
  assert.equal(result.code, "VERIFIER_NO_CITED_SOURCES");
});

test("acepta paráfrasis semánticas cuando la fuente respalda cada afirmación", () => {
  const result = validateVerifierClaims(supportedItems(), answerClaims(), sources);
  assert.equal(result.passed, true);
  assert.equal(result.code, null);
  assert.equal(result.claims.length, 2);
});

test("rechaza evidencia que apunta a una fuente inexistente", () => {
  const items = supportedItems();
  items[0].evidence[0].sourceId = 99;
  const result = validateVerifierClaims(items, answerClaims(), sources);
  assert.equal(result.passed, false);
  assert.equal(result.code, "VERIFIER_SOURCE_EVIDENCE_UNAVAILABLE");
});

test("permite respuesta parcial cuando al menos una afirmación está respaldada", () => {
  const items = supportedItems();
  items[1].assessment = "partially_supported";
  const result = validateVerifierClaims(items, answerClaims(), sources);
  assert.equal(result.passed, true);
  assert.equal(result.code, "VERIFIER_PARTIAL_SUPPORT");
  assert.equal(result.partial, true);
  assert.equal(result.supportedCount, 1);
  assert.equal(result.partialCount, 1);
  assert.equal(result.visitorAnswer, answerClaims()[0].text);
  assert.equal(result.expandedAnswer, "");
});

test("conserva el texto original, las citas y los saltos de línea al filtrar afirmaciones aprobadas", () => {
  const visitorAnswer = "El peralte es la altura total de la viga [1]. Otra afirmación respaldada también permanece [1].";
  const expandedAnswer = "Una mayor altura puede aumentar la rigidez del elemento [1].";
  const claims = buildClaims(visitorAnswer, expandedAnswer, [
    { section: "visitorAnswer", claim: "La dimensión vertical total corresponde al peralte de la viga.", sourceIds: [1] },
    { section: "visitorAnswer", claim: "La segunda afirmación tiene respaldo documental.", sourceIds: [1] },
    { section: "expandedAnswer", claim: "Incrementar la altura puede elevar la rigidez del elemento.", sourceIds: [1] }
  ]);
  const items = [
    {
      claimId: "visitorAnswer:0",
      assessment: "supported",
      explanation: "La fuente define la dimensión.",
      evidence: [{ sourceId: 1, support: "La fuente identifica el peralte como la altura de la viga." }]
    },
    {
      claimId: "visitorAnswer:1",
      assessment: "supported",
      explanation: "La fuente respalda la afirmación.",
      evidence: [{ sourceId: 1, support: "La fuente describe el efecto estructural indicado." }]
    },
    {
      claimId: "expandedAnswer:0",
      assessment: "supported",
      explanation: "La fuente respalda la relación.",
      evidence: [{ sourceId: 1, support: "La fuente explica que una viga más alta suele tener mayor rigidez." }]
    }
  ];
  const result = validateVerifierClaims(items, claims, sources);
  assert.equal(result.passed, true);
  assert.equal(result.visitorAnswer, "El peralte es la altura total de la viga [1].\nOtra afirmación respaldada también permanece [1].");
  assert.equal(result.expandedAnswer, expandedAnswer);
  assert.equal(result.visitorAnswer.includes("\\n"), false);
  assert.equal(result.visitorAnswer.split("\n").length, 2);
});

test("no aprueba afirmaciones sin respaldo aunque otras sí estén sustentadas", () => {
  const items = supportedItems();
  items[1].assessment = "unverifiable";
  items[1].evidence = [];
  const result = validateVerifierClaims(items, answerClaims(), sources);
  assert.equal(result.passed, true);
  assert.equal(result.partial, true);
  assert.equal(result.unsupportedCount, 1);
  assert.equal(result.expandedAnswer, "");
});

test("rechaza cuando ninguna afirmación tiene respaldo suficiente", () => {
  const items = supportedItems();
  items.forEach((item) => { item.assessment = "partially_supported"; });
  const result = validateVerifierClaims(items, answerClaims(), sources);
  assert.equal(result.passed, false);
  assert.equal(result.code, "VERIFIER_NO_SUPPORTED_CLAIMS");
});

test("rechaza evidencia sin identificador de fuente válido o sin explicación", () => {
  const items = supportedItems();
  items[0].evidence[0].sourceId = 99;
  assert.equal(validateVerifierClaims(items, answerClaims(), sources).code, "VERIFIER_SOURCE_EVIDENCE_UNAVAILABLE");
  const missingSupport = supportedItems();
  missingSupport[0].evidence[0].support = "corto";
  assert.equal(validateVerifierClaims(missingSupport, answerClaims(), sources).code, "VERIFIER_EVIDENCE_INVALID");
});

test("rechaza identificadores faltantes, duplicados y ajenos", () => {
  const missing = supportedItems().slice(0, 1);
  assert.equal(validateVerifierClaims(missing, answerClaims(), sources).code, "VERIFIER_CLAIM_COUNT_MISMATCH");

  const duplicate = supportedItems();
  duplicate[1].claimId = duplicate[0].claimId;
  assert.equal(validateVerifierClaims(duplicate, answerClaims(), sources).code, "VERIFIER_CLAIM_ID_INVALID");

  const unknown = supportedItems();
  unknown[0].claimId = "other:0";
  assert.equal(validateVerifierClaims(unknown, answerClaims(), sources).code, "VERIFIER_CLAIM_ID_INVALID");
});

test("rechaza JSON inválido y estructura raíz incorrecta con códigos diagnosticables", () => {
  assert.throws(() => parseVerifierOutput(""), { code: "VERIFIER_EMPTY_OUTPUT" });
  assert.throws(() => parseVerifierOutput("no es json"), { code: "VERIFIER_INVALID_JSON" });
  assert.throws(() => parseVerifierOutput("{\"items\":[]}"), { code: "VERIFIER_INVALID_SCHEMA" });
  assert.deepEqual(parseVerifierOutput("```json\n{\"claims\":[]}\n```"), []);
});


test("rechaza propiedades adicionales en el JSON del verificador", () => {
  assert.throws(
    () => parseVerifierOutput(JSON.stringify({ claims: [], extra: true })),
    /VERIFIER_INVALID_SCHEMA/
  );
  const items = supportedItems();
  items[0].unexpected = "dato no permitido";
  assert.equal(validateVerifierClaims(items, answerClaims(), sources).code, "VERIFIER_CLAIM_SCHEMA_INVALID");
});

test("no utiliza como verificador el mismo proveedor que redactó la respuesta", async () => {
  let called = [];
  const providers = [
    { provider: "gemini", model: "gemini-test", configured: true, async generate() { called.push("gemini"); return { raw: "{}" }; } },
    { provider: "groq", model: "groq-test", configured: true, async generate() { called.push("groq"); return { raw: JSON.stringify({ claims: supportedItems() }) }; } }
  ];
  const verifier = createClaimEvidenceVerifier({ providers });
  const result = await verifier.verify({
    query: "¿Qué es una trabe?",
    answerProvider: "gemini",
    visitorAnswer: "Una trabe transmite cargas hacia sus apoyos [1].",
    expandedAnswer: "Puede apoyarse en columnas o muros [1].",
    sources
  });
  assert.equal(result.passed, true);
  assert.equal(result.provider, "groq");
  assert.ok(Number.isInteger(result.durationMs));
  assert.ok(result.durationMs >= 0);
  assert.deepEqual(called, ["groq"]);
});

test("falla de forma cerrada cuando no existe un proveedor independiente", async () => {
  const verifier = createClaimEvidenceVerifier({
    providers: [{ provider: "gemini", configured: true, async generate() { throw new Error("no debe ejecutarse"); } }]
  });
  const result = await verifier.verify({
    query: "Consulta",
    answerProvider: "gemini",
    visitorAnswer: "Afirmación [1].",
    expandedAnswer: "Otra afirmación [1].",
    sources
  });
  assert.equal(result.passed, false);
  assert.equal(result.code, "VERIFIER_PROVIDER_UNAVAILABLE");
});


test("ejecuta verificadores en paralelo y limita cada intento al presupuesto disponible", async () => {
  let clock = 1000;
  const receivedTimeouts = [];
  const providers = [
    {
      provider: "gemini",
      configured: true,
      async generate(prompt, query, selectedSources, requestOptions) {
        receivedTimeouts.push(["gemini", requestOptions.timeoutMs]);
        throw Object.assign(new Error("timeout simulado"), { code: "PROVIDER_TIMEOUT" });
      }
    },
    {
      provider: "cloudflare-workers-ai",
      configured: true,
      async generate(prompt, query, selectedSources, requestOptions) {
        receivedTimeouts.push(["cloudflare-workers-ai", requestOptions.timeoutMs]);
        clock += 18000;
        throw Object.assign(new Error("timeout simulado"), { code: "PROVIDER_TIMEOUT" });
      }
    }
  ];
  const verifier = createClaimEvidenceVerifier({
    providers,
    now: () => clock,
    totalTimeoutMs: 45000,
    perProviderTimeoutMs: 30000
  });
  const result = await verifier.verify({
    query: "Consulta técnica",
    answerProvider: "groq",
    visitorAnswer: "Una trabe transmite cargas hacia sus apoyos [1].",
    expandedAnswer: "Puede apoyarse en columnas o muros [1].",
    sources,
    timeoutMs: 45000
  });
  assert.deepEqual(receivedTimeouts, [["gemini", 30000], ["cloudflare-workers-ai", 30000]]);
  assert.equal(result.passed, false);
  assert.equal(result.code, "VERIFIER_ALL_PROVIDERS_FAILED");
  assert.deepEqual(result.attempts.map((item) => item.timeoutMs), [30000, 30000]);
});

test("no inicia la verificación cuando la solicitud ya agotó su presupuesto", async () => {
  let called = false;
  const verifier = createClaimEvidenceVerifier({
    providers: [{
      provider: "gemini",
      configured: true,
      async generate() { called = true; return { raw: JSON.stringify({ claims: supportedItems() }) }; }
    }]
  });
  const result = await verifier.verify({
    query: "Consulta técnica",
    answerProvider: "groq",
    visitorAnswer: "Una trabe transmite cargas hacia sus apoyos [1].",
    expandedAnswer: "Puede apoyarse en columnas o muros [1].",
    sources,
    timeoutMs: 0
  });
  assert.equal(called, false);
  assert.equal(result.passed, false);
  assert.equal(result.code, "VERIFIER_DEADLINE_EXCEEDED");
});


test("usa el verificador independiente disponible aunque el otro falle en paralelo", async () => {
  let clock = 0;
  const calls = [];
  const verifier = createClaimEvidenceVerifier({
    now: () => clock,
    totalTimeoutMs: 22000,
    perProviderTimeoutMs: 10000,
    providers: [
      {
        provider: "gemini",
        configured: true,
        async generate(prompt, query, selectedSources, requestOptions) {
          calls.push(["gemini", requestOptions.timeoutMs]);
          clock += 10000;
          throw Object.assign(new Error("timeout"), { code: "PROVIDER_TIMEOUT" });
        }
      },
      {
        provider: "groq",
        configured: true,
        async generate() {
          calls.push(["groq", 0]);
          return { raw: JSON.stringify({ claims: supportedItems() }) };
        }
      },
      {
        provider: "cloudflare-workers-ai",
        configured: true,
        async generate(prompt, query, selectedSources, requestOptions) {
          calls.push(["cloudflare-workers-ai", requestOptions.timeoutMs]);
          return { raw: JSON.stringify({ claims: supportedItems() }) };
        }
      }
    ]
  });
  const result = await verifier.verify({
    query: "Consulta técnica",
    answerProvider: "groq",
    visitorAnswer: "Una trabe transmite cargas hacia sus apoyos [1].",
    expandedAnswer: "Puede apoyarse en columnas o muros [1].",
    sources,
    timeoutMs: 22000
  });
  assert.deepEqual(calls, [["gemini", 10000], ["cloudflare-workers-ai", 10000]]);
  assert.equal(result.passed, true);
  assert.equal(result.provider, "cloudflare-workers-ai");
  assert.equal(result.attempts.length, 0);
});

test("devuelve la primera verificación aprobada y cancela el proveedor redundante", async () => {
  let redundantAborted = false;
  let redundantStarted = false;
  const verifier = createClaimEvidenceVerifier({
    totalTimeoutMs: 20000,
    perProviderTimeoutMs: 15000,
    providers: [
      {
        provider: "gemini",
        configured: true,
        async generate(prompt, query, selectedSources, requestOptions) {
          redundantStarted = true;
          return new Promise((resolve, reject) => {
            requestOptions.signal.addEventListener("abort", () => {
              redundantAborted = true;
              reject(Object.assign(new Error("cancelled"), { code: "PROVIDER_ABORTED" }));
            }, { once: true });
          });
        }
      },
      {
        provider: "cloudflare-workers-ai",
        configured: true,
        async generate() {
          return { raw: JSON.stringify({ claims: supportedItems() }) };
        }
      }
    ]
  });
  const result = await verifier.verify({
    query: "Consulta técnica",
    answerProvider: "groq",
    visitorAnswer: "Una trabe transmite cargas hacia sus apoyos [1].",
    expandedAnswer: "Puede apoyarse en columnas o muros [1].",
    sources
  });
  assert.equal(redundantStarted, true);
  assert.equal(result.passed, true);
  assert.equal(result.provider, "cloudflare-workers-ai");
  assert.equal(redundantAborted, true);
});

