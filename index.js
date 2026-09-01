#!/usr/bin/env node
/**
 * AdTest MCP server — exposes the AI-only ad-analysis API as a Claude tool.
 *
 * Auth: set ADTEST_API_KEY to your AdTest developer API key
 * (https://app.adtest.ai → Developer settings). Override the endpoint with
 * ADTEST_API_BASE if needed (default https://app.adtest.ai/adtest-api).
 *
 * Tool: analyze_advert(url | file_path | text, brand_url?) → AI analysis text.
 *
 * Uses the ASYNC job flow (submit → poll) so VIDEO works: a long synchronous
 * request would be cut off by the CDN edge timeout (~100s), but video analysis
 * can take several minutes. Each successful analysis costs 1 credit from the
 * wallet tied to the API key.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { readFileSync } from "node:fs";
import { basename } from "node:path";

const API_KEY = process.env.ADTEST_API_KEY || "";
const API_BASE = (process.env.ADTEST_API_BASE || "https://app.adtest.ai/adtest-api").replace(/\/+$/, "");

// Poll cadence + ceiling. Video (analyzeVideo + TwelveLabs) can take minutes.
const POLL_INTERVAL_MS = 3000;
const POLL_TIMEOUT_MS = Number(process.env.ADTEST_POLL_TIMEOUT_MS || 15 * 60 * 1000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TOOL = {
  name: "analyze_advert",
  description:
    "Run an AI-only analysis of an advert and get a detailed scoring report. " +
    "Provide exactly ONE of: `url` (a public image or video URL), `file_path` " +
    "(a local image/video file to upload), or `text` (ad copy). Optionally pass " +
    "`brand_url` to improve brand/logo detection. Video is supported and may take " +
    "a few minutes. Each successful analysis costs 1 credit from your AdTest wallet.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "Public URL of an image or video advert" },
      file_path: { type: "string", description: "Local path to an image or video file to upload" },
      text: { type: "string", description: "Ad copy text to analyze" },
      brand_url: { type: "string", description: "Advertiser brand/website URL (optional)" },
    },
  },
};

const server = new Server(
  { name: "adtest-ai-analysis", version: "1.1.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [TOOL] }));

const errorResult = (text) => ({ content: [{ type: "text", text }], isError: true });

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name !== TOOL.name) {
    return errorResult(`Unknown tool: ${req.params.name}`);
  }
  if (!API_KEY) {
    return errorResult(
      "Missing ADTEST_API_KEY. Set it to your AdTest developer API key (app.adtest.ai → Developer settings).",
    );
  }
  const { url, file_path, text, brand_url } = req.params.arguments || {};
  if (!url && !file_path && !text) {
    return errorResult("Provide one of: url, file_path, or text.");
  }

  const submitEndpoint = `${API_BASE}/developer/ai-analysis/jobs`;

  // 1) Submit the job → expect 202 { job_id }.
  let resp;
  try {
    if (file_path) {
      const buf = readFileSync(file_path);
      const form = new FormData();
      form.append("file", new Blob([buf]), basename(file_path));
      if (brand_url) form.append("brand_url", brand_url);
      resp = await fetch(submitEndpoint, { method: "POST", headers: { "x-api-key": API_KEY }, body: form });
    } else {
      resp = await fetch(submitEndpoint, {
        method: "POST",
        headers: { "x-api-key": API_KEY, "content-type": "application/json" },
        body: JSON.stringify({ url, text, brand_url }),
      });
    }
  } catch (e) {
    return errorResult(`Request error: ${e.message}`);
  }

  let sub = {};
  try { sub = await resp.json(); } catch { /* non-JSON body */ }
  if (!resp.ok || !sub.job_id) {
    const err = sub.error || `HTTP ${resp.status}`;
    const hint = err === "insufficient_funds" ? " — top up your AdTest wallet." : "";
    const detail = sub.detail ? ` (${sub.detail})` : "";
    return errorResult(`Analysis failed: ${err}${detail}${hint}`);
  }

  // 2) Poll until the job is complete or failed.
  const pollUrl = `${submitEndpoint}/${sub.job_id}`;
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  let data = null;
  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
    let pr;
    try {
      pr = await fetch(pollUrl, { headers: { "x-api-key": API_KEY } });
    } catch {
      continue; // transient network blip — keep polling
    }
    if (pr.status === 429) continue; // rate-limited poll — back off one interval
    let pj = {};
    try { pj = await pr.json(); } catch { continue; }
    if (pj.status === "complete") { data = pj; break; }
    if (pj.status === "failed") {
      return errorResult(`Analysis failed: ${pj.error || "analysis_failed"}`);
    }
    // status === "processing" → keep polling
  }

  if (!data) {
    return errorResult(
      `Analysis is still processing after ${Math.round(POLL_TIMEOUT_MS / 60000)} min ` +
      `(job ${sub.job_id}). It may still finish — try again shortly.`,
    );
  }

  const a = data.analysis || {};
  const c = data.charge || {};
  const sym = c.symbol || "$";
  const footer = `\n\n— charged ${sym}${c.amount ?? 1} ${c.currency || ""} (balance: ${sym}${c.balance_after ?? "?"}), model: ${a.model || "?"}`.replace(/\s+\)/, ")");
  return { content: [{ type: "text", text: (a.text || "(no analysis returned)") + footer }] };
});

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("adtest-ai-analysis MCP server running on stdio");
