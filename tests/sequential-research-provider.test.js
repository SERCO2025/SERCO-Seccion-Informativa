"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  PROVIDER_ORDER,
  DEFAULT_MODELS,
  parseResearchOutput: parseResearchOutputCore,
  validateDefinitionOpening,
  diagnoseClaimEvidenceSchema,
  validateClaimEvidenceAgainstSections,
  buildResearchPrompt,
  createProviderAdapters,
  createSequentialResearchProvider
} = require("../src/services/research/sequential-research-provider");

const {
  buildContextualSearchQuery,
  selectUsableResearchResults
} = require("../src/services/research/gemini-research-provider");

const rawResult = JSON.stringify({
  internalReport: "Informe documental con referencia [1].",
  visitorAnswer: "Respuesta sustentada en la fuente [1].",
  expandedAnswer: "Explicación ampliada con referencia [1].",
  sourceRelevance: [{ sourceId: 1, classification: "direct", reason: "La fuente aborda directamente la consulta de prueba." }],
  claimEvidence: [
    { section: "internalReport", claim: "Informe documental con referencia [1].", assessment: "supported", sourceIds: [1] },
    { section: "visitorAnswer", claim: "Respuesta sustentada en la fuente [1].", assessment: "supported", sourceIds: [1] },
    { section: "expandedAnswer", claim: "Explicación ampliada con referencia [1].", assessment: "supported", sourceIds: [1] }
  ]
});

function parseResearchOutput(raw, sourceCount) {
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.sourceRelevance === undefined) {
        parsed.sourceRelevance = Array.from({ length: sourceCount }, (_, index) => ({
          sourceId: index + 1,
          classification: "direct",
          reason: "La fuente aborda directamente la consulta de prueba."
        }));
        raw = JSON.stringify(parsed);
      }
    } catch { /* El parser central clasifica JSON inválido. */ }
  }
  return parseResearchOutputCore(raw, sourceCount);
}

function adapter(provider, generate, configured = true) {
  return { provider, model: provider + "-test", configured, generate };
}

function searchProvider(calls) {
  return {
    async search({ query }) {
      calls.count += 1;
      calls.query = query;
      return {
        provider: "tavily",
        results: [{
          url: "https://example.org/source",
          title: "Fuente técnica",
          content: "Contenido recuperado por Tavily.",
          score: 0.95,
          publishedDate: "2026-11-01",
          images: [{ url: "https://cdn.example.org/concrete-test.jpg", description: "Prueba de resistencia del concreto", source_url: "https://example.org/source" }]
        }],
        usage: { credits: 1 },
        requestId: "tavily-test"
      };
    }
  };
}

test("exige una definición inicial cuando la consulta pregunta qué es", () => {
  assert.equal(
    validateDefinitionOpening("¿Qué es una mojonera topográfica y para qué se utiliza?", "Sirve para marcar puntos de referencia [1]."),
    "DEFINITION_QUESTION_WITHOUT_DEFINITION_OPENING"
  );
  assert.equal(
    validateDefinitionOpening("¿Qué es una mojonera topográfica?", "Una mojonera topográfica es una marca fija en el terreno [1]."),
    null
  );
  assert.equal(validateDefinitionOpening("¿Para qué sirve una mojonera?", "Sirve para marcar puntos [1]."), null);
});

test("descarta una síntesis sin definición inicial y continúa con el siguiente proveedor", async () => {
  const calls = [];
  const invalid = JSON.parse(rawResult);
  invalid.visitorAnswer = "Sirve para materializar puntos de referencia [1].";
  const valid = JSON.parse(rawResult);
  valid.visitorAnswer = "Una mojonera topográfica es una marca fija en el terreno [1].";
  valid.claimEvidence.find((item) => item.section === "visitorAnswer").claim = valid.visitorAnswer;
  const provider = createSequentialResearchProvider({
    searchProvider: searchProvider({ count: 0 }),
    providers: [
      adapter("gemini", async () => { calls.push("gemini"); return { raw: JSON.stringify(invalid) }; }),
      adapter("groq", async () => { calls.push("groq"); return { raw: JSON.stringify(valid) }; })
    ]
  });

  const result = await provider.research({ query: "¿Qué es una mojonera topográfica?" });
  assert.deepEqual(calls, ["gemini", "groq"]);
  assert.equal(result.answerProvider, "groq");
  assert.equal(result.providerAttempts[0].subcode, "DEFINITION_QUESTION_WITHOUT_DEFINITION_OPENING");
});

test("conserva el orden y los modelos aprobados de los tres proveedores", () => {
  assert.deepEqual(PROVIDER_ORDER, ["gemini", "groq", "cloudflare-workers-ai"]);
  assert.equal(DEFAULT_MODELS.gemini, "gemini-3.8-flash");
  assert.equal(DEFAULT_MODELS.groq, "openai/gpt-oss-120b");
  assert.equal(DEFAULT_MODELS["cloudflare-workers-ai"], "@cf/zai-org/glm-4.7-flash");
});

test("usa contenido extraído conservando los identificadores y el extracto original", async () => {
  const searchCalls = { count: 0, extractCount: 0 };
  let promptSeen;
  let sourcesSeen;
  const provider = createSequentialResearchProvider({
    searchProvider: {
      ...searchProvider(searchCalls),
      async extract({ urls, query }) {
        searchCalls.extractCount += 1;
        assert.deepEqual(urls, ["https://example.org/source"]);
        assert.equal(query, "Investigación técnica");
        return {
          results: [{
            url: "https://example.org/source#section",
            rawContent: "Texto extraído de la página con evidencia ampliada."
          }]
        };
      }
    },
    providers: [
      adapter("gemini", async (prompt, query, sources) => {
        promptSeen = prompt.user;
        sourcesSeen = sources;
        return { raw: rawResult };
      })
    ]
  });

  const result = await provider.research({ query: "Investigación técnica" });
  assert.equal(searchCalls.count, 1);
  assert.equal(searchCalls.extractCount, 1);
  assert.equal(sourcesSeen[0].id, 1);
  assert.equal(sourcesSeen[0].excerpt, "Contenido recuperado por Tavily.");
  assert.equal(sourcesSeen[0].extractedContent, "Texto extraído de la página con evidencia ampliada.");
  assert.equal(sourcesSeen[0].evidenceText, "Texto extraído de la página con evidencia ampliada.");
  assert.equal(sourcesSeen[0].evidenceOrigin, "tavily_extract");
  assert.match(promptSeen, /Texto extraído de la página con evidencia ampliada/);
  assert.equal(result.sources[0].id, 1);
  assert.equal(result.sources[0].images.length, 1);
  assert.equal(result.sources[0].images[0].url, "https://cdn.example.org/concrete-test.jpg");
});

test("mantiene el extracto de búsqueda cuando Tavily Extract falla", async () => {
  const searchCalls = { count: 0, extractCount: 0 };
  let sourcesSeen;
  const provider = createSequentialResearchProvider({
    searchProvider: {
      ...searchProvider(searchCalls),
      async extract() {
        searchCalls.extractCount += 1;
        throw Object.assign(new Error("extract unavailable"), { code: "TAVILY_EXTRACT_TIMEOUT" });
      }
    },
    providers: [
      adapter("gemini", async (prompt, query, sources) => {
        sourcesSeen = sources;
        return { raw: rawResult };
      })
    ]
  });

  const result = await provider.research({ query: "Investigación técnica" });
  assert.equal(searchCalls.count, 1);
  assert.equal(searchCalls.extractCount, 1);
  assert.equal(sourcesSeen[0].evidenceText, "Contenido recuperado por Tavily.");
  assert.equal(sourcesSeen[0].evidenceOrigin, "tavily_search_excerpt");
  assert.equal(result.status, "completed");
});

test("usa el contenido bruto de Tavily Search cuando Extract está desactivado", async () => {
  let sourcesSeen;
  const provider = createSequentialResearchProvider({
    searchProvider: {
      async search() {
        return {
          provider: "tavily",
          results: [{
            url: "https://example.org/source",
            title: "Fuente técnica",
            content: "Fragmento breve de búsqueda.",
            rawContent: "Contenido íntegro recuperado en la búsqueda de Tavily."
          }],
          usage: { credits: 1 }
        };
      }
    },
    providers: [
      adapter("gemini", async (prompt, query, sources) => {
        sourcesSeen = sources;
        return { raw: rawResult };
      })
    ]
  });

  const result = await provider.research({ query: "Investigación técnica" });
  assert.equal(sourcesSeen[0].excerpt, "Fragmento breve de búsqueda.");
  assert.equal(sourcesSeen[0].extractedContent, "Contenido íntegro recuperado en la búsqueda de Tavily.");
  assert.equal(sourcesSeen[0].evidenceText, "Contenido íntegro recuperado en la búsqueda de Tavily.");
  assert.equal(sourcesSeen[0].evidenceOrigin, "tavily_search_raw_content");
  assert.match(result.visitorAnswer, /Respuesta sustentada/);
});

test("pasa de Gemini a Groq y reutiliza la única búsqueda Tavily", async () => {
  const searchCalls = { count: 0 };
  const calls = [];
  const provider = createSequentialResearchProvider({
    searchProvider: searchProvider(searchCalls),
    providers: [
      adapter("gemini", async () => {
        calls.push("gemini");
        throw Object.assign(new Error("quota"), { code: "PROVIDER_RATE_LIMITED" });
      }),
      adapter("groq", async (prompt) => {
        calls.push("groq");
        assert.match(prompt.user, /Contenido recuperado por Tavily/);
        return { raw: rawResult, usage: { total_tokens: 20 } };
      }),
      adapter("cloudflare-workers-ai", async () => {
        calls.push("cloudflare");
        return { raw: rawResult };
      })
    ]
  });

  const result = await provider.research({ query: "Investigación técnica" });
  assert.deepEqual(calls, ["gemini", "groq"]);
  assert.equal(searchCalls.count, 1);
  assert.equal(result.answerProvider, "groq");
  assert.equal(result.fallbackCount, 1);
  assert.equal(result.sources[0].excerpt, "Contenido recuperado por Tavily.");
  assert.equal(result.searchRequestId, "tavily-test");
});

test("pasa a Cloudflare cuando Gemini y Groq no pueden responder", async () => {
  const searchCalls = { count: 0 };
  const calls = [];
  const unavailable = (name) => async () => {
    calls.push(name);
    throw Object.assign(new Error("unavailable"), { code: "PROVIDER_UNAVAILABLE" });
  };
  const provider = createSequentialResearchProvider({
    searchProvider: searchProvider(searchCalls),
    providers: [
      adapter("gemini", unavailable("gemini")),
      adapter("groq", unavailable("groq")),
      adapter("cloudflare-workers-ai", async () => {
        calls.push("cloudflare");
        return { raw: rawResult };
      })
    ]
  });

  const result = await provider.research({ query: "Investigación técnica" });
  assert.deepEqual(calls, ["gemini", "groq", "cloudflare"]);
  assert.equal(result.answerProvider, "cloudflare-workers-ai");
  assert.equal(result.fallbackCount, 2);
  assert.equal(searchCalls.count, 1);
});

test("omite proveedores sin credenciales y no intenta habilitar facturación", async () => {
  const searchCalls = { count: 0 };
  const calls = [];
  const provider = createSequentialResearchProvider({
    searchProvider: searchProvider(searchCalls),
    providers: [
      adapter("gemini", async () => { calls.push("gemini"); return { raw: rawResult }; }, false),
      adapter("groq", async () => {
        calls.push("groq");
        throw Object.assign(new Error("billing"), { code: "PROVIDER_BILLING_REQUIRED" });
      }),
      adapter("cloudflare-workers-ai", async () => {
        calls.push("cloudflare");
        return { raw: rawResult };
      })
    ]
  });

  const result = await provider.research({ query: "Investigación técnica" });
  assert.deepEqual(calls, ["groq", "cloudflare"]);
  assert.equal(result.answerProvider, "cloudflare-workers-ai");
  assert.equal(result.providerAttempts[0].code, "PROVIDER_NOT_CONFIGURED");
  assert.equal(searchCalls.count, 1);
});

test("entrega fuentes de Tavily si los tres proveedores fallan", async () => {
  const searchCalls = { count: 0 };
  const unavailable = (code) => async () => {
    throw Object.assign(new Error("private provider detail"), { code });
  };
  const provider = createSequentialResearchProvider({
    searchProvider: searchProvider(searchCalls),
    providers: [
      adapter("gemini", unavailable("PROVIDER_RATE_LIMITED")),
      adapter("groq", unavailable("PROVIDER_TIMEOUT")),
      adapter("cloudflare-workers-ai", unavailable("PROVIDER_BILLING_REQUIRED"))
    ]
  });

  const result = await provider.research({ query: "Investigación técnica" });
  assert.equal(result.status, "sources_only");
  assert.equal(result.answerProvider, null);
  assert.equal(result.sources.length, 1);
  assert.equal(result.persistence, "sources_only_not_published");
  assert.equal(result.fallbackReason, "all_ai_providers_unavailable");
  assert.equal(JSON.stringify(result.providerAttempts).includes("private provider detail"), false);
  assert.equal(searchCalls.count, 1);
});

test("rechaza citas fuera de las fuentes y permite continuar al siguiente proveedor", async () => {
  const searchCalls = { count: 0 };
  const invalid = JSON.stringify({
    internalReport: "Informe con referencia [2].",
    visitorAnswer: "Respuesta breve.",
    expandedAnswer: "Ampliación.",
    claimEvidence: []
  });
  const calls = [];
  const provider = createSequentialResearchProvider({
    searchProvider: searchProvider(searchCalls),
    providers: [
      adapter("gemini", async () => { calls.push("gemini"); return { raw: invalid }; }),
      adapter("groq", async () => { calls.push("groq"); return { raw: rawResult }; })
    ]
  });

  const result = await provider.research({ query: "Investigación técnica" });
  assert.deepEqual(calls, ["gemini", "groq"]);
  assert.equal(result.answerProvider, "groq");
  assert.equal(searchCalls.count, 1);
});

test("construye adaptadores solo con las credenciales presentes y conserva modelos configurables", () => {
  const adapters = createProviderAdapters({
    env: {
      GEMINI_API_KEY: "gemini-test",
      GROQ_API_KEY: "",
      CLOUDFLARE_ACCOUNT_ID: "account-test",
      CLOUDFLARE_API_TOKEN: "token-test",
      CLOUDFLARE_AI_MODEL: "@cf/zai-org/glm-4.7-flash"
    },
    fetchImpl: async () => ({ ok: true, async json() { return {}; } })
  });
  assert.deepEqual(adapters.map((item) => item.configured), [true, false, true]);
  assert.deepEqual(adapters.map((item) => item.provider), [...PROVIDER_ORDER]);
});

test("limita el presupuesto de salida de Groq para evitar reservas excesivas de tokens", async () => {
  let sentBody;
  const adapters = createProviderAdapters({
    env: { GROQ_API_KEY: "groq-test" },
    fetchImpl: async (_url, options) => {
      sentBody = JSON.parse(options.body);
      return {
        ok: true,
        async json() {
          return { choices: [{ message: { content: rawResult }, finish_reason: "stop" }] };
        }
      };
    }
  });
  const groq = adapters.find((item) => item.provider === "groq");
  await groq.generate({ system: "system", user: "user" }, "consulta", []);
  assert.equal(sentBody.max_completion_tokens, 5000);
});

test("envía Groq una sola solicitud sin forzar JSON object mode", async () => {
  const requestBodies = [];
  const adapters = createProviderAdapters({
    env: { GROQ_API_KEY: "groq-test" },
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requestBodies.push(body);
      return {
        ok: true,
        async json() {
          return { choices: [{ message: { content: rawResult }, finish_reason: "stop" }] };
        }
      };
    }
  });
  const groq = adapters.find((item) => item.provider === "groq");
  const generated = await groq.generate({ system: "Devuelve JSON válido.", user: "consulta" }, "consulta", []);

  assert.equal(requestBodies.length, 1);
  assert.equal(Object.hasOwn(requestBodies[0], "response_format"), false);
  assert.equal(requestBodies[0].max_completion_tokens, 5000);
  assert.equal(generated.raw, rawResult);
});

test("clasifica HTTP 413 rate_limit_exceeded de Groq como límite de tokens", async () => {
  const adapters = createProviderAdapters({
    env: { GROQ_API_KEY: "groq-test" },
    fetchImpl: async () => ({
      ok: false,
      status: 413,
      async text() {
        return JSON.stringify({ error: { type: "tokens", code: "rate_limit_exceeded" } });
      }
    })
  });
  const groq = adapters.find((item) => item.provider === "groq");
  await assert.rejects(
    () => groq.generate({ system: "system", user: "user" }, "consulta", []),
    { code: "PROVIDER_RATE_LIMITED", subcode: "HTTP_413_TYPE_tokens_CODE_rate_limit_exceeded" }
  );
});

test("rechaza un índice editorial inválido", () => {
  assert.throws(() => parseResearchOutput(JSON.stringify({
    internalReport: "Informe",
    visitorAnswer: "Respuesta",
    expandedAnswer: "Ampliación",
    claimEvidence: [{ section: "visitorAnswer", claim: "Afirmación respaldada correctamente.", assessment: "supported", sourceIds: [2] }]
  }), 1), { code: "INVALID_RESEARCH_OUTPUT" });
});

test("acepta más de 60 afirmaciones dentro del límite editorial de 180", () => {
  const statements = Array.from(
    { length: 61 },
    (_, index) => "Afirmación documental número " + (index + 1) + " respaldada por la fuente [1]."
  );
  const internalReport = statements.join(" ");
  const visitorAnswer = "La respuesta inicial está respaldada por la fuente [1].";
  const expandedAnswer = "La explicación ampliada está respaldada por la fuente [1].";
  const claimEvidence = [
    ...statements.map((claim) => ({
      section: "internalReport",
      claim,
      assessment: "supported",
      sourceIds: [1]
    })),
    {
      section: "visitorAnswer",
      claim: visitorAnswer,
      assessment: "supported",
      sourceIds: [1]
    },
    {
      section: "expandedAnswer",
      claim: expandedAnswer,
      assessment: "supported",
      sourceIds: [1]
    }
  ];
  const parsed = parseResearchOutput(JSON.stringify({
    internalReport,
    visitorAnswer,
    expandedAnswer,
    claimEvidence
  }), 1);
  assert.equal(parsed.claimEvidence.length, 63);
});


test("el prompt exige definir primero el concepto antes de explicar su utilidad", () => {
  const prompt = buildResearchPrompt("¿Qué es una mojonera topográfica y para qué se utiliza?", []);
  assert.match(prompt.system, /La primera oración debe definir o identificar explícitamente el objeto, concepto o procedimiento preguntado/);
  assert.match(prompt.system, /no empieces con una utilidad, consecuencia o aplicación sin haber identificado primero qué es/);
});

test("el prompt evita generalizar la diferencia entre trabe y viga y usa terminología mexicana", () => {
  const prompt = buildResearchPrompt("¿Qué es una trabe?", []);
  assert.match(prompt.system, /no afirmes que una trabe siempre es primaria y una viga siempre secundaria/);
  assert.match(prompt.system, /La función y la denominación dependen del sistema estructural/);
  assert.match(prompt.system, /utiliza preferentemente el término concreto/);
});

test("el prompt reconoce todas las áreas de SERCO y exige pertinencia semántica, no coincidencia de palabras", () => {
  const prompt = buildResearchPrompt("¿Qué es Peralta?", []);
  for (const area of [
    "señalización y señalética",
    "diseño gráfico e imagen corporativa",
    "carpintería",
    "fabricación e instalación de mobiliario",
    "monitoreo y documentación audiovisual del avance de obra mediante drones"
  ]) assert.ok(prompt.system.includes(area), "Falta el área editorial: " + area);
  assert.match(prompt.system, /nombres propios o apellidos/);
  assert.match(prompt.system, /No aceptes una fuente por compartir una palabra/);
  assert.match(prompt.system, /ignorar mayúsculas, minúsculas y diferencias de acentuación/);
  assert.match(prompt.system, /evidencia es insuficiente/);
});

test("el prompt distingue peralte total y efectivo, comportamiento del concreto y jurisdicción normativa", () => {
  const prompt = buildResearchPrompt("¿Qué es el peralte en una viga de concreto?", []);
  assert.match(prompt.system, /El peralte total \(h\) es la dimensión vertical completa de la sección transversal/);
  assert.match(prompt.system, /Distingue el peralte efectivo \(d\)/);
  assert.match(prompt.system, /el concreto sí aporta resistencia a compresión/);
  assert.match(prompt.system, /No describas el peralte mediante patines salvo que la fuente trate expresamente una sección con patines/);
  assert.match(prompt.system, /No introduzcas perfiles ni vigas de acero en la respuesta pública cuando la consulta sea sobre concreto/);
  assert.match(prompt.system, /Distingue rigidez a flexión y resistencia a flexión/);
  assert.match(prompt.system, /No extrapoles al concreto afirmaciones obtenidas únicamente de perfiles de acero/);
  assert.match(prompt.system, /No digas que aumentar el peralte reduce automáticamente el momento aplicado/);
  assert.match(prompt.system, /ni los presentes como requisito mexicano si la fuente pertenece a otra jurisdicción/);
  assert.match(prompt.system, /no uses como único respaldo publicaciones sociales, resúmenes estudiantiles o agregadores de contenido/);
});

test("el prompt exige referencias en todas las oraciones de las respuestas al visitante", () => {
  const prompt = buildResearchPrompt("¿Qué es una trabe?", []);
  assert.match(prompt.system, /Cada oración completa de la respuesta debe terminar con una o más referencias/);
  assert.match(prompt.system, /Cada oración completa de la explicación debe terminar con una o más referencias/);
  assert.match(prompt.system, /No incluyas frases de transición, comentarios editoriales ni texto de relleno sin referencia/);
});

test("conserva la explicación ampliada citada y descarta la aclaración sin referencia", () => {
  const raw = JSON.stringify({
    internalReport: "Informe técnico con referencia [1].",
    visitorAnswer: "La respuesta técnica está respaldada por la fuente [1].",
    expandedAnswer: "La explicación técnica está respaldada por la fuente [1]. Esta aclaración no incluye referencia.",
    claimEvidence: [
      { section: "internalReport", claim: "Informe técnico con referencia [1].", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "La respuesta técnica está respaldada por la fuente [1].", assessment: "supported", sourceIds: [1] },
      { section: "expandedAnswer", claim: "La explicación técnica está respaldada por la fuente [1].", assessment: "supported", sourceIds: [1] }
    ]
  });
  const parsed = parseResearchOutput(raw, 1);
  assert.equal(parsed.expandedAnswer, "La explicación técnica está respaldada por la fuente [1].");
  assert.equal(parsed.claimEvidenceMethod, "server_reconstructed_from_citations_unverified");
});

test("conserva las oraciones citadas cuando la respuesta ampliada incluye una oración sin referencia", () => {
  const raw = JSON.stringify({
    internalReport: "Informe técnico respaldado por la fuente [1].",
    visitorAnswer: "Una trabe transmite cargas hacia sus apoyos [1]. Esta frase adicional no tiene referencia.",
    expandedAnswer: "La función depende del sistema estructural [1]. Esta aclaración adicional carece de cita.",
    claimEvidence: [
      { section: "internalReport", claim: "Informe técnico respaldado por la fuente [1].", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "Una trabe transmite cargas hacia sus apoyos [1].", assessment: "supported", sourceIds: [1] },
      { section: "expandedAnswer", claim: "La función depende del sistema estructural [1].", assessment: "supported", sourceIds: [1] }
    ]
  });
  const parsed = parseResearchOutput(raw, 1);
  assert.equal(parsed.claimEvidenceMethod, "server_reconstructed_from_citations_unverified");
  assert.equal(parsed.visitorAnswer, "Una trabe transmite cargas hacia sus apoyos [1].");
  assert.equal(parsed.expandedAnswer, "La función depende del sistema estructural [1].");
  assert.deepEqual(parsed.claimEvidence.map((item) => item.assessment), ["uncertain", "uncertain", "uncertain"]);
});

test("rechaza la respuesta ampliada si al retirar oraciones sin cita ya no queda contenido citado", () => {
  const raw = JSON.stringify({
    internalReport: "Informe técnico respaldado por la fuente [1].",
    visitorAnswer: "Una trabe transmite cargas hacia sus apoyos [1].",
    expandedAnswer: "Esta explicación adicional carece de cita.",
    claimEvidence: [
      { section: "internalReport", claim: "Informe técnico respaldado por la fuente [1].", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "Una trabe transmite cargas hacia sus apoyos [1].", assessment: "supported", sourceIds: [1] },
      { section: "expandedAnswer", claim: "Esta explicación adicional carece de cita.", assessment: "uncertain", sourceIds: [] }
    ]
  });
  assert.throws(() => parseResearchOutput(raw, 1), {
    code: "INVALID_RESEARCH_OUTPUT",
    subcode: "UNCITED_EXPANDED_STATEMENT"
  });
});

test("acepta un índice editorial que coincide literalmente con las tres secciones", () => {
  const parsed = parseResearchOutput(rawResult, 1);
  assert.equal(parsed.claimEvidence.length, 3);
});

test("rechaza un índice vacío cuando las respuestas contienen citas", () => {
  const raw = JSON.stringify({
    internalReport: "Informe documental con referencia [1].",
    visitorAnswer: "Respuesta sustentada en la fuente [1].",
    expandedAnswer: "Explicación ampliada con referencia [1].",
    claimEvidence: []
  });
  assert.throws(() => parseResearchOutput(raw, 1), { code: "INVALID_RESEARCH_OUTPUT" });
});

test("acepta paráfrasis en el índice sin reconstruirlo ni marcar fuentes como verificadas", () => {
  const raw = JSON.stringify({
    internalReport: "La trabe transmite cargas hacia los apoyos [1].",
    visitorAnswer: "Una trabe es un elemento estructural horizontal que transmite cargas a sus apoyos [1].",
    expandedAnswer: "Su función depende del sistema estructural y de las cargas que recibe [1].",
    claimEvidence: [
      { section: "internalReport", claim: "La viga lleva cargas hacia los apoyos [1].", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "Una trabe es una pieza estructural [1].", assessment: "supported", sourceIds: [1] },
      { section: "expandedAnswer", claim: "La función depende del sistema [1].", assessment: "supported", sourceIds: [1] }
    ]
  });
  const parsed = parseResearchOutput(raw, 1);
  assert.equal(parsed.claimEvidenceMethod, "model_self_assessment_not_independent_verification");
  assert.deepEqual(parsed.claimEvidence.map((item) => item.assessment), ["supported", "supported", "supported"]);
  assert.deepEqual(parsed.claimEvidence.map((item) => item.claim), [
    "La viga lleva cargas hacia los apoyos [1].",
    "Una trabe es una pieza estructural [1].",
    "La función depende del sistema [1]."
  ]);
});

test("acepta una paráfrasis fiel en el índice y conserva el texto redactado por el modelo", () => {
  const raw = JSON.stringify({
    internalReport: "Informe documental con referencia [1].",
    visitorAnswer: "Respuesta sustentada en la fuente [1].",
    expandedAnswer: "Explicación ampliada con referencia [1].",
    claimEvidence: [
      { section: "internalReport", claim: "El informe documental incluye una referencia [1].", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "Respuesta sustentada en la fuente [1].", assessment: "supported", sourceIds: [1] },
      { section: "expandedAnswer", claim: "Explicación ampliada con referencia [1].", assessment: "supported", sourceIds: [1] }
    ]
  });
  const parsed = parseResearchOutput(raw, 1);
  assert.equal(parsed.claimEvidenceMethod, "model_self_assessment_not_independent_verification");
  assert.equal(parsed.claimEvidence[0].claim, "El informe documental incluye una referencia [1].");
});

test("rechaza sourceIds que apuntan fuera del conjunto de fuentes", () => {
  const raw = JSON.stringify({
    internalReport: "Informe documental con referencia [1].",
    visitorAnswer: "Respuesta sustentada en una fuente inexistente [3].",
    expandedAnswer: "Explicación ampliada con referencia [1].",
    claimEvidence: [
      { section: "internalReport", claim: "Informe documental con referencia [1].", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "Respuesta sustentada en una fuente inexistente [3].", assessment: "supported", sourceIds: [3] },
      { section: "expandedAnswer", claim: "Explicación ampliada con referencia [1].", assessment: "supported", sourceIds: [1] }
    ]
  });
  assert.throws(
    () => parseResearchOutput(raw, 2),
    { code: "INVALID_RESEARCH_OUTPUT", subcode: "INVALID_EVIDENCE_SCHEMA_SOURCE_ID_OUT_OF_RANGE" }
  );
});

test("reconstruye el índice cuando el modelo deja sourceIds vacío en afirmaciones citadas", () => {
  const raw = JSON.stringify({
    internalReport: "El informe documental recoge evidencia estructural [1].",
    visitorAnswer: "El peralte de una viga corresponde a su dimensión vertical [1].",
    expandedAnswer: "El peralte influye en la rigidez y la respuesta a flexión de la viga [1].",
    sourceRelevance: [
      { sourceId: 1, classification: "direct", reason: "La fuente aborda directamente el concepto estructural consultado." }
    ],
    claimEvidence: [
      { section: "internalReport", claim: "El informe reúne evidencia estructural.", assessment: "supported", sourceIds: [] },
      { section: "visitorAnswer", claim: "El peralte define una dimensión vertical.", assessment: "supported", sourceIds: [] },
      { section: "expandedAnswer", claim: "El peralte incide en rigidez y flexión.", assessment: "supported", sourceIds: [] }
    ]
  });

  const parsed = parseResearchOutput(raw, 1);
  assert.equal(parsed.claimEvidenceMethod, "server_reconstructed_from_citations_unverified");
  assert.equal(parsed.claimEvidence.length, 3);
  assert.ok(parsed.claimEvidence.every((item) => item.assessment === "uncertain"));
  assert.ok(parsed.claimEvidence.every((item) => item.sourceIds.length === 1 && item.sourceIds[0] === 1));
});

test("reconstruye sourceIds desde las citas reales cuando el índice del modelo no coincide", () => {
  const raw = JSON.stringify({
    internalReport: "Informe documental con referencia [1].",
    visitorAnswer: "Respuesta sustentada en la fuente [1].",
    expandedAnswer: "Explicación ampliada con referencia [1].",
    claimEvidence: [
      { section: "internalReport", claim: "Informe documental con referencia [1].", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "Respuesta sustentada en la fuente.", assessment: "uncertain", sourceIds: [2] },
      { section: "expandedAnswer", claim: "Explicación ampliada con referencia [1].", assessment: "supported", sourceIds: [1] }
    ]
  });
  const parsed = parseResearchOutput(raw, 2);
  assert.equal(parsed.claimEvidenceMethod, "server_reconstructed_from_citations_unverified");
  assert.equal(parsed.claimEvidence[1].claim, "Respuesta sustentada en la fuente [1].");
  assert.deepEqual(parsed.claimEvidence[1].sourceIds, [1]);
});

test("rechaza citas de una sección que no aparecen en su índice de afirmaciones", () => {
  const raw = JSON.stringify({
    internalReport: "Informe documental con referencia [1].",
    visitorAnswer: "Respuesta sustentada en la fuente [1].",
    expandedAnswer: "Explicación ampliada con referencia [2].",
    claimEvidence: [
      { section: "internalReport", claim: "Informe documental con referencia [1].", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "Respuesta sustentada en la fuente [1].", assessment: "supported", sourceIds: [1] }
    ]
  });
  const parsed = parseResearchOutput(raw, 2);
  assert.equal(parsed.claimEvidenceMethod, "server_reconstructed_from_citations_unverified");
  assert.equal(parsed.claimEvidence.at(-1).section, "expandedAnswer");
  assert.equal(parsed.claimEvidence.at(-1).claim, "Explicación ampliada con referencia [2].");
  assert.deepEqual(parsed.claimEvidence.at(-1).sourceIds, [2]);
});

test("reconstruye sourceIds desde las citas cuando el índice del modelo no coincide", () => {
  const raw = JSON.stringify({
    internalReport: "Informe técnico sustentado en la fuente [1].",
    visitorAnswer: "Una trabe transmite cargas hacia sus apoyos [1].",
    expandedAnswer: "Su diseño depende de las cargas y condiciones de apoyo [1].",
    claimEvidence: [
      { section: "internalReport", claim: "Informe técnico sustentado en la fuente [1].", assessment: "supported", sourceIds: [2] },
      { section: "visitorAnswer", claim: "Una trabe transmite cargas hacia sus apoyos [1].", assessment: "supported", sourceIds: [2] },
      { section: "expandedAnswer", claim: "Su diseño depende de las cargas y condiciones de apoyo [1].", assessment: "supported", sourceIds: [2] }
    ]
  });

  const parsed = parseResearchOutput(raw, 2);
  assert.equal(parsed.claimEvidenceMethod, "server_reconstructed_from_citations_unverified");
  assert.equal(parsed.claimEvidence.length, 3);
  assert.ok(parsed.claimEvidence.every((item) => item.assessment === "uncertain"));
  assert.ok(parsed.claimEvidence.every((item) => item.sourceIds.length === 1 && item.sourceIds[0] === 1));
});

test("rechaza una oración citada que no tiene su propia entrada de evidencia", () => {
  const raw = JSON.stringify({
    internalReport: "Informe documental con referencia [1]. Otro dato sustantivo también cita [1].",
    visitorAnswer: "Respuesta sustentada en la fuente [1].",
    expandedAnswer: "Explicación ampliada con referencia [1].",
    claimEvidence: [
      { section: "internalReport", claim: "Informe documental con referencia [1].", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "Respuesta sustentada en la fuente [1].", assessment: "supported", sourceIds: [1] },
      { section: "expandedAnswer", claim: "Explicación ampliada con referencia [1].", assessment: "supported", sourceIds: [1] }
    ]
  });
  const parsed = parseResearchOutput(raw, 1);
  assert.equal(parsed.claimEvidenceMethod, "server_reconstructed_from_citations_unverified");
  assert.equal(parsed.claimEvidence.length, 4);
  assert.equal(
    parsed.claimEvidence[1].claim,
    "Otro dato sustantivo también cita [1]."
  );
});

test("conserva la primera afirmación citada y descarta la segunda sin referencia", () => {
  const raw = JSON.stringify({
    internalReport: "Informe documental con referencia [1].",
    visitorAnswer: "La primera afirmación está respaldada [1]. La segunda afirmación carece de referencia.",
    expandedAnswer: "Explicación ampliada con referencia [1].",
    claimEvidence: [
      { section: "internalReport", claim: "Informe documental con referencia [1].", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "La primera afirmación está respaldada [1].", assessment: "supported", sourceIds: [1] },
      { section: "expandedAnswer", claim: "Explicación ampliada con referencia [1].", assessment: "supported", sourceIds: [1] }
    ]
  });
  const parsed = parseResearchOutput(raw, 1);
  assert.equal(parsed.visitorAnswer, "La primera afirmación está respaldada [1].");
});

test("conserva la afirmación citada de la explicación y descarta el dato sin referencia", () => {
  const raw = JSON.stringify({
    internalReport: "Informe documental con referencia [1].",
    visitorAnswer: "Respuesta inicial sustentada en la fuente [1].",
    expandedAnswer: "Explicación ampliada con referencia [1]. Una precisión factual adicional no tiene referencia.",
    claimEvidence: [
      { section: "internalReport", claim: "Informe documental con referencia [1].", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "Respuesta inicial sustentada en la fuente [1].", assessment: "supported", sourceIds: [1] },
      { section: "expandedAnswer", claim: "Explicación ampliada con referencia [1].", assessment: "supported", sourceIds: [1] }
    ]
  });
  const parsed = parseResearchOutput(raw, 1);
  assert.equal(parsed.expandedAnswer, "Explicación ampliada con referencia [1].");
});

test("descarta también afirmaciones sin cita que comienzan en minúscula", () => {
  const raw = JSON.stringify({
    internalReport: "Informe documental con referencia [1].",
    visitorAnswer: "La primera afirmación está respaldada [1]. además, se agrega un dato factual sin referencia.",
    expandedAnswer: "Explicación ampliada con referencia [1].",
    claimEvidence: [
      { section: "internalReport", claim: "Informe documental con referencia [1].", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "La primera afirmación está respaldada [1].", assessment: "supported", sourceIds: [1] },
      { section: "expandedAnswer", claim: "Explicación ampliada con referencia [1].", assessment: "supported", sourceIds: [1] }
    ]
  });
  const parsed = parseResearchOutput(raw, 1);
  assert.equal(parsed.visitorAnswer, "La primera afirmación está respaldada [1].");
});

test("no confunde la abreviatura Dr. con el final de una oración", () => {
  const raw = JSON.stringify({
    internalReport: "Informe documental con referencia [1].",
    visitorAnswer: "El Dr. Pérez presentó el informe [1].",
    expandedAnswer: "Explicación ampliada con referencia [1].",
    claimEvidence: [
      { section: "internalReport", claim: "Informe documental con referencia [1].", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "El Dr. Pérez presentó el informe [1].", assessment: "supported", sourceIds: [1] },
      { section: "expandedAnswer", claim: "Explicación ampliada con referencia [1].", assessment: "supported", sourceIds: [1] }
    ]
  });
  assert.doesNotThrow(() => parseResearchOutput(raw, 1));
});

test("envía las solicitudes correctas a Gemini, Groq y Cloudflare Workers AI", async () => {
  const calls = [];
  const adapters = createProviderAdapters({
    env: {
      GEMINI_API_KEY: "gemini-test-key",
      GROQ_API_KEY: "groq-test-key",
      CLOUDFLARE_ACCOUNT_ID: "cf-account-test",
      CLOUDFLARE_API_TOKEN: "cf-token-test"
    },
    fetchImpl: async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      if (url.includes("generativelanguage.googleapis.com")) {
        return {
          ok: true,
          status: 200,
          async json() {
            return { candidates: [{ content: { parts: [{ text: rawResult }] } }] };
          }
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { choices: [{ message: { content: rawResult }, finish_reason: "stop" }] };
        }
      };
    }
  });

  const prompt = { system: "Instrucciones de prueba", user: "Consulta de prueba" };
  const generated = [];
  for (const item of adapters) generated.push(await item.generate(prompt));

  assert.equal(generated.every((item) => item.raw === rawResult), true);
  assert.equal(calls.length, 3);

  assert.match(calls[0].url, /gemini-3\.8-flash:generateContent$/);
  assert.equal(calls[0].init.headers["x-goog-api-key"], "gemini-test-key");
  assert.equal(calls[0].body.generationConfig.responseMimeType, "application/json");
  assert.deepEqual(calls[0].body.generationConfig.thinkingConfig, { thinkingLevel: "LOW" });

  assert.equal(calls[1].url, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(calls[1].init.headers.Authorization, "Bearer groq-test-key");
  assert.equal(calls[1].body.model, DEFAULT_MODELS.groq);
  assert.equal(Object.hasOwn(calls[1].body, "response_format"), false);
  assert.equal(calls[1].body.max_completion_tokens, 5000);
  assert.equal(calls[1].body.reasoning_effort, "low");
  assert.equal(generated[1].finishReason, "stop");

  assert.equal(calls[2].url, "https://api.cloudflare.com/client/v4/accounts/cf-account-test/ai/v1/chat/completions");
  assert.equal(calls[2].init.headers.Authorization, "Bearer cf-token-test");
  assert.equal(calls[2].body.model, DEFAULT_MODELS["cloudflare-workers-ai"]);
  assert.equal(Object.hasOwn(calls[2].body, "response_format"), false);
});


test("mantiene el formato JSON del verificador en el prompt sin forzar JSON object mode en Groq", async () => {
  let requestBody;
  const adapters = createProviderAdapters({
    env: { GROQ_API_KEY: "groq-test-key" },
    fetchImpl: async (url, init) => {
      requestBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        async json() {
          return { choices: [{ message: { content: JSON.stringify({ claims: [] }) }, finish_reason: "stop" }] };
        }
      };
    }
  });

  const generated = await adapters[1].generate({
    system: "Verificación independiente",
    user: "Evalúa las afirmaciones",
    responseFormat: { type: "json_object" }
  });

  assert.equal(Object.hasOwn(requestBody, "response_format"), false);
  assert.equal(generated.raw, JSON.stringify({ claims: [] }));
});

test("clasifica el límite 429 del proveedor para activar el siguiente motor", async () => {
  const adapters = createProviderAdapters({
    env: { GEMINI_API_KEY: "gemini-test-key" },
    fetchImpl: async () => ({
      ok: false,
      status: 429,
      async json() {
        throw new SyntaxError("empty or non-JSON body");
      }
    })
  });

  await assert.rejects(
    adapters[0].generate({ system: "Sistema", user: "Consulta" }),
    { code: "PROVIDER_RATE_LIMITED" }
  );
});

test("clasifica errores HTTP 5xx aunque el cuerpo del proveedor no sea JSON", async () => {
  const adapters = createProviderAdapters({
    env: { CLOUDFLARE_ACCOUNT_ID: "cf-account-test", CLOUDFLARE_API_TOKEN: "cf-token-test" },
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      async json() { throw new SyntaxError("non-JSON upstream response"); }
    })
  });

  await assert.rejects(
    adapters[2].generate({ system: "Sistema", user: "Consulta" }),
    { code: "PROVIDER_UPSTREAM_ERROR", subcode: "HTTP_503" }
  );
});

test("clasifica credenciales rechazadas sin exponer el detalle remoto", async () => {
  const adapters = createProviderAdapters({
    env: { GROQ_API_KEY: "groq-test-key" },
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      async json() {
        throw new SyntaxError("non-JSON body");
      }
    })
  });

  await assert.rejects(
    adapters[1].generate({ system: "Sistema", user: "Consulta" }),
    (error) => {
      assert.equal(error.code, "PROVIDER_ACCESS_DENIED");
      assert.equal(error.message.includes("private credential detail"), false);
      return true;
    }
  );
});

test("conserva el estado HTTP y metadatos seguros cuando Groq rechaza la solicitud", async () => {
  const adapters = createProviderAdapters({
    env: { GROQ_API_KEY: "groq-test-key" },
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      async text() {
        return JSON.stringify({
          error: {
            type: "invalid_request_error",
            code: "json_validate_failed",
            param: "response_format",
            message: "Este mensaje remoto no debe registrarse."
          }
        });
      }
    })
  });

  await assert.rejects(
    adapters[1].generate({ system: "Sistema", user: "Consulta" }),
    (error) => {
      assert.equal(error.code, "PROVIDER_REQUEST_REJECTED");
      assert.equal(error.subcode, "HTTP_400_TYPE_invalid_request_error_CODE_json_validate_failed_PARAM_response_format");
      assert.equal(error.message.includes("mensaje remoto"), false);
      return true;
    }
  );
});

test("clasifica de forma específica el JSON malformado y las secciones faltantes", () => {
  assert.throws(
    () => parseResearchOutput("{no-json", 1),
    { code: "INVALID_RESEARCH_OUTPUT", subcode: "JSON_PARSE_FAILED" }
  );
  assert.throws(
    () => parseResearchOutput(JSON.stringify({ internalReport: "Informe", visitorAnswer: "Respuesta" }), 1),
    { code: "INVALID_RESEARCH_OUTPUT", subcode: "MISSING_REQUIRED_SECTION" }
  );
});

test("clasifica con precisión los incumplimientos del esquema claimEvidence", () => {
  const validClaim = {
    section: "visitorAnswer",
    claim: "Una trabe transmite cargas hacia sus apoyos [1].",
    assessment: "supported",
    sourceIds: [1]
  };
  const cases = [
    [{ ...validClaim, claim: "corto" }, "INVALID_EVIDENCE_SCHEMA_CLAIM_LENGTH", 1],
    [{ ...validClaim, sourceIds: [] }, "INVALID_EVIDENCE_SCHEMA_MISSING_SOURCE_ID", 1],
    [{ ...validClaim, sourceIds: [1, 1] }, "INVALID_EVIDENCE_SCHEMA_DUPLICATE_SOURCE_ID", 2],
    [{ ...validClaim, sourceIds: [2] }, "INVALID_EVIDENCE_SCHEMA_SOURCE_ID_OUT_OF_RANGE", 1],
    [{ ...validClaim, assessment: "unsupported" }, "INVALID_EVIDENCE_SCHEMA_UNSUPPORTED_HAS_SOURCE_ID", 1],
    [{ ...validClaim, assessment: "unknown" }, "INVALID_EVIDENCE_SCHEMA_INVALID_ASSESSMENT", 1],
    [{ ...validClaim, section: "other" }, "INVALID_EVIDENCE_SCHEMA_INVALID_SECTION", 1],
    [{ ...validClaim, sourceIds: "1" }, "INVALID_EVIDENCE_SCHEMA_SOURCE_IDS_NOT_ARRAY", 1]
  ];

  for (const [claim, expected, sourceCount] of cases) {
    assert.equal(diagnoseClaimEvidenceSchema([claim], sourceCount), expected);
  }
  assert.equal(diagnoseClaimEvidenceSchema("not-an-array", 1), "INVALID_EVIDENCE_SCHEMA_NOT_ARRAY");
});

test("el validador de secciones permite omitir una sección sin afirmaciones citadas", () => {
  const sections = {
    internalReport: "Nota editorial sin afirmaciones factuales.",
    visitorAnswer: "Una trabe transmite cargas hacia sus apoyos [1].",
    expandedAnswer: "Su diseño depende de las cargas y condiciones de apoyo [1]."
  };
  const claims = [
    { section: "visitorAnswer", claim: sections.visitorAnswer, assessment: "supported", sourceIds: [1] },
    { section: "expandedAnswer", claim: sections.expandedAnswer, assessment: "supported", sourceIds: [1] }
  ];
  assert.equal(validateClaimEvidenceAgainstSections(claims, sections, 1), true);
});

test("normaliza referencias que Gemini coloca después del punto final", () => {
  const raw = JSON.stringify({
    internalReport: "Informe documental con respaldo. [1]",
    visitorAnswer: "Una mojonera identifica un punto de referencia en el terreno. [1]",
    expandedAnswer: "También permite materializar puntos de control para trabajos topográficos. [1]",
    claimEvidence: [
      { section: "internalReport", claim: "Informe documental con respaldo [1].", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "Una mojonera identifica un punto de referencia en el terreno [1].", assessment: "supported", sourceIds: [1] },
      { section: "expandedAnswer", claim: "También permite materializar puntos de control para trabajos topográficos [1].", assessment: "supported", sourceIds: [1] }
    ]
  });
  const parsed = parseResearchOutput(raw, 1);
  assert.equal(parsed.visitorAnswer, "Una mojonera identifica un punto de referencia en el terreno [1].");
  assert.equal(parsed.expandedAnswer, "También permite materializar puntos de control para trabajos topográficos [1].");
});

test("permite omitir una sección sin afirmaciones factuales del índice de evidencias", () => {
  const raw = JSON.stringify({
    internalReport: "Nota editorial: no se identificaron afirmaciones factuales que requieran cita.",
    visitorAnswer: "El concreto endurecido desarrolla resistencia con el tiempo [1].",
    expandedAnswer: "La resistencia del concreto se evalúa mediante ensayos normalizados [1].",
    claimEvidence: [
      { section: "visitorAnswer", claim: "El concreto endurecido desarrolla resistencia con el tiempo [1].", assessment: "supported", sourceIds: [1] },
      { section: "expandedAnswer", claim: "La resistencia del concreto se evalúa mediante ensayos normalizados [1].", assessment: "supported", sourceIds: [1] }
    ]
  });
  const parsed = parseResearchOutput(raw, 1);
  assert.equal(parsed.claimEvidence.length, 2);
});

test("rechaza una sección citada que no tiene su afirmación en el índice de evidencias", () => {
  const raw = JSON.stringify({
    internalReport: "Informe documental con referencia [1].",
    visitorAnswer: "Respuesta sustentada en la fuente [1].",
    expandedAnswer: "Explicación ampliada con referencia [1].",
    claimEvidence: [
      { section: "internalReport", claim: "Informe documental con referencia [1].", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "Respuesta sustentada en la fuente [1].", assessment: "supported", sourceIds: [1] }
    ]
  });
  const parsed = parseResearchOutput(raw, 1);
  assert.equal(parsed.claimEvidenceMethod, "server_reconstructed_from_citations_unverified");
  assert.equal(parsed.claimEvidence.length, 3);
  assert.equal(
    parsed.claimEvidence[2].claim,
    "Explicación ampliada con referencia [1]."
  );
});

test("continúa al siguiente proveedor cuando Groq informa salida truncada", async () => {
  const calls = [];
  const provider = createSequentialResearchProvider({
    searchProvider: searchProvider({ count: 0 }),
    providers: [
      adapter("gemini", async () => {
        calls.push("gemini");
        throw Object.assign(new Error("quota"), { code: "PROVIDER_RATE_LIMITED" });
      }),
      adapter("groq", async () => {
        calls.push("groq");
        return { raw: "{", finishReason: "length", usage: { completion_tokens: 12000 } };
      }),
      adapter("cloudflare-workers-ai", async () => {
        calls.push("cloudflare");
        return { raw: rawResult };
      })
    ]
  });
  const result = await provider.research({ query: "Investigación técnica" });
  assert.deepEqual(calls, ["gemini", "groq", "cloudflare"]);
  assert.equal(result.answerProvider, "cloudflare-workers-ai");
  assert.equal(result.providerAttempts[1].code, "PROVIDER_OUTPUT_TRUNCATED");
  assert.equal(result.providerAttempts[1].subcode, "FINISH_REASON_LENGTH");
  assert.equal(result.providerAttempts[1].finishReason, "length");
});



test("acepta una paráfrasis breve para una afirmación citada de más de 500 caracteres", () => {
  const longStatement = ("La trabe transmite las cargas recibidas hacia sus apoyos estructurales y participa en la distribución de esfuerzos dentro del sistema resistente, ").repeat(5).trim() + " [1].";
  assert.ok(longStatement.length > 500);
  assert.ok(longStatement.length <= 2000);
  const raw = JSON.stringify({
    internalReport: longStatement,
    visitorAnswer: "Una trabe transmite cargas hacia sus apoyos [1].",
    expandedAnswer: "Su diseño depende de las cargas y condiciones de apoyo [1].",
    claimEvidence: [
      { section: "internalReport", claim: "La trabe conduce los esfuerzos hacia sus apoyos [1].", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "Una trabe transmite cargas hacia sus apoyos [1].", assessment: "supported", sourceIds: [1] },
      { section: "expandedAnswer", claim: "Su diseño depende de las cargas y condiciones de apoyo [1].", assessment: "supported", sourceIds: [1] }
    ]
  });
  const parsed = parseResearchOutput(raw, 1);
  assert.equal(parsed.claimEvidenceMethod, "model_self_assessment_not_independent_verification");
  assert.equal(parsed.claimEvidence[0].claim, "La trabe conduce los esfuerzos hacia sus apoyos [1].");
});

test("no exige una afirmación sustantiva para una referencia aislada", () => {
  const raw = JSON.stringify({
    internalReport: "[1].",
    visitorAnswer: "Una trabe transmite cargas hacia sus apoyos [1].",
    expandedAnswer: "Su diseño depende de las cargas y condiciones de apoyo [1].",
    claimEvidence: [
      { section: "visitorAnswer", claim: "Una trabe transmite cargas hacia sus apoyos [1].", assessment: "supported", sourceIds: [1] },
      { section: "expandedAnswer", claim: "Su diseño depende de las cargas y condiciones de apoyo [1].", assessment: "supported", sourceIds: [1] }
    ]
  });
  assert.doesNotThrow(() => parseResearchOutput(raw, 1));
});

test("recupera la síntesis descartando únicamente oraciones públicas sin cita", () => {
  const raw = JSON.stringify({
    internalReport: "Informe documental con referencia [1].",
    visitorAnswer: "Una trabe transmite cargas hacia sus apoyos [1].",
    expandedAnswer: "La trabe recibe cargas de losas y techos [1]. Una afirmación adicional llegó sin referencia.",
    claimEvidence: [
      { section: "internalReport", claim: "Informe documental con referencia [1].", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "Una trabe transmite cargas hacia sus apoyos [1].", assessment: "supported", sourceIds: [1] },
      { section: "expandedAnswer", claim: "La trabe recibe cargas de losas [1].", assessment: "supported", sourceIds: [1] }
    ]
  });
  const parsed = parseResearchOutput(raw, 1);
  assert.equal(parsed.expandedAnswer, "La trabe recibe cargas de losas y techos [1].");
  assert.equal(parsed.claimEvidenceMethod, "server_reconstructed_from_citations_unverified");
  assert.ok(parsed.claimEvidence.every((item) => item.assessment === "uncertain"));
});

test("no recupera la síntesis si una respuesta pública queda sin afirmaciones citadas", () => {
  const raw = JSON.stringify({
    internalReport: "Informe documental con referencia [1].",
    visitorAnswer: "La respuesta llegó sin una cita verificable.",
    expandedAnswer: "Explicación ampliada [1].",
    claimEvidence: [
      { section: "internalReport", claim: "Informe documental con referencia [1].", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "La respuesta llegó sin una cita verificable.", assessment: "uncertain", sourceIds: [] },
      { section: "expandedAnswer", claim: "Explicación ampliada [1].", assessment: "supported", sourceIds: [1] }
    ]
  });
  assert.throws(() => parseResearchOutput(raw, 1), { code: "INVALID_RESEARCH_OUTPUT" });
});


test("permite ampliar el timeout de una solicitud de verificación sin cambiar el timeout de síntesis", async () => {
  let capturedTimeout = null;
  const originalTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (milliseconds) => {
    capturedTimeout = milliseconds;
    return new AbortController().signal;
  };
  try {
    const adapters = createProviderAdapters({
      env: { GEMINI_API_KEY: "gemini-test-key" },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { candidates: [{ content: { parts: [{ text: rawResult }] } }] };
        }
      })
    });
    await adapters[0].generate(
      { system: "Verificación", user: "Consulta" },
      "Consulta",
      [],
      { timeoutMs: 27000 }
    );
    assert.equal(capturedTimeout, 27000);
    capturedTimeout = null;
    await adapters[0].generate({ system: "Síntesis", user: "Consulta" });
    assert.equal(capturedTimeout, 25000);
  } finally {
    AbortSignal.timeout = originalTimeout;
  }
});


test("contextualiza zapatas como cimentación y excluye resultados de calzado, náutica y peluquería", () => {
  const contextual = buildContextualSearchQuery("¿Qué es una zapata?");
  assert.match(contextual, /zapata de cimentación/);
  assert.match(contextual, /capacidad portante/);
  assert.match(contextual, /Descarta acepciones de calzado/);

  const results = [
    {
      url: "https://ingenieria.example.org/zapata",
      title: "Zapata aislada de cimentación",
      content: "Elemento de concreto reforzado que transmite las cargas de una columna al terreno."
    },
    {
      url: "https://diccionario.example.org/zapata",
      title: "Zapata: definición y significado",
      content: "Calzado que cubre el pie y puede tener tacón."
    },
    {
      url: "https://nautica.example.org/zapata",
      title: "Zapata para embarcaciones",
      content: "Pieza utilizada en barcos y sistemas de náutica."
    },
    {
      url: "https://salon.example.org/zapata",
      title: "Zapata: corte y estilo",
      content: "Servicios de peluquería y estilismo."
    }
  ];
  const selected = selectUsableResearchResults(results, "¿Qué es una zapata?");
  assert.deepEqual(selected.map((item) => item.url), ["https://ingenieria.example.org/zapata"]);
});


test("ignora mayúsculas y minúsculas al reconocer términos en todas las consultas técnicas", () => {
  const queries = [
    ["¿Qué es un peralte?", "¿QUÉ ES UN PERALTE?"],
    ["¿Qué son las trabes?", "¿QUÉ SON LAS TRABES?"],
    ["¿Qué es una zapata?", "¿QUÉ ES UNA ZAPATA?"],
    ["¿Cómo se realiza un deslinde?", "¿CÓMO SE REALIZA UN DESLINDE?"],
    ["¿Qué son las varillas?", "¿QUÉ SON LAS VARILLAS?"]
  ];

  for (const [original, uppercase] of queries) {
    const originalResult = buildContextualSearchQuery(original);
    const uppercaseResult = buildContextualSearchQuery(uppercase);
    const originalContext = originalResult.slice(original.length);
    const uppercaseContext = uppercaseResult.slice(uppercase.length);

    assert.equal(uppercaseContext, originalContext);
    assert.ok(uppercaseResult.startsWith(uppercase));
  }

  const surname = buildContextualSearchQuery("¿Quién es Peralta?");
  assert.doesNotMatch(surname, /peralte estructural|peralte vial/i);
  assert.match(surname, /¿Quién es Peralta\?/);
});


test("el prompt exige oraciones individuales citadas y prohíbe rótulos sin evidencia en las respuestas públicas", () => {
  const prompt = buildResearchPrompt("¿Qué es una mojonera topográfica?", [{
    id: 1,
    title: "Fuente topográfica",
    url: "https://example.org/topografia",
    publishedDate: null,
    sourceQuality: null,
    score: 0.9,
    excerpt: "Una mojonera es una señal física que identifica un punto de referencia.",
    extractedContent: ""
  }]);
  assert.match(prompt.system, /una sola oración por línea/);
  assert.match(prompt.system, /No uses encabezados, etiquetas como «Respuesta:»/);
  assert.match(prompt.system, /Coloca la referencia inmediatamente antes del signo de cierre de cada oración/);
  assert.match(prompt.system, /No uses encabezados, etiquetas, viñetas, listas, rótulos ni líneas introductorias en expandedAnswer/);
});

test("acepta paráfrasis en el índice de evidencias sin exigir coincidencia literal con la respuesta", () => {
  const raw = JSON.stringify({
    internalReport: "La viga conduce las cargas hacia los apoyos del sistema estructural [1].",
    visitorAnswer: "Una viga transmite las cargas que recibe a sus apoyos [1].",
    expandedAnswer: "El elemento participa en la distribución de esfuerzos de la estructura [1].",
    sourceRelevance: [
      { sourceId: 1, classification: "direct", reason: "La fuente describe el comportamiento estructural de las vigas." }
    ],
    claimEvidence: [
      { section: "internalReport", claim: "Transferencia de cargas desde la viga hacia los apoyos", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "Función de transmisión de cargas a los apoyos", assessment: "supported", sourceIds: [1] },
      { section: "expandedAnswer", claim: "Distribución de esfuerzos dentro del sistema resistente", assessment: "supported", sourceIds: [1] }
    ]
  });

  const parsed = parseResearchOutputCore(raw, 1);
  assert.equal(parsed.visitorAnswer, "Una viga transmite las cargas que recibe a sus apoyos [1].");
  assert.equal(parsed.claimEvidenceMethod, "model_self_assessment_not_independent_verification");
  assert.equal(parsed.claimEvidence[1].claim, "Función de transmisión de cargas a los apoyos");
});

test("exige una clasificación semántica completa para cada fuente", () => {
  const valid = {
    internalReport: "Informe editorial sin afirmaciones adicionales.",
    visitorAnswer: "Una trabe transmite cargas hacia sus apoyos [1].",
    expandedAnswer: "La función de la trabe depende del sistema estructural [1].",
    sourceRelevance: [
      { sourceId: 1, classification: "direct", reason: "El contenido explica el comportamiento de una trabe." },
      { sourceId: 2, classification: "related_insufficient", reason: "Aborda estructuras, pero no resuelve la consulta." }
    ],
    claimEvidence: [
      { section: "visitorAnswer", claim: "Una trabe transmite cargas hacia sus apoyos [1].", assessment: "supported", sourceIds: [1] },
      { section: "expandedAnswer", claim: "La función de la trabe depende del sistema estructural [1].", assessment: "supported", sourceIds: [1] }
    ]
  };
  assert.doesNotThrow(() => parseResearchOutputCore(JSON.stringify(valid), 2));
  const missing = { ...valid }; delete missing.sourceRelevance;
  assert.throws(() => parseResearchOutputCore(JSON.stringify(missing), 2), { code: "INVALID_RESEARCH_OUTPUT", subcode: "SOURCE_RELEVANCE_NOT_ARRAY" });
  const incomplete = { ...valid, sourceRelevance: [valid.sourceRelevance[0]] };
  assert.throws(() => parseResearchOutputCore(JSON.stringify(incomplete), 2), { code: "INVALID_RESEARCH_OUTPUT", subcode: "SOURCE_RELEVANCE_COVERAGE_MISMATCH" });
});


test("detiene el failover y conserva el diagnóstico cuando ninguna fuente es pertinente", async () => {
  const calls = [];
  const noRelevant = JSON.stringify({
    internalReport: "La evidencia recuperada no permite responder la consulta.",
    visitorAnswer: "No se encontró evidencia directamente pertinente en las fuentes recuperadas.",
    expandedAnswer: "Las páginas disponibles no permiten establecer una respuesta técnica confiable.",
    sourceRelevance: [
      { sourceId: 1, classification: "related_insufficient", reason: "La página aborda un tema cercano, pero no responde lo preguntado." }
    ],
    claimEvidence: []
  });
  const provider = createSequentialResearchProvider({
    searchProvider: searchProvider({ count: 0 }),
    providers: [
      adapter("gemini", async () => { calls.push("gemini"); return { raw: noRelevant }; }),
      adapter("groq", async () => { calls.push("groq"); return { raw: rawResult }; })
    ]
  });
  const result = await provider.research({ query: "¿Quién es Peralta?" });
  assert.deepEqual(calls, ["gemini"]);
  assert.equal(result.status, "sources_only");
  assert.equal(result.fallbackReason, "no_relevant_research_source");
  assert.equal(result.sourceRelevance[0].classification, "related_insufficient");
});

test("elimina solo citas no directas y reconstruye las afirmaciones con las fuentes directas", () => {
  const raw = JSON.stringify({
    internalReport: "Informe editorial con referencias [1] y [2].",
    visitorAnswer: "Una trabe transmite cargas hacia sus apoyos [1][2].",
    expandedAnswer: "La función depende del sistema estructural [1]. Una nota basada solo en una fuente irrelevante [2].",
    sourceRelevance: [
      { sourceId: 1, classification: "direct", reason: "El contenido explica directamente el elemento estructural." },
      { sourceId: 2, classification: "irrelevant", reason: "El contenido trata de un apellido y no del concepto técnico." }
    ],
    claimEvidence: [
      { section: "internalReport", claim: "Informe editorial con referencias [1] y [2].", assessment: "supported", sourceIds: [1, 2] },
      { section: "visitorAnswer", claim: "Una trabe transmite cargas hacia sus apoyos [1][2].", assessment: "supported", sourceIds: [1, 2] },
      { section: "expandedAnswer", claim: "La función depende del sistema estructural [1].", assessment: "supported", sourceIds: [1] },
      { section: "expandedAnswer", claim: "Una nota basada solo en una fuente irrelevante [2].", assessment: "supported", sourceIds: [2] }
    ]
  });
  const parsed = parseResearchOutputCore(raw, 2);
  assert.equal(parsed.internalReport, "Informe editorial con referencias [1].");
  assert.equal(parsed.visitorAnswer, "Una trabe transmite cargas hacia sus apoyos [1].");
  assert.equal(parsed.expandedAnswer, "La función depende del sistema estructural [1].");
  assert.equal(parsed.claimEvidenceMethod, "server_reconstructed_from_direct_citations_unverified");
  assert.ok(parsed.claimEvidence.every((item) => item.sourceIds.every((id) => id === 1)));
});

test("rechaza la síntesis si una respuesta pública queda sin ninguna cita directa", () => {
  const raw = JSON.stringify({
    internalReport: "Informe editorial con referencia [1].",
    visitorAnswer: "La afirmación solo cita una fuente no pertinente [2].",
    expandedAnswer: "La explicación conserva evidencia directa [1].",
    sourceRelevance: [
      { sourceId: 1, classification: "direct", reason: "El contenido explica directamente el elemento estructural." },
      { sourceId: 2, classification: "related_insufficient", reason: "El contenido aborda un tema cercano, pero no responde la pregunta." }
    ],
    claimEvidence: [
      { section: "internalReport", claim: "Informe editorial con referencia [1].", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "La afirmación solo cita una fuente no pertinente [2].", assessment: "supported", sourceIds: [2] },
      { section: "expandedAnswer", claim: "La explicación conserva evidencia directa [1].", assessment: "supported", sourceIds: [1] }
    ]
  });
  assert.throws(() => parseResearchOutputCore(raw, 2), {
    code: "INVALID_RESEARCH_CITATION",
    subcode: "DIRECT_CITATIONS_INSUFFICIENT_AFTER_FILTER"
  });
});

test("detiene la síntesis cuando ninguna fuente es directamente pertinente", () => {
  const raw = JSON.stringify({
    internalReport: "La evidencia recuperada no permite responder la consulta.",
    visitorAnswer: "No se encontró evidencia directamente pertinente en las fuentes recuperadas.",
    expandedAnswer: "Las páginas disponibles no permiten establecer una respuesta técnica confiable.",
    sourceRelevance: [
      { sourceId: 1, classification: "related_insufficient", reason: "La página aborda un tema cercano, pero no responde lo preguntado." }
    ],
    claimEvidence: []
  });
  assert.throws(() => parseResearchOutputCore(raw, 1), { code: "NO_RELEVANT_RESEARCH_SOURCE", subcode: "NO_DIRECTLY_RELEVANT_SOURCE" });
});


test("limita el contenido enviado a los modelos sin alterar las fuentes completas del expediente", () => {
  const sources = Array.from({ length: 8 }, (_, index) => ({
    id: index + 1,
    title: "Fuente técnica " + (index + 1),
    url: "https://example.org/source-" + (index + 1),
    publishedDate: null,
    sourceQuality: null,
    score: 0.9,
    excerpt: "Extracto técnico pertinente. ".repeat(100),
    extractedContent: "Contenido técnico completo. ".repeat(500) + "MARCADOR_FINAL_NO_ENVIAR"
  }));
  const originalContentLength = sources[0].extractedContent.length;
  const prompt = buildResearchPrompt("¿Qué es el peralte de una viga?", sources);
  assert.ok(prompt.user.length < 24000);
  assert.ok(prompt.user.length < 24000);
  assert.doesNotMatch(prompt.user, /MARCADOR_FINAL_NO_ENVIAR/);
  assert.match(prompt.system, /una fuente que solo explica vigas metálicas, perfiles IPR\/IPS, celosías o estructuras de acero nunca es direct/);
  assert.match(prompt.system, /No la cites ni la uses para justificar afirmaciones de la respuesta pública sobre concreto/);
  assert.match(prompt.system, /Solo sería pertinente para una comparación si la propia consulta solicita comparar concreto y acero/);
  assert.match(prompt.system, /NO exijas que la fuente responda por sí sola toda la consulta/);
  assert.match(prompt.system, /transcripción identifica explícitamente el peralte como altura de una viga de concreto reforzado/);
  assert.match(prompt.system, /una fuente dedicada únicamente a acero no puede clasificarse direct/);
  assert.match(prompt.system, /tampoco puede recibir citas en visitorAnswer o expandedAnswer/);
  assert.equal(sources[0].extractedContent.length, originalContentLength);
  assert.equal(sources.length, 8);
});


test("permite configurar un modelo Gemini ligero y pensamiento MEDIUM para verificación", async () => {
  let capturedUrl = "";
  let capturedBody = null;
  const adapters = createProviderAdapters({
    geminiModel: "gemini-3.5-flash-lite",
    geminiThinkingLevel: "MEDIUM",
    env: { GEMINI_API_KEY: "gemini-test-key" },
    fetchImpl: async (url, init) => {
      capturedUrl = url;
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        async json() {
          return { candidates: [{ content: { parts: [{ text: rawResult }] } }] };
        }
      };
    }
  });

  await adapters[0].generate(
    { system: "Verificación", user: "Consulta" },
    "Consulta",
    [],
    { timeoutMs: 12000 }
  );

  assert.match(capturedUrl, /gemini-3\.5-flash-lite:generateContent/);
  assert.equal(capturedBody.generationConfig.thinkingConfig.thinkingLevel, "MEDIUM");
});


test("identifica cuando Gemini devuelve una respuesta vacía al verificador", async () => {
  const adapters = createProviderAdapters({
    geminiModel: "gemini-3.5-flash-lite",
    env: { GEMINI_API_KEY: "gemini-test-key" },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          promptFeedback: { blockReason: "SAFETY" },
          candidates: []
        };
      }
    })
  });

  await assert.rejects(
    adapters[0].generate(
      { system: "Verificación", user: "Consulta" },
      "Consulta",
      [],
      { timeoutMs: 12000 }
    ),
    { code: "PROVIDER_EMPTY_RESPONSE", subcode: "GEMINI_SAFETY" }
  );
});
