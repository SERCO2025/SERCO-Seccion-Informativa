"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const question = "¿Qué es una mojonera topográfica y para qué se utiliza?";
const baseUrl = process.env.SERCO_E2E_PREVIEW_URL;
const mode = process.env.SERCO_E2E_MODE || "consent-only";
const commitSha = process.env.GITHUB_SHA || "desconocido";
const runUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
  ? process.env.GITHUB_SERVER_URL + "/" + process.env.GITHUB_REPOSITORY + "/actions/runs/" + process.env.GITHUB_RUN_ID
  : "";
const startedAt = new Date().toISOString();
const outputDir = path.join(process.cwd(), "artifacts");
fs.mkdirSync(outputDir, { recursive: true });

function assertAllowedPreview(url) {
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error("La URL de Preview no es válida."); }
  if (parsed.protocol !== "https:" || !/^seccion-informativa-[a-z0-9-]+-luca-team6\.vercel\.app$/i.test(parsed.hostname)) {
    throw new Error("La URL no pertenece al dominio Preview autorizado de Sección Informativa SERCO.");
  }
  return parsed.origin;
}

function classifyOutcome(title, reportText, statusText) {
  const combined = (title + "\n" + reportText + "\n" + statusText).toLowerCase();
  if (/respuesta externa verificada|respuesta complementaria/.test(String(title).toLowerCase())) return "verified";
  if (/síntesis no superó la verificación|no superó la verificación independiente/.test(combined)) return "verification_failed";
  if (/síntesis no disponible|investigación bloqueada|investigación sin fuentes pertinentes/.test(String(title).toLowerCase())) return "sources_or_synthesis_unavailable";
  if (/fuentes recuperadas/.test(String(title).toLowerCase())) return "sources_only_or_review";
  return "unknown";
}

async function main() {
  if (!["consent-only", "full"].includes(mode)) throw new Error("Modo de prueba no permitido.");
  const origin = assertAllowedPreview(baseUrl || "");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ locale: "es-MX" });
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  let externalConsentFound = false;
  let externalResearchStarted = false;
  let externalResearchFinished = false;
  let failure = "";
  let officialMeta = "";
  let officialText = "";
  let statusText = "";
  let researchTitle = "";
  let researchReport = "";
  let productOutcome = mode === "consent-only" ? "not_run_to_save_credits" : "not_completed";

  try {
    const targetUrl = origin + "/?pregunta=" + encodeURIComponent(question);
    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.locator("#query").waitFor({ state: "visible", timeout: 15000 });
    const prefilledQuestion = await page.locator("#query").inputValue();
    if (prefilledQuestion.trim() !== question) throw new Error("La pregunta no llegó precargada correctamente desde la URL.");
    await page.locator("#searchForm").evaluate(form => form.requestSubmit());
    await page.waitForFunction(() => {
      const meta = document.querySelector("#officialMeta");
      return meta && /COBERTURA:/i.test(meta.textContent || "");
    }, null, { timeout: 45000 });

    officialMeta = await page.locator("#officialMeta").innerText();
    officialText = await page.locator("#officialText").innerText();
    externalConsentFound = await page.locator("#consentPanel").evaluate(node => !node.classList.contains("hidden"));

    if (!/COBERTURA:\s*(INSUFFICIENT|PARTIAL)/i.test(officialMeta)) {
      failure = "La cobertura oficial no fue INSUFFICIENT/PARTIAL: " + officialMeta;
    } else if (!externalConsentFound) {
      failure = "La biblioteca oficial indicó cobertura insuficiente, pero no mostró el panel de autorización externa.";
    } else if (mode === "full") {
      await page.locator("#researchYes").click();
      externalResearchStarted = true;
      await page.waitForFunction(() => {
        const panel = document.querySelector("#researchPanel");
        const status = document.querySelector("#status");
        const busy = document.querySelector("#askButton")?.disabled;
        const panelVisible = panel && !panel.classList.contains("hidden");
        const finalStatus = /búsqueda terminada|investigación terminada|las fuentes se recuperaron/i.test(status?.textContent || "");
        return !busy && panelVisible && finalStatus;
      }, null, { timeout: 90000 });
      externalResearchFinished = true;
      researchTitle = await page.locator("#researchPanel").locator("h2").first().textContent().then(value => (value || "").trim()).catch(() => "");
      if (!researchTitle) {
        researchTitle = await page.locator("#researchPanel").evaluate(panel => {
          const heading = panel.querySelector("h2");
          return heading ? (heading.textContent || "").trim() : "";
        }).catch(() => "");
      }
      researchReport = await page.locator("#researchReport").innerText().catch(() => "");
      statusText = await page.locator("#status").innerText().catch(() => "");
      productOutcome = classifyOutcome(researchTitle, researchReport, statusText);
      if (productOutcome !== "verified") {
        failure = "La investigación externa terminó sin respuesta verificada. Resultado: " + productOutcome + ".";
      }
    }

    statusText = await page.locator("#status").innerText().catch(() => "");
    await page.waitForTimeout(500);
    const visibleText = await page.locator("body").innerText();
    const report = {
      test: "SERCO public research end-to-end",
      mode,
      question,
      startedAt,
      finishedAt: new Date().toISOString(),
      previewUrl: origin,
      pageUrl: page.url(),
      prefilledQuestion,
      commitSha,
      workflowRunUrl: runUrl,
      officialMeta,
      officialText,
      externalConsentFound,
      externalResearchStarted,
      externalResearchFinished,
      researchTitle,
      researchReport,
      statusText,
      productOutcome,
      pageErrors,
      failure,
      visibleText
    };
    fs.writeFileSync(path.join(outputDir, "serco-e2e-report.json"), JSON.stringify(report, null, 2), "utf8");
    fs.writeFileSync(path.join(outputDir, "serco-e2e-report.txt"),
      [
        "PRUEBA SERCO · SECCIÓN INFORMATIVA",
        "Modalidad: " + mode,
        "Fecha: " + report.finishedAt,
        "Versión: " + commitSha,
        "Preview: " + origin,
        "URL de prueba: " + report.pageUrl,
        "Pregunta: " + question,
        "Cobertura oficial: " + officialMeta,
        "Autorización externa visible: " + externalConsentFound,
        "Investigación externa iniciada: " + externalResearchStarted,
        "Investigación externa finalizada: " + externalResearchFinished,
        "Resultado funcional: " + productOutcome,
        "Estado visible: " + statusText,
        "Errores JavaScript: " + (pageErrors.length ? pageErrors.join(" | ") : "Ninguno"),
        "Resultado de prueba: " + (failure || "Correcto para la modalidad solicitada."),
        "",
        "TEXTO VISIBLE COMPLETO",
        visibleText
      ].join("\n"),
      "utf8"
    );

    if (failure || pageErrors.length) process.exitCode = 1;
  } catch (error) {
    failure = error && error.message ? error.message : String(error);
    const visibleText = await page.locator("body").innerText().catch(() => "");
    const report = {
      test: "SERCO public research end-to-end",
      mode,
      question,
      startedAt,
      finishedAt: new Date().toISOString(),
      previewUrl: origin,
      pageUrl: page.url(),
      commitSha,
      workflowRunUrl: runUrl,
      externalConsentFound,
      externalResearchStarted,
      externalResearchFinished,
      productOutcome,
      pageErrors,
      failure,
      visibleText
    };
    fs.writeFileSync(path.join(outputDir, "serco-e2e-report.json"), JSON.stringify(report, null, 2), "utf8");
    fs.writeFileSync(path.join(outputDir, "serco-e2e-report.txt"),
      "PRUEBA SERCO\nModalidad: " + mode + "\nFecha: " + report.finishedAt + "\nVersión: " + commitSha + "\nPreview: " + origin + "\nURL: " + report.pageUrl + "\nResultado funcional: " + productOutcome + "\nError: " + failure + "\n\nTEXTO VISIBLE CAPTURADO\n" + visibleText,
      "utf8"
    );
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  fs.writeFileSync(path.join(outputDir, "serco-e2e-fatal.txt"), error.stack || String(error), "utf8");
  process.exitCode = 1;
});
