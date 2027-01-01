"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const question = "¿Qué es una mojonera topográfica y para qué se utiliza?";
const baseUrl = process.env.SERCO_E2E_PREVIEW_URL;
const commitSha = process.env.GITHUB_SHA || "desconocido";
const runUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
  ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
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

async function main() {
  const origin = assertAllowedPreview(baseUrl || "");
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ locale: "es-MX" });
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  let externalConsentFound = false;
  let externalResearchStarted = false;
  let externalResearchFinished = false;
  let failure = "";

  try {
    const targetUrl = `${origin}/?pregunta=${encodeURIComponent(question)}`;
    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.locator("#query").waitFor({ state: "visible", timeout: 15000 });
    await page.locator("#searchForm").evaluate(form => form.requestSubmit());
    await page.waitForFunction(() => {
      const meta = document.querySelector("#officialMeta");
      return meta && /COBERTURA:/i.test(meta.textContent || "");
    }, null, { timeout: 45000 });

    const officialMeta = await page.locator("#officialMeta").innerText();
    const officialText = await page.locator("#officialText").innerText();
    externalConsentFound = await page.locator("#consentPanel").evaluate(node => !node.classList.contains("hidden"));

    if (externalConsentFound) {
      await page.locator("#researchYes").click();
      externalResearchStarted = true;
      await page.waitForFunction(() => {
        const panel = document.querySelector("#researchPanel");
        const status = document.querySelector("#status");
        const consent = document.querySelector("#consentPanel");
        const busy = document.querySelector("#askButton")?.disabled;
        const panelVisible = panel && !panel.classList.contains("hidden");
        const consentVisible = consent && !consent.classList.contains("hidden");
        return !busy && (panelVisible || consentVisible);
      }, null, { timeout: 90000 });
      externalResearchFinished = true;
    } else {
      failure = "La biblioteca oficial no solicitó autorización externa; la prueba se detuvo para evitar consumir búsquedas innecesarias.";
    }

    await page.waitForTimeout(800);
    const visibleText = await page.locator("body").innerText();
    const report = {
      test: "SERCO public research end-to-end",
      question,
      startedAt,
      finishedAt: new Date().toISOString(),
      previewUrl: origin,
      pageUrl: page.url(),
      commitSha,
      workflowRunUrl: runUrl,
      officialMeta,
      officialText,
      externalConsentFound,
      externalResearchStarted,
      externalResearchFinished,
      pageErrors,
      failure,
      visibleText
    };
    fs.writeFileSync(path.join(outputDir, "serco-e2e-report.json"), JSON.stringify(report, null, 2), "utf8");
    fs.writeFileSync(path.join(outputDir, "serco-e2e-report.txt"),
      [
        "PRUEBA INTEGRAL SERCO · SECCIÓN INFORMATIVA",
        `Fecha: ${report.finishedAt}`,
        `Versión: ${commitSha}`,
        `Preview: ${origin}`,
        `URL de prueba: ${report.pageUrl}`,
        `Pregunta: ${question}`,
        `Cobertura oficial: ${officialMeta}`,
        `Autorización externa visible: ${externalConsentFound}`,
        `Investigación externa iniciada: ${externalResearchStarted}`,
        `Investigación externa finalizada: ${externalResearchFinished}`,
        `Errores JavaScript: ${pageErrors.length ? pageErrors.join(" | ") : "Ninguno"}`,
        `Resultado: ${failure || "Recorrido completado; revisar el texto capturado."}`,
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
      pageErrors,
      failure,
      visibleText
    };
    fs.writeFileSync(path.join(outputDir, "serco-e2e-report.json"), JSON.stringify(report, null, 2), "utf8");
    fs.writeFileSync(path.join(outputDir, "serco-e2e-report.txt"),
      `PRUEBA INTEGRAL SERCO\nFecha: ${report.finishedAt}\nVersión: ${commitSha}\nPreview: ${origin}\nURL: ${report.pageUrl}\nError: ${failure}\n\nTEXTO VISIBLE CAPTURADO\n${visibleText}`,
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
