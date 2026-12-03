#!/usr/bin/env node
/**
 * OpenMAIC MCP server — exposes the open.maic.chat classroom generation API
 * (or any self-hosted OpenMAIC instance) as MCP tools.
 *
 * Configuration (environment variables):
 *   OPENMAIC_BASE_URL     Base URL of the OpenMAIC instance.
 *                         Default: https://open.maic.chat
 *   OPENMAIC_ACCESS_CODE  Access code (starts with sk-) from open.maic.chat.
 *                         Sent as `Authorization: Bearer <code>` on every request.
 *                         Required for the hosted instance; optional for
 *                         self-hosted instances without ACCESS_CODE set.
 */

import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const BASE_URL = (process.env.OPENMAIC_BASE_URL || "https://open.maic.chat").replace(/\/+$/, "");
const ACCESS_CODE = process.env.OPENMAIC_ACCESS_CODE || "";

function authHeaders(): Record<string, string> {
  return ACCESS_CODE ? { Authorization: `Bearer ${ACCESS_CODE}` } : {};
}

interface ApiResult {
  ok: boolean;
  status: number;
  body: unknown;
}

async function api(path: string, init: RequestInit = {}): Promise<ApiResult> {
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}${path}`, {
      ...init,
      headers: { ...authHeaders(), ...(init.headers as Record<string, string> | undefined) },
    });
  } catch (err) {
    // fetch() reports every network failure as "fetch failed"; the reason (DNS, refused
    // connection, TLS) is only on `cause`, and it is the part the user can act on.
    const cause = err instanceof Error ? (err.cause as NodeJS.ErrnoException | undefined) : undefined;
    const reason = cause?.code ?? cause?.message ?? (err instanceof Error ? err.message : String(err));
    throw new Error(
      `Could not reach the OpenMAIC server at ${BASE_URL} (${reason}). Check OPENMAIC_BASE_URL and ` +
        `that this machine can resolve and reach that host.`,
    );
  }
  let body: unknown;
  const text = await res.text();
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { ok: res.ok, status: res.status, body };
}

/** Map common HTTP errors to actionable messages (per the OpenMAIC hosted-mode contract). */
function describeError(status: number, body: unknown): string {
  const detail = typeof body === "string" ? body : JSON.stringify(body);
  if (status === 401) {
    return `401 Unauthorized — the access code is invalid or missing. Set OPENMAIC_ACCESS_CODE (get one at ${BASE_URL}). Server said: ${detail}`;
  }
  if (status === 403) {
    return `403 Forbidden — likely the daily generation quota (10/day on the hosted instance) is exhausted; it resets at midnight. Server said: ${detail}`;
  }
  return `HTTP ${status}: ${detail}`;
}

function jsonContent(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

function errorContent(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

interface ParsedPdf {
  text: string;
  fileName: string;
  pageCount?: number;
  parser?: string;
  /** Images the server extracted. Only counted: they come back as base64 and are not needed here. */
  imageCount: number;
}

type ParsePdfResult = { ok: true; pdf: ParsedPdf } | { ok: false; message: string };

/** The part of the /api/parse-pdf response this server reads. */
interface ParsePdfResponse {
  data?: { text?: unknown; images?: unknown; metadata?: Record<string, unknown> };
}

/** Upload a local PDF to /api/parse-pdf and keep only its text and a few facts about it. */
async function parsePdfFile(filePath: string, providerId?: string): Promise<ParsePdfResult> {
  let buffer: Buffer;
  try {
    buffer = await readFile(filePath);
  } catch (err) {
    return {
      ok: false,
      message: `Could not read file ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const fileName = basename(filePath);
  const form = new FormData();
  form.append("pdf", new Blob([new Uint8Array(buffer)], { type: "application/pdf" }), fileName);
  if (providerId) form.append("providerId", providerId);

  const res = await api("/api/parse-pdf", { method: "POST", body: form });
  if (!res.ok) return { ok: false, message: describeError(res.status, res.body) };

  const data = (res.body as ParsePdfResponse | null)?.data;
  if (!data || typeof data.text !== "string") {
    const got = JSON.stringify(res.body).slice(0, 500);
    return { ok: false, message: `Unexpected response from /api/parse-pdf: ${got}` };
  }
  const { pageCount, parser } = data.metadata ?? {};
  return {
    ok: true,
    pdf: {
      text: data.text,
      fileName,
      ...(typeof pageCount === "number" ? { pageCount } : {}),
      ...(typeof parser === "string" ? { parser } : {}),
      imageCount: Array.isArray(data.images) ? data.images.length : 0,
    },
  };
}

const server = new McpServer({
  name: "openmaic",
  version: "0.1.0",
});

server.registerTool(
  "check_health",
  {
    title: "Check OpenMAIC health",
    description:
      "Verify connectivity and authentication with the OpenMAIC server, and report which optional " +
      "capabilities (webSearch, imageGeneration, videoGeneration, tts) it supports. Call this before " +
      "generate_classroom when you intend to enable optional features — only enable a feature flag if " +
      "the corresponding capability is true.",
    inputSchema: {},
  },
  async () => {
    const res = await api("/api/health");
    if (!res.ok) return errorContent(describeError(res.status, res.body));
    return jsonContent(res.body);
  },
);

server.registerTool(
  "generate_classroom",
  {
    title: "Generate an AI classroom",
    description:
      "Submit an asynchronous classroom generation job to OpenMAIC. Turns a topic description (and " +
      "optionally a reference PDF) into a full interactive lesson with slides, quizzes, and AI " +
      "teacher/classmate agents. Returns a jobId immediately — generation takes minutes, so poll with " +
      "get_job_status until status is 'succeeded' or 'failed'. Do not submit another job while one is " +
      "still queued or running.",
    inputSchema: {
      requirement: z
        .string()
        .min(1)
        .describe(
          'What to teach, e.g. "Create an introductory classroom on quantum mechanics for high school students"',
        ),
      pdfPath: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Absolute path to a reference PDF on the machine running this MCP server. It is parsed on the " +
            "OpenMAIC server and attached to the job — the preferred way to build a lesson from a PDF.",
        ),
      pdfContent: z
        .string()
        .optional()
        .describe(
          "Reference text to build the lesson from, when there is no PDF file to point pdfPath at. " +
            "Ignored if pdfPath is given.",
        ),
      language: z
        .string()
        .min(1)
        .optional()
        .describe(
          'Lesson language, e.g. "English", "Sinhala" or "zh-CN". Without it the server infers the ' +
            "language from the requirement text.",
        ),
      enableWebSearch: z
        .boolean()
        .optional()
        .describe("Include web search context in outline generation (requires webSearch capability)"),
      enableImageGeneration: z
        .boolean()
        .optional()
        .describe("Allow generated images in slides (requires imageGeneration capability)"),
      enableVideoGeneration: z
        .boolean()
        .optional()
        .describe("Allow generated videos in slides (requires videoGeneration capability)"),
      enableTTS: z
        .boolean()
        .optional()
        .describe("Generate server-side TTS narration audio (requires tts capability)"),
      agentMode: z
        .enum(["default", "generate"])
        .optional()
        .describe(
          '"default" uses built-in agents; "generate" lets the LLM create agent profiles tailored to the course',
        ),
    },
  },
  async ({ requirement, pdfPath, pdfContent, language, ...flags }) => {
    let referenceText = pdfContent;
    let attachedPdf: { fileName: string; pageCount?: number; textLength: number } | undefined;
    if (pdfPath) {
      const parsed = await parsePdfFile(pdfPath);
      if (!parsed.ok) return errorContent(parsed.message);
      const { text, fileName, pageCount } = parsed.pdf;
      if (!text.trim()) {
        return errorContent(
          `No text could be extracted from ${pdfPath} — it is probably a scanned PDF without a text ` +
            `layer. Run OCR on it first, or pass the material as pdfContent.`,
        );
      }
      referenceText = text;
      attachedPdf = { fileName, ...(pageCount != null ? { pageCount } : {}), textLength: text.length };
    }

    const body = {
      ...flags,
      // Current servers have no `language` field: they infer the teaching language from the
      // requirement, so it has to be stated there. Older servers read the two legacy codes.
      requirement: language ? `${requirement}\n\nLesson language: ${language}` : requirement,
      ...(language === "zh-CN" || language === "en-US" ? { language } : {}),
      // The server takes an object here; a bare string makes it fail with HTTP 500. It builds the
      // lesson from the text alone, so the extracted images are not sent.
      ...(referenceText ? { pdfContent: { text: referenceText, images: [] } } : {}),
    };

    const res = await api("/api/generate-classroom", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) return errorContent(describeError(res.status, res.body));
    return jsonContent(attachedPdf ? { ...(res.body as Record<string, unknown>), attachedPdf } : res.body);
  },
);

server.registerTool(
  "get_job_status",
  {
    title: "Check classroom generation job",
    description:
      "Poll the status of a classroom generation job. Returns status (queued | running | succeeded | " +
      "failed), step, progress, scenesGenerated/totalScenes, and — once succeeded — result.classroomId " +
      "and result.url (the shareable classroom link). Poll no more often than every 30–60 seconds; never " +
      "resubmit a job because a single poll fails.",
    inputSchema: {
      jobId: z.string().min(1).describe("Job ID returned by generate_classroom"),
    },
  },
  async ({ jobId }) => {
    const res = await api(`/api/generate-classroom/${encodeURIComponent(jobId)}`);
    if (!res.ok) return errorContent(describeError(res.status, res.body));
    return jsonContent(res.body);
  },
);

server.registerTool(
  "parse_pdf",
  {
    title: "Parse a PDF for classroom generation",
    description:
      "Upload a local PDF to the OpenMAIC server and get back the text it extracts, to check what a " +
      "PDF-based lesson would be built from. To generate a classroom from the PDF, pass its path as " +
      "pdfPath to generate_classroom instead of copying this text. Uses the server's default parser " +
      "unless a providerId is given.",
    inputSchema: {
      filePath: z.string().min(1).describe("Absolute path to a local PDF file"),
      providerId: z
        .string()
        .optional()
        .describe('PDF parsing provider, e.g. "unpdf" (default) or "mineru"'),
    },
  },
  async ({ filePath, providerId }) => {
    const parsed = await parsePdfFile(filePath, providerId);
    if (!parsed.ok) return errorContent(parsed.message);
    return jsonContent(parsed.pdf);
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`OpenMAIC MCP server connected (base URL: ${BASE_URL}, auth: ${ACCESS_CODE ? "yes" : "no"})`);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
