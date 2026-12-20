import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import AutoLoad from "@fastify/autoload";
import Fastify, { type FastifyInstance } from "fastify";
import { createLogger, scrubServerPaths } from "./logging.ts";
import { setActivitySink } from "./observability/activity-log.ts";
import { type Settings, parseSettings } from "./settings.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// rewriteUrl 이 provider 프리픽스 대상에서 제외하는 표준 최상위 세그먼트
const CANONICAL_TOP_SEGMENTS = new Set(["v1", "_mask", "healthz"]);

export async function buildApp(customSettings?: Settings) {
  const settings = customSettings ?? parseSettings(process.env);
  const logger = createLogger(settings);

  const app = Fastify({
    // Provider 경로 프리픽스: /{provider}/v1/... 형태의 요청에서 첫 세그먼트를
    // 내부 헤더(x-mask-provider)로 옮기고 표준 경로(/v1/...)로 라우팅한다.
    // 어떤 upstream provider 로 갈지는 proxy-handler 가 헤더를 읽어 결정하며,
    // 정의되지 않은 provider 는 404 로 끝난다 (fail-closed). 모델명은 치환되지 않는다.
    // 나머지 경로(v1 외)는 절대 건드리지 않는다.
    rewriteUrl(req) {
      const url = req.url ?? "/";
      const m = /^\/([a-z][a-z0-9_-]*)\/(v1\/.*)$/i.exec(url);
      if (!m || CANONICAL_TOP_SEGMENTS.has(m[1].toLowerCase())) return url;
      req.headers["x-mask-provider"] = m[1];
      return "/" + m[2];
    },
    bodyLimit: settings.MASK_MAX_BODY_BYTES,
    loggerInstance: logger,
    // SEC-41 & SEC-73: Slowloris mitigation via explicit header/request timeouts.
    // SEC-73: fastify 5.12.5 only honors headersTimeout via Node createServer options (`http`).
    http: { headersTimeout: 10_000 },
    requestTimeout: 30_000,
    keepAliveTimeout: 5_000,
  });

  // 마스킹 활동 이벤트를 구조화 로그로도 방출한다 — journalctl 확인용.
  // 이벤트에는 민감 원문이 아닌 카테고리별 건수만 담기며, 로그 가드(logMethod)도
  // 동일하게 적용된다. grep mask_activity 로 조회한다.
  setActivitySink((event) => logger.info({ ...event }, "mask_activity"));

  // Decompress compressed request bodies (e.g. zstd from pi coding agent, gzip, deflate)
  app.addHook("preParsing", async (request, _reply, payload) => {
    const encoding = request.headers["content-encoding"]?.toLowerCase();
    if (encoding === "zstd" && typeof zlib.createZstdDecompress === "function") {
      delete request.headers["content-encoding"];
      delete request.headers["content-length"];
      return payload.pipe(zlib.createZstdDecompress());
    }
    if (encoding === "gzip" || encoding === "deflate") {
      delete request.headers["content-encoding"];
      delete request.headers["content-length"];
      return payload.pipe(encoding === "gzip" ? zlib.createGunzip() : zlib.createInflate());
    }
    return payload;
  });

  // Autoload plugins
  await app.register(AutoLoad, {
    dir: path.join(__dirname, "plugins"),
    options: { settings },
    ignorePattern: /.*\.test\.[jt]s$/,
  });

  // Autoload routes
  await app.register(AutoLoad, {
    dir: path.join(__dirname, "routes"),
    ignorePattern: /.*\.test\.[jt]s$/,
  });

  // SEC-44: Reject unsafe HTTP methods (TRACE, TRACK, CONNECT) to prevent XST and tunnel attacks
  app.addHook("onRequest", async (request, reply) => {
    const method = request.method.toUpperCase();
    if (method === "TRACE" || method === "TRACK" || method === "CONNECT") {
      reply.header("allow", "GET, POST, OPTIONS, HEAD");
      return reply.status(405).send({
        statusCode: 405,
        error: "MethodNotAllowed",
        message: `HTTP method ${request.method} is prohibited`,
      });
    }
  });


  // SEC-17, SEC-40, SEC-72 & PERF-48: Pre-frozen standard defense-in-depth security headers
  const STATIC_SECURITY_HEADERS = Object.freeze([
    ["x-content-type-options", "nosniff"],
    ["x-frame-options", "DENY"],
    ["referrer-policy", "no-referrer"],
    ["content-security-policy", "default-src 'none'"],
    // SEC-72: Disable powerful browser APIs via Permissions-Policy
    ["permissions-policy", "accelerometer=(), camera=(), microphone=()"],
  ] as const);

  app.addHook("onSend", async (_request, reply) => {
    for (const [k, v] of STATIC_SECURITY_HEADERS) {
      reply.header(k, v);
    }
    if (reply.statusCode >= 400) {
      reply.header("cache-control", "no-store");
    }
  });

  // SEC-36 & SEC-74: Origin validation against untrusted web origins on local proxy,
  // and optional exact-match origin allowlist when running in remote mode
  const allowedOrigins = settings.MASK_ALLOWED_ORIGINS
    .split(",")
    .map((o) => o.trim().toLowerCase())
    .filter((o) => o.length > 0);

  app.addHook("onRequest", async (request, reply) => {
    const origin = request.headers.origin;
    if (origin) {
      const lower = origin.toLowerCase();
      const isLoopbackOrigin =
        lower.startsWith("http://127.0.0.1") ||
        lower.startsWith("http://localhost") ||
        lower.startsWith("http://[::1]");
      const rejected =
        !isLoopbackOrigin &&
        (!settings.MASK_ALLOW_REMOTE ||
          (allowedOrigins.length > 0 && !allowedOrigins.includes(lower)));
      if (rejected) {
        return reply.status(403).send({
          statusCode: 403,
          error: "Forbidden",
          message: "Cross-origin request from untrusted origin blocked",
        });
      }
    }
  });

  // SEC-24: Host header validation against DNS rebinding when running in local-only mode
  app.addHook("onRequest", async (request, reply) => {
    if (!settings.MASK_ALLOW_REMOTE) {
      const rawHost = request.headers.host;
      if (rawHost) {
        const hostName = rawHost.split(":")[0].toLowerCase();
        if (
          hostName !== "127.0.0.1" &&
          hostName !== "localhost" &&
          hostName !== "::1" &&
          !hostName.startsWith("127.")
        ) {
          return reply.status(403).send({
            statusCode: 403,
            error: "Forbidden",
            message: "Host header mismatch on local-only server",
          });
        }
      }
    }
  });

  app.setErrorHandler((error: any, request, reply) => {
    // SEC-45: Enforce strict defense-in-depth headers on all error responses
    reply.header("x-content-type-options", "nosniff");
    reply.header("cache-control", "no-store");

    const statusCode = error?.statusCode ?? 500;

    // GuardTripped: 매칭된 원문 키워드(error.matches)가 로그에 들어가면 로그 가드가
    // 라인 전체를 차단하므로, 로그에는 카테고리 건수만 남긴다. 클라이언트 응답에는
    // MASK_GUARD_REPORT_TERMS=on(기본)일 때 카테고리+키워드를 되돌려준다 —
    // 로컬 전용 프록시에서 클라이언트가 곧 데이터 주체이므로 S-03 오라클 우려가 없고,
    // 502 원인 추적에 필수적이다. 원격 노출 모드에서는 off 로 설정할 것.
    if (error?.name === "GuardTripped") {
      request.log.warn(
        { categories: error.categories, matchCount: error.matches?.length ?? 0 },
        "Outbound request blocked by privacy guard"
      );
      const reportTerms = settings.MASK_GUARD_REPORT_TERMS === "on";
      return reply.status(502).send({
        statusCode: 502,
        error: "GuardTripped",
        message: "Outbound request blocked by privacy guard",
        ...(reportTerms
          ? {
              categories: error.categories ?? {},
              terms: error.matches ?? [],
            }
          : {}),
      });
    }

    if (statusCode >= 500) {
      request.log.error(error);
    } else {
      request.log.warn(error);
    }

    if (error?.name === "ConfigurationError") {
      return reply.status(500).send({
        statusCode: 500,
        error: "ConfigurationError",
        message: "Server configuration error",
      });
    }

    if (error?.name === "UpstreamError") {
      return reply.status(statusCode).send({
        statusCode,
        error: "UpstreamError",
        // SEC-81: Scrub absolute server paths from client-facing upstream error messages
        message: scrubServerPaths(error?.message ?? "Upstream provider error"),
      });
    }

    const responseBody: Record<string, unknown> = {
      statusCode,
      error: error?.name ?? "InternalServerError",
      // SEC-81: Client-facing 4xx messages are path-scrubbed; 500s stay generic (S-03)
      message:
        statusCode >= 500
          ? "An internal error occurred"
          : scrubServerPaths(error?.message ?? "An error occurred"),
    };
    reply.status(statusCode).send(responseBody);
  });

  return app;
}
