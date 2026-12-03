import { siteContactSchema, validateDestinations } from "../modules/integrations/integration.schema.js";
import { randomUUID } from "node:crypto";
import multipart from "@fastify/multipart";
import { buildObjectKey, deleteFile, downloadFile, uploadFile } from "../modules/media/storage.service.js";
import { validateUploadedFile } from "../modules/media/media.schema.js";
import {
  extractMediaAttachments,
  formHasMediaFields,
  mediaFieldsFromSchema,
  MediaReferenceError,
  mediaTypeAllowed,
  mediaUploadPolicy,
  normalizeUploadConfig,
  uploadResponse
} from "../modules/media/media.service.js";
import { generateOtp, hashOtp, hashResetToken, isSixDigitCode, newResetToken, normalizeEmail } from "../modules/auth/auth-otp.service.js";
import { sendAuthEmail, type AuthEmailMessage } from "../modules/auth/auth-email.service.js";
import { formSlug, tenantSlug } from "../common/utils/tenant-name.js";
import { checkLogin } from "../modules/auth/login-lockout.service.js";
import { createRequire } from "node:module";
import { z } from "zod";
import { listQuery, replyFilters } from "../modules/management/management.schema.js";
import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";
import type { FormatsPlugin } from "ajv-formats";
import Fastify, { type FastifyError, type FastifyReply, type FastifyRequest } from "fastify";
import { hashPassword, hashSessionToken, newSessionToken, verifyPassword } from "../modules/auth/auth.service.js";
import type { AppConfig } from "../config/env.js";
import { FixedWindowRateLimiter } from "../common/utils/rate-limit.js";
import {
  applyCors,
  applySecurityHeaders,
  constantTimeEqual,
  hashIp,
  hashSubmissionAccessToken,
  isAllowedOrigin,
  isValidIdempotencyKey,
  newPublicKey,
  newSubmissionAccessToken
} from "../common/utils/security.js";
import type { AdminRole, AuthChallenge, CreateFormInput, DestinationInput, JsonObject, Store, TenantLimits } from "../common/types/index.js";

const GENERIC_AUTH_MESSAGE = "We've received your request. If the email is eligible, you will receive a verification code shortly.";

export interface AppDependencies {
  now?: () => Date;
  sendAuthEmail?: (message: AuthEmailMessage) => Promise<void>;
}

function challengeStatusProblem(reply: FastifyReply, result: { status: string; retryAfterSeconds?: number; attemptsRemaining?: number }) {
  if (result.status === "locked") {
    const retryAfter = result.retryAfterSeconds && result.retryAfterSeconds > 0 ? result.retryAfterSeconds : 900;
    reply.header("Retry-After", retryAfter);
    return problem(reply, 429, "Too many attempts", "Too many incorrect codes. Please wait before trying again.", {
      code: "OTP_LOCKED", retryAfterSeconds: retryAfter
    });
  }
  if (result.status === "expired") {
    return problem(reply, 400, "Code expired", "This verification code has expired. Request a new code.", { code: "OTP_EXPIRED" });
  }
  return problem(reply, 400, "Invalid code", "The verification code is invalid. Check the code and try again.", {
    code: "OTP_INVALID", attemptsRemaining: result.attemptsRemaining
  });
}

function secondsUntil(date: Date, now: Date): number {
  return Math.max(0, Math.ceil((date.getTime() - now.getTime()) / 1000));
}

const require = createRequire(import.meta.url);
const addFormats = require("ajv-formats") as FormatsPlugin;

function problem(reply: FastifyReply, status: number, title: string, detail: string, extra: JsonObject = {}) {
  return reply.code(status).send({ type: "about:blank", title, status, detail, ...extra });
}

function validationErrors(errors: ErrorObject[] | null | undefined) {
  return (errors ?? []).map((error) => ({
    path: error.instancePath || "/",
    message: error.message ?? "is invalid",
    keyword: error.keyword
  }));
}

function assertPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBoundedJsonSchema(schema: JsonObject): boolean {
  let nodes = 0;
  const visit = (value: unknown, depth: number): boolean => {
    if (++nodes > 500 || depth > 12) return false;
    if (Array.isArray(value)) return value.length <= 100 && value.every((item) => visit(item, depth + 1));
    if (!assertPlainObject(value)) return true;
    for (const [key, child] of Object.entries(value)) {
      if (key === "pattern" && (typeof child !== "string" || child.length > 256 || /\([^)]*[+*][^)]*\)[+*{]/.test(child))) return false;
      if (!visit(child, depth + 1)) return false;
    }
    return true;
  };
  try {
    return Buffer.byteLength(JSON.stringify(schema), "utf8") <= 16_384 && visit(schema, 0);
  } catch {
    return false;
  }
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function normalizeExactOrigin(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

async function verifyTurnstile(secret: string, token: string | undefined, ip: string): Promise<boolean> {
  if (!secret) return true;
  if (!token) return false;

  const body = new URLSearchParams({
    secret,
    response: token,
    remoteip: ip
  });
  const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    body
  });
  if (!response.ok) return false;
  const result = (await response.json()) as { success?: boolean };
  return result.success === true;
}

const createFormAjv = new Ajv2020({ allErrors: true, strict: false });
addFormats(createFormAjv);
const validateCreateForm = createFormAjv.compile({
  type: "object",
  additionalProperties: false,
  required: ["tenantName", "name", "allowedOrigins", "schema"],
  properties: {
    tenantName: { type: "string", minLength: 1, maxLength: 200 },
    tenantId: { type: "string", format: "uuid" },
    name: { type: "string", minLength: 1, maxLength: 200 },
    allowedOrigins: {
      type: "array",
      minItems: 1,
      maxItems: 50,
      items: { type: "string", pattern: "^https?://[^/]+$" }
    },
    successMessage: { type: "string", minLength: 1, maxLength: 500 },
    honeypotField: { type: "string", minLength: 1, maxLength: 80 },
    schema: { type: "object" },
    maxDailySubmissions: { type: ["integer", "null"], minimum: 1, maximum: 2147483647 },
    maxTotalSubmissions: { type: ["integer", "null"], minimum: 1, maximum: 2147483647 },
    uploadConfig: {
      type: "object",
      additionalProperties: false,
      properties: {
        enabled: { type: "boolean" },
        maxSizeMB: { type: "number", minimum: 1, maximum: 100 },
        allowedTypes: { type: "string", maxLength: 1000 },
        uploadType: { enum: ["single", "multiple"] },
        maxFiles: { type: "number", minimum: 1, maximum: 20 }
      }
    },
    destinations: {
      type: "array",
      maxItems: 20,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "config"],
        properties: {
          kind: { enum: ["email", "webhook", "sms", "discord", "slack", "whatsapp"] },
          config: { type: "object" },
          secret: { type: "string", maxLength: 4096 }
        }
      }
    }
  }
});

const schemaAjv = new Ajv2020({ allErrors: true, strict: false, validateSchema: true });
addFormats(schemaAjv);

export function createAppContext(config: AppConfig, store: Store, dependencies: AppDependencies = {}) {
  const maxFileSizeBytes = Number(config.MAX_FILE_SIZE_MB || 10) * 1024 * 1024;
  const maxFilesPerRequest = Number(config.MAX_FILES_PER_REQUEST || 1);
  // Multipart framing/headers add overhead beyond the raw file; keep JSON bodyLimit separate.
  const uploadBodyLimit = maxFileSizeBytes + 1024 * 1024;

  const app = Fastify({
    logger: config.NODE_ENV === "test" ? false : true,
    bodyLimit: config.MAX_BODY_BYTES,
    trustProxy: config.TRUST_PROXY as boolean | string | string[]
  });
  const now = () => dependencies.now?.() ?? new Date();
  const authMailer = dependencies.sendAuthEmail ?? ((message: AuthEmailMessage) => sendAuthEmail(message, config));
  const otpKey = config.OTP_HMAC_KEY || config.DATA_ENCRYPTION_KEY;
  const otpExpirySeconds = config.OTP_EXPIRY_SECONDS ?? 300;
  const otpResendSeconds = config.OTP_RESEND_SECONDS ?? 60;
  const otpMaxAttempts = config.OTP_MAX_ATTEMPTS ?? 5;
  const resetTokenTtlSeconds = config.AUTH_RESET_TOKEN_TTL_SECONDS ?? 600;
  const minimumResponseMs = config.NODE_ENV === "test" ? 0 : (config.AUTH_MIN_RESPONSE_MS ?? 150);

  async function padAuthResponse(startedAt: number) {
    const remaining = minimumResponseMs - (Date.now() - startedAt);
    if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
  }

  function authRateKey(kind: string, value: string): string {
    return `${kind}:${hashIp(value, config.DATA_ENCRYPTION_KEY)}`;
  }

  async function enforceAuthRate(kind: string, value: string, windowSeconds: number, max: number, reply: FastifyReply) {
    const result = await store.checkAuthRateLimit(authRateKey(kind, value), windowSeconds, max, now());
    if (result.allowed) return null;
    reply.header("Retry-After", result.retryAfterSeconds);
    return problem(reply, 429, "Too many requests", "Please wait before trying again.", {
      code: "RATE_LIMITED", retryAfterSeconds: result.retryAfterSeconds
    });
  }

  async function sendChallengeEmail(message: AuthEmailMessage) {
    try {
      await authMailer(message);
    } catch (error) {
      // Log only a safe failure reason — never OTP codes or provider response bodies.
      const reason = error instanceof Error ? error.message : "unknown";
      app.log.warn({ event: "authentication_email_failed", reason }, "Authentication email delivery failed");
    }
  }

  const limiter = new FixedWindowRateLimiter(config.RATE_LIMIT_WINDOW_SECONDS * 1000, config.RATE_LIMIT_MAX);
  const signupLimiter = new FixedWindowRateLimiter(60 * 60 * 1000, 5);
  const authTrafficLimiter = new FixedWindowRateLimiter(15 * 60 * 1000, 300);
  const passwordLimiter = new FixedWindowRateLimiter(15 * 60 * 1000, 10);
  const dummyPasswordHash = hashPassword("not-a-real-account-password");

  async function adminFor(request: { headers: Record<string, unknown> }) {
    const auth = request.headers.authorization;
    if (typeof auth === "string" && constantTimeEqual(auth, `Bearer ${config.ADMIN_API_KEY}`)) {
      return { id: "service-key", email: "service-key", role: "sudo" as const, tenantId: null };
    }
    const cookie = request.headers.cookie;
    const token = typeof cookie === "string" ? /(?:^|;\s*)contact_admin=([A-Za-z0-9_-]{43})/.exec(cookie)?.[1] : undefined;
    return token ? store.getAdminBySession(hashSessionToken(token)) : null;
  }

  function sameOrigin(request: { headers: Record<string, unknown> }): boolean {
    const origin = request.headers.origin;
    return typeof origin === "string" && origin === new URL(config.PUBLIC_BASE_URL).origin;
  }

  // The platform's own hosted form runs on PUBLIC_BASE_URL, which may not be
  // listed in a tenant's allowedOrigins. It is always safe to accept it.
  function allowsOrigin(origin: string | undefined, allowed: string[]): boolean {
    if (isAllowedOrigin(origin, allowed)) return true;
    return typeof origin === "string" && origin === new URL(config.PUBLIC_BASE_URL).origin;
  }

  app.addHook("onSend", async (request, reply) => {
    applySecurityHeaders(reply);
    if (request.url.startsWith("/v1/admin") || request.url.startsWith("/v1/auth")) reply.header("Cache-Control", "no-store");
  });

  app.register(multipart, {
    limits: {
      fileSize: maxFileSizeBytes,
      files: maxFilesPerRequest,
      fields: 10,
      parts: maxFilesPerRequest + 10
    }
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const code = typeof error.code === "string" ? error.code : undefined;
    if (error.statusCode === 413 || code === "FST_REQ_FILE_TOO_LARGE" || code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      const isUpload = request.url.includes("/upload");
      const isFileLimit = code === "FST_REQ_FILE_TOO_LARGE";
      app.log.warn({
        event: "upload_rejected",
        reason: isFileLimit ? "multipart_file_limit" : "request_body_limit",
        code,
        path: request.url,
        contentLength: request.headers["content-length"]
      }, isFileLimit ? "Multipart file exceeded configured limit" : "Request body exceeded configured limit");
      void problem(
        reply,
        413,
        "Payload too large",
        isFileLimit
          ? "Uploaded file exceeds the configured maximum size."
          : isUpload
            ? "Upload request exceeds the configured maximum size."
            : "Request body exceeds the configured limit.",
        { code: isFileLimit ? "FILE_TOO_LARGE" : "BODY_TOO_LARGE" }
      );
      return;
    }
    if (error.validation) {
      void problem(reply, 400, "Malformed request", "Request body is invalid.");
      return;
    }
    if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
      void problem(reply, error.statusCode, "Invalid request", error.message);
      return;
    }
    app.log.error(error);
    void problem(reply, 500, "Internal error", "The request could not be completed.");
  });

  app.options("/*", async (request, reply) => {
    const origin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
    const path = new URL(request.url, config.PUBLIC_BASE_URL).pathname;
    const pathMatch = /^\/v1\/forms\/([^/]+)(?:\/submissions)?$/.exec(path);
    if (!origin || !pathMatch) return reply.code(403).send();
    const form = await store.getActiveForm(pathMatch[1]);
    if (!form || !allowsOrigin(origin, form.allowedOrigins)) return reply.code(403).send();
    applyCors(reply, origin);
    return reply.code(204).send();
  });
 return { config, store, dependencies, siteContactSchema, validateDestinations, randomUUID, multipart, buildObjectKey, deleteFile, downloadFile, uploadFile, validateUploadedFile, extractMediaAttachments, formHasMediaFields, mediaFieldsFromSchema, MediaReferenceError, mediaTypeAllowed, mediaUploadPolicy, normalizeUploadConfig, uploadResponse, generateOtp, hashOtp, hashResetToken, isSixDigitCode, newResetToken, normalizeEmail, sendAuthEmail, formSlug, tenantSlug, checkLogin, createRequire, z, listQuery, replyFilters, Ajv2020, Fastify, hashPassword, hashSessionToken, newSessionToken, verifyPassword, FixedWindowRateLimiter, applyCors, applySecurityHeaders, constantTimeEqual, hashIp, hashSubmissionAccessToken, isAllowedOrigin, isValidIdempotencyKey, newPublicKey, newSubmissionAccessToken, GENERIC_AUTH_MESSAGE, challengeStatusProblem, secondsUntil, require, addFormats, problem, validationErrors, assertPlainObject, isBoundedJsonSchema, firstHeader, normalizeExactOrigin, verifyTurnstile, createFormAjv, validateCreateForm, schemaAjv, maxFileSizeBytes, maxFilesPerRequest, uploadBodyLimit, app, now, authMailer, otpKey, otpExpirySeconds, otpResendSeconds, otpMaxAttempts, resetTokenTtlSeconds, minimumResponseMs, padAuthResponse, authRateKey, enforceAuthRate, sendChallengeEmail, limiter, signupLimiter, authTrafficLimiter, passwordLimiter, dummyPasswordHash, adminFor, sameOrigin, allowsOrigin };
}
export type AppContext = ReturnType<typeof createAppContext>;
