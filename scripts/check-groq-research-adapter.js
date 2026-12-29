"use strict";

const {
  buildResearchPrompt,
  parseResearchOutput,
  createProviderAdapters
} = require("../src/services/research/sequential-research-provider");

async function main() {
  if (process.env.SERCO_GROQ_REAL_TEST_CONFIRM !== "yes") {
    throw new Error("Prueba detenida: confirma expresamente la solicitud real a Groq desde el formulario manual de GitHub Actions.");
  }
  if (!process.env.GROQ_API_KEY) {
    throw new Error("Prueba detenida: falta el secreto GROQ_API_KEY.");
  }

  const query = "¿Qué es el peralte total de una viga de concreto reforzado y qué función cumple en su comportamiento estructural?";
  const sources = [{
    id: 1,
    title: "Ficha ficticia de evaluación: viga de concreto reforzado",
    url: "https://example.invalid/serco-groq-fixture",
    publishedDate: null,
    score: null,
    sourceQuality: { label: "Fixture ficticio; no es una fuente documental" },
    excerpt: "Material sintético creado exclusivamente para comprobar el adaptador de investigación.",
    extractedContent: [
      "DOCUMENTO FICTICIO PARA PRUEBAS; NO DEBE CITARSE COMO FUENTE REAL.",
      "En una sección rectangular de concreto reforzado, el peralte total h es la dimensión vertical completa entre la cara superior y la cara inferior.",
      "El peralte efectivo d se mide desde la fibra extrema comprimida hasta el centroide del acero de refuerzo a tensión; no es sinónimo de h.",
      "La geometría de la sección influye en la rigidez y en la capacidad resistente a flexión, pero el diseño debe considerar las acciones, materiales, refuerzo, condiciones de apoyo y disposiciones normativas aplicables."
    ].join("\n"),
    evidenceText: "Ficha ficticia para verificar únicamente el funcionamiento técnico del adaptador; no constituye respaldo editorial.",
    evidenceOrigin: "local_test_fixture",
    images: []
  }];

  const prompt = buildResearchPrompt(query, sources);
  const adapters = createProviderAdapters();
  const groq = adapters.find((adapter) => adapter && adapter.provider === "groq");
  if (!groq || groq.configured === false) {
    throw new Error("Prueba detenida: el adaptador Groq no está configurado.");
  }

  const startedAt = Date.now();
  const generated = await groq.generate(prompt, query, sources);
  const parsed = parseResearchOutput(generated && generated.raw, sources.length);

  process.stdout.write(JSON.stringify({
    status: "completed",
    purpose: "Comprobación real aislada del adaptador Groq de investigación; no utiliza Tavily, Gemini, Cloudflare ni Supabase.",
    provider: groq.provider,
    model: groq.model || null,
    durationMs: Date.now() - startedAt,
    finishReason: generated.finishReason || null,
    usage: generated.usage || null,
    parsedOutputValid: true,
    sourceRelevanceEntries: parsed.sourceRelevance.length,
    claimEvidenceEntries: parsed.claimEvidence.length,
    visitorAnswer: parsed.visitorAnswer
  }, null, 2) + "\n");
}

main().catch((error) => {
  process.stderr.write(JSON.stringify({
    status: "failed",
    code: error && error.code || "GROQ_RESEARCH_REAL_TEST_FAILED",
    subcode: error && error.subcode || null,
    message: error && error.message || String(error)
  }, null, 2) + "\n");
  process.exitCode = 1;
});
