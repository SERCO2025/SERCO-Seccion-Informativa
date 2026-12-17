"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { parseResearchOutput } = require("../src/services/research/sequential-research-provider");

test("reconstruye el índice cuando falta una entrada para una oración citada", () => {
  const raw = JSON.stringify({
    internalReport: "El informe técnico cita la fuente documental [1].",
    visitorAnswer: "Una trabe transmite cargas hacia sus apoyos [1]. Su diseño depende de las condiciones estructurales [1].",
    expandedAnswer: "La función de la trabe depende del sistema estructural [1].",
    sourceRelevance: [{ sourceId: 1, classification: "direct", reason: "La fuente aborda directamente la consulta técnica." }],
    claimEvidence: [
      {
        section: "internalReport",
        claim: "El informe técnico cita la fuente documental [1].",
        assessment: "supported",
        sourceIds: [1]
      },
      {
        section: "visitorAnswer",
        claim: "Una trabe transmite cargas hacia sus apoyos [1].",
        assessment: "supported",
        sourceIds: [1]
      },
      {
        section: "expandedAnswer",
        claim: "La función de la trabe depende del sistema estructural [1].",
        assessment: "supported",
        sourceIds: [1]
      }
    ]
  });

  const parsed = parseResearchOutput(raw, 1);

  assert.equal(parsed.claimEvidenceMethod, "server_reconstructed_from_citations_unverified");
  assert.equal(parsed.claimEvidence.length, 4);
  assert.equal(
    parsed.claimEvidence[2].claim,
    "Su diseño depende de las condiciones estructurales [1]."
  );
  assert.deepEqual(
    parsed.claimEvidence.map((item) => item.assessment),
    ["uncertain", "uncertain", "uncertain", "uncertain"]
  );
});

test("no reconstruye si la respuesta ampliada se queda sin afirmaciones citadas", () => {
  const raw = JSON.stringify({
    internalReport: "El informe técnico cita la fuente documental [1].",
    visitorAnswer: "Una trabe transmite cargas hacia sus apoyos [1].",
    expandedAnswer: "La explicación ampliada no incluye referencias verificables.",
    sourceRelevance: [{ sourceId: 1, classification: "direct", reason: "La fuente aborda directamente la consulta técnica." }],
    claimEvidence: [
      {
        section: "internalReport",
        claim: "El informe técnico cita la fuente documental [1].",
        assessment: "supported",
        sourceIds: [1]
      },
      {
        section: "visitorAnswer",
        claim: "Una trabe transmite cargas hacia sus apoyos [1].",
        assessment: "supported",
        sourceIds: [1]
      }
    ]
  });

  assert.throws(() => parseResearchOutput(raw, 1), {
    code: "INVALID_RESEARCH_OUTPUT",
    subcode: "UNCITED_EXPANDED_STATEMENT"
  });
});
