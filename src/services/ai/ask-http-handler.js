"use strict";

const { AskInputError, AskAdapterError, validateQuestion } = require("./ask-orchestrator");

const MAX_BODY_BYTES = 8192;

function send(res, statusCode, payload) {
  return res.status(statusCode).json(payload);
}

function parseBody(req) {
  const contentLength = Number(req.headers && req.headers["content-length"]);

  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    const error = new Error("El cuerpo de la solicitud supera el límite permitido.");
    error.code = "BODY_TOO_LARGE";
    throw error;
  }

  let body = req.body;

  if (typeof body === "string" && Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) {
    const error = new Error("El cuerpo de la solicitud supera el límite permitido.");
    error.code = "BODY_TOO_LARGE";
    throw error;
  }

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

  if (typeof req.body !== "string") {
    let serialized;
    try {
      serialized = JSON.stringify(body);
    } catch {
      const error = new Error("El cuerpo de la solicitud no es válido.");
      error.code = "INVALID_BODY";
      throw error;
    }

    if (Buffer.byteLength(serialized || "", "utf8") > MAX_BODY_BYTES) {
      const error = new Error("El cuerpo de la solicitud supera el límite permitido.");
      error.code = "BODY_TOO_LARGE";
      throw error;
    }
  }

  return body;
}

function createAskHttpHandler(orchestrator, options = {}) {
  if (!orchestrator || typeof orchestrator.ask !== "function") {
    throw new TypeError("Se requiere un orquestador con el método ask().");
  }

  return async function askHttpHandler(req, res) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");

    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return send(res, 405, {
        error: {
          code: "METHOD_NOT_ALLOWED",
          message: "Este recurso solo acepta solicitudes POST."
        }
      });
    }

    let body;

    try {
      body = parseBody(req);
    } catch (error) {
      const status = error.code === "BODY_TOO_LARGE" ? 413 : 400;
      return send(res, status, {
        error: {
          code: error.code || "INVALID_REQUEST",
          message: error.message
        }
      });
    }

    let question;
    try {
      question = validateQuestion(body.question);
    } catch (error) {
      if (error instanceof AskInputError) {
        return send(res, 400, {
          error: { code: error.code, message: error.message }
        });
      }
      return send(res, 400, {
        error: { code: "INVALID_QUESTION", message: "La pregunta no es válida." }
      });
    }

    if (typeof options.beforeAsk === "function") {
      try {
        const allowed = await options.beforeAsk(req, question);
        if (allowed === false) {
          return send(res, 429, {
            error: {
              code: "PUBLIC_RATE_LIMITED",
              message: "Se alcanzó el límite temporal de consultas. Inténtalo más tarde."
            }
          });
        }
      } catch (error) {
        console.error("[ask:http] quota_check_failed", {
          name: error && error.name,
          code: error && error.code
        });
        return send(res, 503, {
          error: {
            code: error && error.code === "PUBLIC_RATE_LIMIT_NOT_CONFIGURED"
              ? error.code
              : "PUBLIC_RATE_LIMIT_UNAVAILABLE",
            message: "El servicio de consulta no está disponible temporalmente."
          }
        });
      }
    }

    try {
      const result = await orchestrator.ask({ question, locale: body.locale });
      return send(res, 200, result);
    } catch (error) {
      const providerAttempts = Array.isArray(error && error.attempts)
        ? error.attempts.map((attempt) => ({
            provider: attempt && typeof attempt.provider === "string" ? attempt.provider : "unknown",
            model: attempt && typeof attempt.model === "string" ? attempt.model : null,
            code: attempt && typeof attempt.code === "string" ? attempt.code : "AI_PROVIDER_ERROR"
          }))
        : undefined;
      console.error("[ask:http] orchestration_failed", {
        requestId: req.headers && (req.headers["x-vercel-id"] || req.headers["x-request-id"]) || null,
        name: error && error.name,
        code: error && error.code,
        providerAttempts
      });

      if (error instanceof AskInputError) {
        return send(res, 400, {
          error: {
            code: error.code,
            message: error.message
          }
        });
      }

      if (error instanceof AskAdapterError) {
        const notReady = error.code === "ADAPTER_NOT_CONFIGURED";
        return send(res, 503, {
          error: {
            code: notReady ? "SERVICE_NOT_READY" : "KNOWLEDGE_PIPELINE_UNAVAILABLE",
            message: notReady
              ? "El servicio de consulta todavía no está conectado a sus componentes de conocimiento."
              : "No fue posible completar la consulta en este momento."
          }
        });
      }

      // Los adaptadores externos pueden fallar por credenciales, cuotas,
      // facturación deshabilitada o indisponibilidad. No se filtran sus detalles.
      const code = error && typeof error.code === "string" ? error.code : "";
      if (code.startsWith("SUPABASE_RETRIEVER_") ||
          code.startsWith("AI_PROVIDER_") ||
          code === "AI_PROVIDERS_EXHAUSTED") {
        return send(res, 503, {
          error: {
            code: "SERVICE_TEMPORARILY_UNAVAILABLE",
            message: "El servicio de consulta no está disponible temporalmente. Inténtalo más tarde."
          }
        });
      }

      return send(res, 500, {
        error: {
          code: "INTERNAL_ERROR",
          message: "Ocurrió un error interno al procesar la consulta."
        }
      });
    }
  };
}

module.exports = {
  createAskHttpHandler,
  parseBody,
  MAX_BODY_BYTES
};
