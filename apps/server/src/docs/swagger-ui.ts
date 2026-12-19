import type { INestApplication } from "@nestjs/common";
import type { Express, Request, Response } from "express";
import swaggerUi from "swagger-ui-express";

import { OPENAPI_SPEC } from "./openapi";

const LIGHT_ONLY_JS = `
(function () {
  function forceLightMode() {
    if (document.documentElement.classList.contains("dark-mode")) {
      document.documentElement.classList.remove("dark-mode");
    }
  }
  forceLightMode();
  const observer = new MutationObserver(forceLightMode);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class"],
  });
  document.addEventListener("DOMContentLoaded", forceLightMode);
  window.addEventListener("load", forceLightMode);
})();
`;

const FROSTSLOT_SWAGGER_CSS = `
  html,
  :root {
    color-scheme: light only !important;
    background: #f8fafc !important;
  }

  body {
    margin: 0;
    background: #f8fafc !important;
    color: #0f172a;
    font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }

  .swagger-ui {
    font-family: inherit;
    color: #0f172a;
    background: #f8fafc;
  }

  /* Light-only FrostSlot top bar */
  .swagger-ui .topbar {
    background: #ffffff;
    padding: 14px 0;
    border-bottom: 1px solid #e2e8f0;
    box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
  }

  .swagger-ui .topbar .topbar-wrapper {
    max-width: 1280px;
    padding: 0 24px;
  }

  .swagger-ui .topbar .link {
    display: inline-flex;
    align-items: center;
    gap: 10px;
  }

  .swagger-ui .topbar .link svg {
    display: none;
  }

  .swagger-ui .topbar .link::before {
    content: "❄ FrostSlot";
    color: #0f172a;
    font-size: 1.15rem;
    font-weight: 700;
    letter-spacing: -0.02em;
  }

  .swagger-ui .topbar .link::after {
    content: "API Docs";
    color: #0369a1;
    font-size: 0.72rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    padding: 2px 8px;
    border-radius: 999px;
    border: 1px solid #bae6fd;
    background: #e0f2fe;
  }

  .swagger-ui .topbar .download-url-wrapper,
  .swagger-ui .topbar .dark-mode-toggle {
    display: none !important;
  }

  /* Page container */
  .swagger-ui .wrapper {
    max-width: 1280px;
    padding: 0 24px;
  }

  /* Info hero card */
  .swagger-ui .information-container {
    background: #ffffff;
    border: 1px solid #e2e8f0;
    border-radius: 14px;
    margin: 24px auto 18px;
    padding: 24px 28px;
    max-width: 1232px;
    box-shadow: 0 1px 3px rgba(15, 23, 42, 0.06);
  }

  .swagger-ui .info {
    margin: 0;
  }

  .swagger-ui .info .title {
    color: #0f172a;
    font-size: 1.85rem;
    font-weight: 750;
    letter-spacing: -0.03em;
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .swagger-ui .info .title small {
    background: #0ea5e9;
    border-radius: 999px;
    padding: 4px 10px;
    top: 0;
  }

  .swagger-ui .info .title small.version-stamp {
    background: #0f172a;
  }

  .swagger-ui .info .description {
    margin-top: 14px;
    line-height: 1.6;
    color: #334155;
  }

  .swagger-ui .info .description h3 {
    color: #0c4a6e;
    font-size: 0.95rem;
    font-weight: 700;
    margin: 16px 0 6px;
  }

  .swagger-ui .info .description code {
    background: #f1f5f9;
    color: #0369a1;
    border: 1px solid #e2e8f0;
    padding: 1px 5px;
    border-radius: 5px;
    font-size: 0.85em;
  }

  /* Filter search box */
  .swagger-ui .filter-container {
    margin: 12px 0 8px;
  }

  .swagger-ui .filter .operation-filter-input {
    border: 1px solid #cbd5e1;
    border-radius: 10px;
    padding: 10px 14px;
    font-size: 0.92rem;
    background: #ffffff;
    box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
  }

  .swagger-ui .filter .operation-filter-input:focus {
    border-color: #0ea5e9;
    outline: none;
    box-shadow: 0 0 0 3px rgba(14, 165, 233, 0.18);
  }

  /* Server selector bar */
  .swagger-ui .scheme-container {
    background: #ffffff;
    border: 1px solid #e2e8f0;
    border-radius: 12px;
    box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
    margin: 0 auto 20px;
    padding: 14px 24px;
    max-width: 1232px;
  }

  /* Tag sections */
  .swagger-ui .opblock-tag {
    font-size: 1.2rem;
    font-weight: 700;
    color: #0f172a;
    border-bottom: 1px solid #e2e8f0;
    padding: 12px 4px;
    margin-top: 14px;
  }

  .swagger-ui .opblock-tag small {
    font-size: 0.85rem;
    color: #475569;
    font-weight: 400;
  }

  /* Operation cards */
  .swagger-ui .opblock {
    border-radius: 10px;
    box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
    margin-bottom: 10px;
    overflow: hidden;
  }

  .swagger-ui .opblock.opblock-get {
    border-color: #bae6fd;
    background: #f0f9ff;
  }

  .swagger-ui .opblock.opblock-get .opblock-summary-method {
    background: #0284c7;
    border-radius: 6px;
  }

  .swagger-ui .opblock.opblock-post {
    border-color: #a7f3d0;
    background: #ecfdf5;
  }

  .swagger-ui .opblock.opblock-post .opblock-summary-method {
    background: #059669;
    border-radius: 6px;
  }

  .swagger-ui .opblock .opblock-summary-path {
    font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.9rem;
    color: #0f172a;
  }

  /* Buttons */
  .swagger-ui .btn {
    border-radius: 8px;
    box-shadow: none;
    font-weight: 600;
  }

  .swagger-ui .btn.execute {
    background: #0284c7;
    border-color: #0284c7;
  }

  .swagger-ui .btn.execute:hover {
    background: #0369a1;
  }

  /* Schemas / models card */
  .swagger-ui section.models {
    background: #ffffff;
    border: 1px solid #e2e8f0;
    border-radius: 12px;
    margin-top: 28px;
  }

  .swagger-ui section.models h4 {
    color: #0f172a;
    font-weight: 700;
  }

  .swagger-ui .model-box {
    background: #f8fafc;
    border-radius: 8px;
  }

  /* Tables & response blocks */
  .swagger-ui table.responses-table thead td,
  .swagger-ui table.parameters thead tr td {
    color: #334155;
    font-weight: 700;
  }

  .swagger-ui .highlight-code {
    border-radius: 8px;
  }
`;

/**
 * Mounts interactive Swagger UI documentation at `/api-docs` and serves the
 * raw OpenAPI 3.0.3 JSON document at `/api-docs-json` and `/api-docs/openapi.json`.
 */
export function setupSwaggerDocs(app: INestApplication): void {
  const expressApp = app.getHttpAdapter().getInstance() as Express;

  const sendSpec = (_req: Request, res: Response) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.status(200).json(OPENAPI_SPEC);
  };

  expressApp.get("/api-docs-json", sendSpec);
  expressApp.get("/api-docs/openapi.json", sendSpec);
  expressApp.get("/api-docs/light-only.js", (_req: Request, res: Response) => {
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.status(200).send(LIGHT_ONLY_JS);
  });

  expressApp.use(
    "/api-docs",
    swaggerUi.serve,
    swaggerUi.setup(OPENAPI_SPEC, {
      customSiteTitle: "FrostSlot API Documentation — Swagger UI",
      customCss: FROSTSLOT_SWAGGER_CSS,
      customJs: "/api-docs/light-only.js",
      swaggerOptions: {
        docExpansion: "list",
        filter: true,
        displayRequestDuration: true,
        tryItOutEnabled: true,
        defaultModelsExpandDepth: 2,
        defaultModelExpandDepth: 2,
        persistAuthorization: true,
        deepLinking: true,
        syntaxHighlight: {
          activate: true,
          theme: "idea",
        },
      },
    }),
  );
}
