import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appDir = path.resolve(__dirname, "..");

const SERVER_PORT = Number(process.env.SCENE_EXPORT_PORT || 4173);
const SERVER_HOST = process.env.SCENE_EXPORT_HOST || "127.0.0.1";
const VIEWPORT_WIDTH = Number(process.env.SCENE_EXPORT_VIEWPORT_WIDTH || 2048);
const VIEWPORT_HEIGHT = Number(process.env.SCENE_EXPORT_VIEWPORT_HEIGHT || 1152);
const DEFAULT_RENDER_SCALE = Number(process.env.SCENE_EXPORT_DEVICE_SCALE_FACTOR || 1);
const MIN_RENDER_SCALE = 1;
const MAX_RENDER_SCALE = 2;
const FRAME_FILE_PADDING = 4;
const BROWSER_EXECUTABLE =
  process.env.SCENE_EXPORT_BROWSER ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const contentTypes = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".svg", "image/svg+xml"],
  [".wasm", "application/wasm"],
]);

function jsonResponse(response, statusCode, payload) {
  response.writeHead(statusCode, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store, no-cache, must-revalidate",
  });
  response.end(JSON.stringify(payload));
}

function textResponse(response, statusCode, message) {
  response.writeHead(statusCode, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store, no-cache, must-revalidate",
  });
  response.end(message);
}

function binaryResponse(response, statusCode, contentType, filename, buffer) {
  response.writeHead(statusCode, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Content-Type": contentType,
    "Content-Length": buffer.length,
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "no-store, no-cache, must-revalidate",
  });
  response.end(buffer);
}

function parseRequestBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];

    request.on("data", (chunk) => {
      chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    request.on("error", reject);
  });
}

function normalizeRenderScale(value) {
  const scale = Number(value);
  if (Number.isFinite(scale)) {
    return Math.min(Math.max(scale, MIN_RENDER_SCALE), MAX_RENDER_SCALE);
  }

  return Math.min(Math.max(DEFAULT_RENDER_SCALE, MIN_RENDER_SCALE), MAX_RENDER_SCALE);
}

function formatFrameFileName(frame) {
  return `frame-${String(frame).padStart(FRAME_FILE_PADDING, "0")}.png`;
}

async function serveStaticFile(request, response) {
  if (!request.url) {
    textResponse(response, 400, "Missing request URL");
    return;
  }

  const requestUrl = new URL(request.url, `http://${SERVER_HOST}:${SERVER_PORT}`);
  const rawPathname = decodeURIComponent(requestUrl.pathname);
  const pathname = rawPathname === "/" ? "/index.html" : rawPathname;
  const filePath = path.resolve(appDir, `.${pathname}`);
  const relativePath = path.relative(appDir, filePath);

  if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
    textResponse(response, 403, "Forbidden");
    return;
  }

  try {
    const data = await fs.readFile(filePath);
    const contentType =
      contentTypes.get(path.extname(filePath).toLowerCase()) ||
      "application/octet-stream";
    response.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": "no-store, no-cache, must-revalidate",
    });
    response.end(data);
  } catch (error) {
    if (error.code === "ENOENT") {
      textResponse(response, 404, "Not found");
      return;
    }

    textResponse(response, 500, error.stack || error.message);
  }
}

async function capturePreviewPngBuffer(page) {
  const preview = await page.$("#preview-shell");
  if (!preview) {
    throw new Error("Preview shell is missing");
  }

  return await preview.screenshot({
    type: "png",
  });
}

async function withScenePage({ renderScale }, task) {
  let browser;

  try {
    browser = await puppeteer.launch({
      executablePath: BROWSER_EXECUTABLE,
      headless: true,
      defaultViewport: {
        width: Math.round(VIEWPORT_WIDTH * renderScale),
        height: Math.round(VIEWPORT_HEIGHT * renderScale),
        deviceScaleFactor: 1,
      },
      args: ["--hide-scrollbars"],
    });

    const page = await browser.newPage();
    await page.goto(
      `http://${SERVER_HOST}:${SERVER_PORT}/?exportMode=composite&renderScale=${renderScale}`,
      { waitUntil: "networkidle0" }
    );
    await page.waitForFunction(() => Boolean(window.__SCENE_3D_EXPORT__?.isReady?.()));

    const metadata = await page.evaluate(() => ({
      totalFrames: window.__SCENE_3D_EXPORT__.getTotalFrames(),
    }));

    return await task({ page, metadata });
  } finally {
    if (browser) {
      await browser.close();
    }
  }
}

async function captureFrameBuffer({ frame, renderScale }) {
  return await withScenePage({ renderScale }, async ({ page, metadata }) => {
    const clampedFrame = Math.max(0, Math.min(frame, metadata.totalFrames - 1));

    await page.evaluate(async (nextFrame) => {
      await window.__SCENE_3D_EXPORT__.setFrame(nextFrame);
    }, clampedFrame);

    return {
      frame: clampedFrame,
      buffer: await capturePreviewPngBuffer(page),
    };
  });
}

async function captureSequenceZip({ startFrame, endFrame, renderScale }) {
  return await withScenePage({ renderScale }, async ({ page, metadata }) => {
    const clampedStartFrame = Math.max(0, Math.min(startFrame, metadata.totalFrames - 1));
    const clampedEndFrame = Math.max(
      clampedStartFrame,
      Math.min(endFrame, metadata.totalFrames - 1)
    );
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-motion-3d-"));
    const zipPath = path.join(tempDir, "vibe-motion-3d-frames.zip");

    try {
      const fileNames = [];
      for (let frame = clampedStartFrame; frame <= clampedEndFrame; frame += 1) {
        await page.evaluate(async (nextFrame) => {
          await window.__SCENE_3D_EXPORT__.setFrame(nextFrame);
        }, frame);

        const fileName = formatFrameFileName(frame);
        await fs.writeFile(path.join(tempDir, fileName), await capturePreviewPngBuffer(page));
        fileNames.push(fileName);
      }

      await execFileAsync("/usr/bin/zip", ["-q", "-j", zipPath, ...fileNames], {
        cwd: tempDir,
      });

      return {
        startFrame: clampedStartFrame,
        endFrame: clampedEndFrame,
        buffer: await fs.readFile(zipPath),
      };
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
}

let exportQueue = Promise.resolve();

function queueExport(task) {
  const nextTask = exportQueue.then(task, task);
  exportQueue = nextTask.catch(() => undefined);
  return nextTask;
}

const server = http.createServer(async (request, response) => {
  if (!request.url) {
    textResponse(response, 400, "Missing request URL");
    return;
  }

  const requestUrl = new URL(request.url, `http://${SERVER_HOST}:${SERVER_PORT}`);
  const pathname = requestUrl.pathname;

  if (request.method === "OPTIONS") {
    response.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    });
    response.end();
    return;
  }

  if (request.method === "GET" && pathname === "/health") {
    jsonResponse(response, 200, { ok: true });
    return;
  }

  if (request.method === "GET" || request.method === "HEAD") {
    await serveStaticFile(request, response);
    return;
  }

  if (request.method !== "POST") {
    textResponse(response, 405, "Only GET and POST are supported");
    return;
  }

  try {
    const body = await parseRequestBody(request);

    if (pathname === "/export/frame") {
      const frame = Number(body.frame);
      const renderScale = normalizeRenderScale(body.renderScale);
      const result = await queueExport(() =>
        captureFrameBuffer({
          frame: Number.isFinite(frame) ? Math.round(frame) : 0,
          renderScale,
        })
      );

      binaryResponse(
        response,
        200,
        "image/png",
        `vibe-motion-3d-${formatFrameFileName(result.frame)}`,
        result.buffer
      );
      return;
    }

    if (pathname === "/export/sequence") {
      const startFrame = Number(body.startFrame);
      const endFrame = Number(body.endFrame);
      const renderScale = normalizeRenderScale(body.renderScale);
      const result = await queueExport(() =>
        captureSequenceZip({
          startFrame: Number.isFinite(startFrame) ? Math.round(startFrame) : 0,
          endFrame: Number.isFinite(endFrame) ? Math.round(endFrame) : 0,
          renderScale,
        })
      );

      binaryResponse(
        response,
        200,
        "application/zip",
        `vibe-motion-3d-${String(result.startFrame).padStart(4, "0")}-${String(
          result.endFrame
        ).padStart(4, "0")}.zip`,
        result.buffer
      );
      return;
    }

    textResponse(response, 404, "Unknown export endpoint");
  } catch (error) {
    textResponse(response, 500, error.stack || error.message);
  }
});

server.listen(SERVER_PORT, SERVER_HOST, () => {
  process.stdout.write(
    `vibe motion 3d server listening on http://${SERVER_HOST}:${SERVER_PORT}${os.EOL}`
  );
});
