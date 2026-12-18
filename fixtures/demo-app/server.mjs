import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = resolve(here, "public");
const port = Number(process.env.PORT || process.argv[2] || 4173);
const host = process.env.HOST || "127.0.0.1";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

const DEFAULT_ITEMS = {
  items: [
    { id: "1", title: "Подготовить отчёт", status: "active" },
    { id: "2", title: "Проверить макет", status: "done" },
  ],
};

function sendJson(res, status, payload) {
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(body);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", `http://${host}:${port}`);
    if (url.pathname === "/api/fail") {
      sendJson(res, 500, { error: "Internal Server Error", code: 500, source: "/api/fail" });
      return;
    }
    if (url.pathname === "/api/items") {
      sendJson(res, 200, DEFAULT_ITEMS);
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { error: "Method Not Allowed" });
      return;
    }
    const rawPath = url.pathname === "/" ? "/index.html" : url.pathname;
    const relativePath = normalize(rawPath).replace(/^([/\\])+/, "");
    const filePath = resolve(join(publicDir, relativePath));
    if (!filePath.startsWith(publicDir)) {
      sendJson(res, 403, { error: "Forbidden" });
      return;
    }
    let data;
    try {
      data = await readFile(filePath);
    } catch {
      sendJson(res, 404, { error: "Not Found" });
      return;
    }
    res.writeHead(200, {
      "content-type": MIME[extname(filePath)] ?? "application/octet-stream",
      "cache-control": "no-store",
    });
    res.end(req.method === "HEAD" ? undefined : data);
  } catch (error) {
    sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
  }
});

server.listen(port, host, () => {
  console.log(`Demo app listening on http://${host}:${port}`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
