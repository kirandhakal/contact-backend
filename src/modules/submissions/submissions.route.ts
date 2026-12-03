import { siteContactSchema, validateDestinations } from "../integrations/integration.schema.js";
import { randomUUID } from "node:crypto";
import multipart from "@fastify/multipart";
import { buildObjectKey, deleteFile, downloadFile, uploadFile } from "../media/storage.service.js";
import { validateUploadedFile } from "../media/media.schema.js";
import {
  extractMediaAttachments,
  formHasMediaFields,
  mediaFieldsFromSchema,
  MediaReferenceError,
  mediaTypeAllowed,
  mediaUploadPolicy,
  normalizeUploadConfig,
  uploadResponse
} from "../media/media.service.js";
import { generateOtp, hashOtp, hashResetToken, isSixDigitCode, newResetToken, normalizeEmail } from "../auth/auth-otp.service.js";
import { sendAuthEmail, type AuthEmailMessage } from "../auth/auth-email.service.js";
import { formSlug, tenantSlug } from "../../common/utils/tenant-name.js";
import { checkLogin } from "../auth/login-lockout.service.js";
import { createRequire } from "node:module";
import { z } from "zod";
import { listQuery, replyFilters } from "../management/management.schema.js";
import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";
import type { FormatsPlugin } from "ajv-formats";
import Fastify, { type FastifyError, type FastifyReply, type FastifyRequest } from "fastify";
import { hashPassword, hashSessionToken, newSessionToken, verifyPassword } from "../auth/auth.service.js";
import type { AppConfig } from "../../config/env.js";
import { FixedWindowRateLimiter } from "../../common/utils/rate-limit.js";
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
} from "../../common/utils/security.js";
import type { AdminRole, AuthChallenge, CreateFormInput, DestinationInput, JsonObject, Store, TenantLimits } from "../../common/types/index.js";


import type { AppContext } from "../../plugins/app-context.js";
export function registerGetV1AdminSubmissions(context: AppContext) {
const { config, store, dependencies, listQuery, problem, app, adminFor } = context;
app.get("/v1/admin/submissions", async (request, reply) => {
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in required.");
    const parsed = listQuery.safeParse(request.query);
    if (!parsed.success || (parsed.data.status && !["accepted", "spam"].includes(parsed.data.status))) {
      return problem(reply, 400, "Invalid filters", "Use valid pagination, dates, status, and form filters.");
    }
    if (actor.role === "tenant") parsed.data.tenantId = actor.tenantId!;
    reply.header("Cache-Control", "no-store");
    const result = await store.managementPage("submissions", parsed.data);
    return { submissions: result.items, pagination: result.pagination };
  });
}

export function registerGetV1AdminFormsPublickeyDeliverySubmissionid(context: AppContext) {
const { config, store, dependencies, z, problem, app, adminFor } = context;
app.get<{ Params: { publicKey: string; submissionId: string } }>("/v1/admin/forms/:publicKey/delivery/:submissionId", async (request, reply) => {
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in required.");
    const tenantId = await store.getTenantIdForForm(request.params.publicKey);
    if (!tenantId || (actor.role === "tenant" && actor.tenantId !== tenantId)) return problem(reply, 404, "Not found", "Form not found.");
    if (!z.string().uuid().safeParse(request.params.submissionId).success) return problem(reply, 422, "Invalid request", "Invalid submission ID.");
    return { deliveries: await store.deliveryStatus(request.params.publicKey, request.params.submissionId) };
  });
}

export function registerPostV1FormsPublickeySubmissions(context: AppContext) {
const { config, store, dependencies, extractMediaAttachments, MediaReferenceError, applyCors, hashIp, hashSubmissionAccessToken, isValidIdempotencyKey, newSubmissionAccessToken, problem, validationErrors, assertPlainObject, isBoundedJsonSchema, firstHeader, schemaAjv, app, now, limiter, allowsOrigin } = context;
app.post<{ Params: { publicKey: string } }>("/v1/forms/:publicKey/submissions", async (request, reply) => {
    const form = await store.getActiveForm(request.params.publicKey);
    if (!form) return problem(reply, 404, "Not found", "Form not found or disabled.");
    if (!allowsOrigin(request.headers.origin, form.allowedOrigins)) {
      return problem(reply, 403, "Forbidden", "Origin is not allowed for this form.");
    }
    const idempotencyKey = firstHeader(request.headers["idempotency-key"]);
    const usage = idempotencyKey ? null : await store.getTenantLimits(form.tenantId);
    if (usage && (usage.totalSubmissions >= usage.maxTotalSubmissions || usage.dailySubmissions >= usage.maxDailySubmissions)) {
      return problem(reply, 429, "Submission limit reached", "This workspace has reached its submission allowance.");
    }
    applyCors(reply, request.headers.origin);

    const ipHash = hashIp(request.ip, config.DATA_ENCRYPTION_KEY);
    const limited = limiter.check(`${form.publicKey}:${ipHash}`);
    if (!limited.allowed) {
      reply.header("Retry-After", limited.retryAfterSeconds);
      return problem(reply, 429, "Rate limit exceeded", "Too many submissions for this form.");
    }

    if (idempotencyKey && !isValidIdempotencyKey(idempotencyKey)) {
      return problem(reply, 400, "Malformed request", "Invalid idempotency key.");
    }
    if (!assertPlainObject(request.body)) {
      return problem(reply, 400, "Malformed request", "Submission body must be a JSON object.");
    }

    const payload = { ...request.body };
    const spam = typeof payload[form.honeypotField] === "string" && payload[form.honeypotField] !== "";
    delete payload[form.honeypotField];

    let validatePayload: ReturnType<typeof schemaAjv.compile>;
    try {
      if (!isBoundedJsonSchema(form.schema)) return problem(reply, 422, "Validation failed", "Stored form schema exceeds complexity limits.");
      validatePayload = schemaAjv.compile(form.schema);
    } catch {
      return problem(reply, 422, "Validation failed", "Stored form schema is invalid.");
    }
    if (!validatePayload(payload)) {
      return problem(reply, 422, "Validation failed", "Submission fields are invalid.", {
        errors: validationErrors(validatePayload.errors)
      });
    }

    let media: ReturnType<typeof extractMediaAttachments>;
    try {
      media = extractMediaAttachments(form, payload);
    } catch (error) {
      if (error instanceof MediaReferenceError) return problem(reply, 422, "Invalid upload", error.message, { code: "INVALID_UPLOAD_REFERENCE" });
      throw error;
    }

    const expiresAt = new Date(Date.now() + config.RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const accessToken = newSubmissionAccessToken();
    let result: Awaited<ReturnType<Store["createSubmission"]>>;
    try {
      result = await store.createSubmission({
        form,
        payload,
        media,
        status: spam ? "spam" : "accepted",
        sourceOrigin: request.headers.origin,
        sourceIpHash: ipHash,
        idempotencyKey,
        accessTokenHash: hashSubmissionAccessToken(accessToken),
        expiresAt
      });
    } catch (error) {
      if (error instanceof MediaReferenceError) return problem(reply, 422, "Invalid upload", error.message, { code: "INVALID_UPLOAD_REFERENCE" });
      throw error;
    }
    const response = {
      status: result.submission.status,
      message: form.successMessage,
      ...(!result.duplicate && {
        submissionId: result.submission.id,
        responseUrl: `${config.PUBLIC_BASE_URL}/v1/submissions/${result.submission.id}`,
        responseToken: accessToken
      })
    };
    return reply.code(result.duplicate ? 200 : 202).send(response);
  });
}

export function registerGetV1SubmissionsSubmissionid(context: AppContext) {
const { config, store, dependencies, applyCors, hashSubmissionAccessToken, isAllowedOrigin, problem, app } = context;
app.get<{ Params: { submissionId: string } }>("/v1/submissions/:submissionId", async (request, reply) => {
    const authorization = request.headers.authorization;
    const token = typeof authorization === "string" && authorization.startsWith("Bearer ")
      ? authorization.slice(7)
      : "";
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
      return problem(reply, 401, "Unauthorized", "A valid response token is required.");
    }
    const result = await store.getSubmissionByAccessToken(
      request.params.submissionId,
      hashSubmissionAccessToken(token)
    );
    if (!result) return problem(reply, 404, "Not found", "Submission not found or expired.");
    if (!isAllowedOrigin(request.headers.origin, result.allowedOrigins)) {
      return problem(reply, 403, "Forbidden", "Origin is not allowed for this form.");
    }
    applyCors(reply, request.headers.origin);
    reply.header("Cache-Control", "no-store");
    return {
      id: result.submission.id,
      status: result.submission.status,
      payload: result.submission.payload,
      createdAt: result.submission.createdAt
    };
  });
}

export function registerGetCacheControl(context: AppContext) {
const { config, store, dependencies, listQuery, problem, app, adminFor } = context;
app.get<{ Params: { publicKey: string }; Querystring: { limit?: string } }>(
    "/v1/admin/forms/:publicKey/submissions",
    async (request, reply) => {
      const admin = await adminFor(request);
      if (!admin) {
        return problem(reply, 401, "Unauthorized", "Missing or invalid admin token.");
      }
      const tenantId = await store.getTenantIdForForm(request.params.publicKey);
      if (!tenantId || (admin.role === "tenant" && tenantId !== admin.tenantId)) {
        return problem(reply, 404, "Not found", "Form not found.");
      }
      const parsed = listQuery.safeParse(request.query);
      if (!parsed.success || (parsed.data.status && !["accepted", "spam"].includes(parsed.data.status))) return problem(reply, 400, "Invalid filters", "Use valid pagination, dates, and accepted/spam status.");
      reply.header("Cache-Control", "no-store");
      const result = await store.managementPage("submissions", { ...parsed.data, tenantId }, request.params.publicKey);
      return { submissions: result.items, pagination: result.pagination };
    }
  );
}

export function registerDeleteV1AdminSubmissionsSubmissionid(context: AppContext) {
const { config, store, dependencies, z, problem, app, adminFor, sameOrigin } = context;
app.delete<{ Params: { submissionId: string } }>("/v1/admin/submissions/:submissionId", async (request, reply) => {
    if (!sameOrigin(request)) return problem(reply, 403, "Forbidden", "Invalid origin.");
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in required.");
    if (!z.string().uuid().safeParse(request.params.submissionId).success) return problem(reply, 400, "Invalid ID", "Use a valid submission ID.");
    const tenantId = await store.getTenantIdForSubmission(request.params.submissionId);
    if (!tenantId || (actor.role === "tenant" && tenantId !== actor.tenantId)) return problem(reply, 404, "Not found", "Submission not found.");
    if (!await store.deleteSubmission(request.params.submissionId)) return problem(reply, 404, "Not found", "Submission not found.");
    return { ok: true };
  });
}

export function registerPatchV1AdminSubmissionsSubmissionid(context: AppContext) {
const { config, store, dependencies, problem, assertPlainObject, app, adminFor, sameOrigin } = context;
app.patch<{ Params: { submissionId: string } }>("/v1/admin/submissions/:submissionId", async (request, reply) => {
    if (!sameOrigin(request)) return problem(reply, 403, "Forbidden", "Invalid origin.");
    const admin = await adminFor(request);
    if (!admin) return problem(reply, 401, "Unauthorized", "Sign in required.");
    if (admin.role !== "sudo") return problem(reply, 403, "Forbidden", "Only sudo admins can edit submissions.");
    if (!assertPlainObject(request.body) || !assertPlainObject(request.body.payload) ||
      !["accepted", "spam", "deleted"].includes(String(request.body.status))) {
      return problem(reply, 422, "Invalid request", "A JSON payload and valid status are required.");
    }
    const updated = await store.updateSubmission(request.params.submissionId, request.body.payload, request.body.status as "accepted" | "spam" | "deleted");
    if (!updated) return problem(reply, 404, "Not found", "Submission not found.");
    return { ok: true };
  });
}
