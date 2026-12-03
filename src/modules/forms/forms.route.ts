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
export function registerGetV1AdminForms(context: AppContext) {
const { config, store, dependencies, listQuery, problem, app, adminFor } = context;
app.get("/v1/admin/forms", async (request, reply) => {
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in required.");
    const parsed = listQuery.safeParse(request.query);
    if (!parsed.success || (parsed.data.status && !["active", "disabled"].includes(parsed.data.status))) return problem(reply, 400, "Invalid filters", "Use valid pagination and active/disabled status.");
    if (actor.role === "tenant") parsed.data.tenantId = actor.tenantId!;
    const result = await store.managementPage("forms", parsed.data);
    const forms = await Promise.all(result.items.map(async item => {
      const destinations = await store.getFormDestinations(String(item.publicKey));
      return { ...item, submitUrl: `${config.PUBLIC_BASE_URL}/v1/forms/${item.publicKey}/submissions`, automaticRules: destinations.filter(d => d.config.deliveryMode !== "manual").length, manualRules: destinations.filter(d => d.config.deliveryMode === "manual").length };
    }));
    return { forms, pagination: result.pagination };
  });
}

export function registerPostV1AdminForms(context: AppContext) {
const { config, store, dependencies, validateDestinations, normalizeUploadConfig, formSlug, tenantSlug, z, isAllowedOrigin, newPublicKey, problem, validationErrors, assertPlainObject, isBoundedJsonSchema, normalizeExactOrigin, validateCreateForm, schemaAjv, app, adminFor, sameOrigin } = context;
app.post("/v1/admin/forms", async (request, reply) => {
    const admin = await adminFor(request);
    if (!admin) return problem(reply, 401, "Unauthorized", "Sign in required.");
    if (admin.id !== "service-key" && !sameOrigin(request)) return problem(reply, 403, "Forbidden", "Invalid origin.");
    const body = assertPlainObject(request.body) && Array.isArray(request.body.allowedOrigins)
      ? {
        ...request.body,
        allowedOrigins: request.body.allowedOrigins.map((origin) =>
          typeof origin === "string" ? normalizeExactOrigin(origin) ?? origin : origin)
      }
      : request.body;
    if (!validateCreateForm(body)) {
      return problem(reply, 422, "Validation failed", "Form definition is invalid.", {
        errors: validationErrors(validateCreateForm.errors)
      });
    }
    // Tenant admins may add forms, but only to the tenant attached to their
    // account. Never trust a tenant id supplied by a browser session.
    const input: CreateFormInput = admin.role === "tenant"
      ? { ...(body as CreateFormInput), tenantId: admin.tenantId ?? undefined }
      : body as CreateFormInput;
    input.tenantName = tenantSlug(input.tenantName);
    input.name = formSlug(input.name);
    input.uploadConfig = normalizeUploadConfig(input.uploadConfig);
    if (input.uploadConfig.maxSizeMB !== undefined) input.uploadConfig.maxSizeMB = Math.min(input.uploadConfig.maxSizeMB, config.MAX_FILE_SIZE_MB);
    if (!input.tenantId && (!input.tenantName || input.tenantName.length > 200)) return problem(reply, 422, "Invalid tenant name", "Use a workspace name that produces a non-empty slug of at most 200 characters.");
    if (!input.name || input.name.length > 200) return problem(reply, 422, "Invalid form name", "Use a form name that produces a non-empty slug of at most 200 characters.");
    for (const origin of input.allowedOrigins) {
      if (!isAllowedOrigin(origin, [origin])) {
        return problem(reply, 422, "Validation failed", "Allowed origins must be exact HTTP or HTTPS origins.");
      }
    }
    try { input.destinations = validateDestinations(input.destinations ?? [], input.schema as JsonObject); }
    catch (error) { return problem(reply, 422, "Invalid integration", error instanceof z.ZodError ? "Check integration settings, recipients, and templates." : (error as Error).message); }
    if (!isBoundedJsonSchema(input.schema) || !schemaAjv.validateSchema(input.schema)) {
      return problem(reply, 422, "Validation failed", "JSON Schema is invalid.", {
        errors: validationErrors(schemaAjv.errors)
      });
    }

    if (input.tenantId) {
      const usage = await store.getTenantLimits(input.tenantId);
      if (!usage) return problem(reply, 404, "Not found", "Tenant not found.");
      if (input.allowedOrigins.length > usage.maxOriginsPerForm) {
        return problem(reply, 422, "Tenant limit reached", `This tenant allows at most ${usage.maxOriginsPerForm} origins per form.`);
      }
      if (usage.formCount >= usage.maxForms) {
        return problem(reply, 422, "Tenant limit reached", `This tenant allows at most ${usage.maxForms} forms.`);
      }
    }

    const publicKey = newPublicKey();
    try {
      const form = await store.createForm(input, publicKey);
      return reply.code(201).send({
        id: form.id,
        tenantId: form.tenantId,
        publicKey: form.publicKey,
        name: form.name,
        submitUrl: `${config.PUBLIC_BASE_URL}/v1/forms/${form.publicKey}/submissions`
      });
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
        return problem(reply, 409, "Conflict", "This workspace already has a form with that name.");
      }
      throw error;
    }
  });
}

export function registerGetV1FormsPublickey(context: AppContext) {
const { config, store, dependencies, applyCors, problem, app, allowsOrigin } = context;
app.get<{ Params: { publicKey: string } }>("/v1/forms/:publicKey", async (request, reply) => {
    const form = await store.getActiveForm(request.params.publicKey);
    if (!form) return problem(reply, 404, "Not found", "Form not found or disabled.");
    if (!allowsOrigin(request.headers.origin, form.allowedOrigins)) {
      return problem(reply, 403, "Forbidden", "Origin is not allowed for this form.");
    }
    applyCors(reply, request.headers.origin);
    return {
      publicKey: form.publicKey,
      name: form.name,
      version: form.version,
      schema: form.schema,
      honeypotField: form.honeypotField,
      submitUrl: `${config.PUBLIC_BASE_URL}/v1/forms/${form.publicKey}/submissions`
    };
  });
}

export function registerGetV1AdminFormsSummary(context: AppContext) {
const { config, store, dependencies, problem, app, adminFor } = context;
app.get("/v1/admin/forms/summary", async (request, reply) => {
    const admin = await adminFor(request);
    if (!admin) {
      return problem(reply, 401, "Unauthorized", "Missing or invalid admin token.");
    }
    reply.header("Cache-Control", "no-store");
    const forms = await store.listFormSummaries();
    return { forms: admin.role === "tenant" ? forms.filter((form) => form.tenantId === admin.tenantId) : forms };
  });
}

export function registerGetV1AdminFormsPublickeyDestinations(context: AppContext) {
const { config, store, dependencies, problem, app, adminFor } = context;
app.get<{ Params: { publicKey: string } }>("/v1/admin/forms/:publicKey/destinations", async (request, reply) => {
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in required.");
    const tenantId = await store.getTenantIdForForm(request.params.publicKey);
    if (!tenantId || (actor.role === "tenant" && actor.tenantId !== tenantId)) return problem(reply, 404, "Not found", "Form not found.");
    const destinations = await store.getFormDestinations(request.params.publicKey);
    return { destinations: destinations.map(({ id, kind, config, secret }) => ({ id, kind, config, hasSecret: !!secret })) };
  });
}

export function registerPatchV1AdminFormsPublickey(context: AppContext) {
const { config, store, dependencies, validateDestinations, normalizeUploadConfig, formSlug, z, problem, assertPlainObject, isBoundedJsonSchema, normalizeExactOrigin, schemaAjv, app, adminFor, sameOrigin } = context;
app.patch<{ Params: { publicKey: string } }>("/v1/admin/forms/:publicKey", async (request, reply) => {
    const admin = await adminFor(request);
    if (!admin) return problem(reply, 401, "Unauthorized", "Sign in required.");
    if (!sameOrigin(request) && admin.id !== "service-key") return problem(reply, 403, "Forbidden", "Invalid origin.");
    const tenantId = await store.getTenantIdForForm(request.params.publicKey);
    if (!tenantId || (admin.role === "tenant" && tenantId !== admin.tenantId)) {
      return problem(reply, 404, "Not found", "Form not found.");
    }
    if (!assertPlainObject(request.body)) return problem(reply, 400, "Invalid request", "Form changes are required.");
    const changes: Partial<Pick<CreateFormInput, "name" | "allowedOrigins" | "successMessage" | "schema" | "destinations" | "uploadConfig" | "maxDailySubmissions" | "maxTotalSubmissions">> & { status?: "active" | "disabled" } = {};
    for (const key of ["maxDailySubmissions", "maxTotalSubmissions"] as const) {
      if (request.body[key] === undefined) continue;
      const limit = z.number().int().min(1).max(2147483647).nullable().safeParse(request.body[key]);
      if (!limit.success) return problem(reply, 422, "Invalid limit", "Submission limits must be positive whole numbers.");
      changes[key] = limit.data;
    }
    if (request.body.status !== undefined) {
      if (!["active", "disabled"].includes(String(request.body.status))) return problem(reply, 422, "Invalid request", "Status must be active or disabled.");
      changes.status = request.body.status as "active" | "disabled";
    }
    if (request.body.name !== undefined) {
      if (typeof request.body.name !== "string" || request.body.name.length > 200) return problem(reply, 422, "Invalid request", "A valid form name is required.");
      const name = formSlug(request.body.name);
      if (!name || name.length > 200) return problem(reply, 422, "Invalid form name", "Use a form name that produces a non-empty slug of at most 200 characters.");
      changes.name = name;
    }
    if (request.body.successMessage !== undefined) {
      if (typeof request.body.successMessage !== "string" || !request.body.successMessage.trim() || request.body.successMessage.length > 500) return problem(reply, 422, "Invalid request", "A valid success message is required.");
      changes.successMessage = request.body.successMessage.trim();
    }
    if (request.body.allowedOrigins !== undefined) {
      if (!Array.isArray(request.body.allowedOrigins) || !request.body.allowedOrigins.length || request.body.allowedOrigins.length > 50) return problem(reply, 422, "Invalid request", "At least one allowed origin is required.");
      const origins = request.body.allowedOrigins.map((value) => typeof value === "string" ? normalizeExactOrigin(value) : null);
      if (origins.some((value) => !value)) return problem(reply, 422, "Invalid request", "Allowed origins must be exact HTTP or HTTPS origins.");
      const limits = await store.getTenantLimits(tenantId);
      if (limits && origins.length > limits.maxOriginsPerForm) return problem(reply, 422, "Tenant limit reached", `This tenant allows at most ${limits.maxOriginsPerForm} origins per form.`);
      changes.allowedOrigins = origins as string[];
    }
    if (request.body.schema !== undefined) {
      if (!assertPlainObject(request.body.schema) || !isBoundedJsonSchema(request.body.schema) || !schemaAjv.validateSchema(request.body.schema)) return problem(reply, 422, "Validation failed", "JSON Schema is invalid or too complex.");
      changes.schema = request.body.schema;
    }
    if (request.body.uploadConfig !== undefined) {
      if (!assertPlainObject(request.body.uploadConfig)) return problem(reply, 422, "Invalid request", "Upload settings are invalid.");
      const uploadConfig = normalizeUploadConfig(request.body.uploadConfig);
      if (uploadConfig.maxSizeMB && uploadConfig.maxSizeMB > config.MAX_FILE_SIZE_MB) {
        return problem(reply, 422, "Invalid request", `The maximum upload size cannot exceed ${config.MAX_FILE_SIZE_MB} MB on this server.`);
      }
      changes.uploadConfig = uploadConfig;
    }
    if (request.body.destinations !== undefined) {
      const current = await store.getForm(request.params.publicKey);
      try { changes.destinations = validateDestinations(request.body.destinations, changes.schema ?? current!.schema, await store.getFormDestinations(request.params.publicKey)); }
      catch (error) { return problem(reply, 422, "Invalid integration", error instanceof z.ZodError ? "Check integration settings, recipients, and templates." : (error as Error).message); }
    } else if (changes.schema) {
      try {
        const existing = await store.getFormDestinations(request.params.publicKey);
        validateDestinations(existing.map(({ kind, config, secret }) => ({ kind, config, secret: secret ?? undefined })), changes.schema);
      } catch { return problem(reply, 422, "Invalid integration", "Update your integration recipient fields and templates to match the new form fields."); }
    }
    if (!Object.keys(changes).length) return problem(reply, 422, "Invalid request", "No supported form changes were supplied.");
    try {
      const form = await store.updateForm(request.params.publicKey, changes);
      return { publicKey: request.params.publicKey, form };
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
        return problem(reply, 409, "Conflict", "This workspace already has a form with that name.");
      }
      throw error;
    }
  });
}

export function registerPostV1AdminFormsPublickeyTest(context: AppContext) {
const { config, store, dependencies, extractMediaAttachments, MediaReferenceError, z, hashIp, hashSubmissionAccessToken, newSubmissionAccessToken, problem, validationErrors, isBoundedJsonSchema, schemaAjv, app, now, limiter, adminFor, sameOrigin } = context;
app.post<{ Params: { publicKey: string } }>("/v1/admin/forms/:publicKey/test", async (request, reply) => {
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in required.");
    if (!sameOrigin(request) && actor.id !== "service-key") return problem(reply, 403, "Forbidden", "Invalid origin.");
    const form = await store.getForm(request.params.publicKey);
    if (!form || (actor.role === "tenant" && actor.tenantId !== form.tenantId)) return problem(reply, 404, "Not found", "Form not found.");
    const parsed = z.object({ payload: z.record(z.unknown()), send: z.boolean().default(false), requestId: z.string().uuid(), destinationIds: z.array(z.string().uuid()).max(20).optional() }).strict().safeParse(request.body);
    if (!parsed.success) return problem(reply, 422, "Invalid test", "Supply sample data and a request ID.");
    const payload = { ...parsed.data.payload };
    if (payload[form.honeypotField]) return problem(reply, 422, "Invalid test", "Leave the honeypot empty.");
    delete payload[form.honeypotField];
    if (!isBoundedJsonSchema(form.schema)) return problem(reply, 422, "Invalid schema", "Stored schema exceeds complexity limits.");
    const validate = schemaAjv.compile(form.schema);
    if (!validate(payload)) return problem(reply, 422, "Validation failed", validationErrors(validate.errors).map(e => `${e.path}: ${e.message}`).join("; "));
    const destinations = await store.getFormDestinations(form.publicKey);
    if (parsed.data.destinationIds?.some(id => !destinations.some(d => d.id === id))) return problem(reply, 422, "Invalid integration", "Reload the form to select current integrations.");
    if (!parsed.data.send) return { message: "Sample data is valid. Nothing was saved or sent.", automaticRules: destinations.filter(d => d.config.deliveryMode !== "manual").length };
    if (form.status !== "active") return problem(reply, 422, "Disabled form", "Enable the form before sending a test.");
    const usage = await store.getTenantLimits(form.tenantId);
    if (usage && (usage.totalSubmissions >= usage.maxTotalSubmissions || usage.dailySubmissions >= usage.maxDailySubmissions)) return problem(reply, 429, "Limit reached", "Submission allowance reached.");
    if (!limiter.check(`admin-test:${actor.id}:${form.id}`).allowed) return problem(reply, 429, "Rate limit exceeded", "Too many test submissions.");
    let media: ReturnType<typeof extractMediaAttachments>;
    try {
      media = extractMediaAttachments(form, payload);
    } catch (error) {
      if (error instanceof MediaReferenceError) return problem(reply, 422, "Invalid upload", error.message, { code: "INVALID_UPLOAD_REFERENCE" });
      throw error;
    }
    const result = await store.createSubmission({
      form, payload, media, skipAutomatic: parsed.data.destinationIds !== undefined, status: "accepted", sourceOrigin: "admin-test", sourceIpHash: hashIp(request.ip, config.DATA_ENCRYPTION_KEY),
      idempotencyKey: `test-${parsed.data.requestId}`, accessTokenHash: hashSubmissionAccessToken(newSubmissionAccessToken()), expiresAt: new Date(Date.now() + config.RETENTION_DAYS * 86400000)
    });
    const ids = parsed.data.destinationIds;
    const queued = ids?.length ? await store.queueReplies(form.publicKey, [result.submission.id], [...new Set(ids)], "", parsed.data.requestId) : 0;
    return reply.code(202).send({ message: ids ? `Test submission saved with the same field data. ${queued} selected integration messages queued.` : "Test submission saved. Automatic messages are queued; check delivery status below.", submissionId: result.submission.id });
  });
}

export function registerPostV1AdminFormsPublickeyRepliesPreview(context: AppContext) {
const { config, store, dependencies, replyFilters, problem, app, adminFor, sameOrigin } = context;
app.post<{ Params: { publicKey: string } }>("/v1/admin/forms/:publicKey/replies/preview", async (request, reply) => {
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in required.");
    if (!sameOrigin(request) && actor.id !== "service-key") return problem(reply, 403, "Forbidden", "Invalid origin.");
    const tenantId = await store.getTenantIdForForm(request.params.publicKey);
    if (!tenantId || (actor.role === "tenant" && actor.tenantId !== tenantId)) return problem(reply, 404, "Not found", "Form not found.");
    const filters = replyFilters.safeParse(request.body);
    if (!filters.success) return problem(reply, 422, "Invalid filters", "Check the search, dates and field filters.");
    const ids = await store.findReplySubmissions(request.params.publicKey, filters.data);
    return { matched: ids.length, overLimit: ids.length > 10000 };
  });
}

export function registerPostV1AdminFormsPublickeyReplies(context: AppContext) {
const { config, store, dependencies, validateDestinations, z, replyFilters, problem, app, limiter, adminFor, sameOrigin } = context;
app.post<{ Params: { publicKey: string } }>("/v1/admin/forms/:publicKey/replies", async (request, reply) => {
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in required.");
    if (!sameOrigin(request) && actor.id !== "service-key") return problem(reply, 403, "Forbidden", "Invalid origin.");
    const form = await store.getForm(request.params.publicKey);
    if (!form || (actor.role === "tenant" && actor.tenantId !== form.tenantId)) return problem(reply, 404, "Not found", "Form not found.");
    const parsed = z.object({ submissionIds: z.array(z.string().uuid()).min(1).max(100).optional(), filters: replyFilters.optional(), subject: z.string().trim().min(1).max(200).optional(), destinationIds: z.array(z.string().uuid()).min(1).max(20), message: z.string().trim().min(1).max(8000), requestId: z.string().uuid() }).strict().refine(v => !!v.submissionIds !== !!v.filters).safeParse(request.body);
    if (!parsed.success) return problem(reply, 422, "Invalid reply", "Select up to 100 submissions, integrations, and a message.");
    if (!limiter.check(`bulk-reply:${actor.id}:${form.id}`).allowed) return problem(reply, 429, "Rate limit exceeded", "Too many bulk reply requests.");
    try {
      const destinations = await store.getFormDestinations(form.publicKey);
      const selected = destinations.filter(d => parsed.data.destinationIds.includes(d.id));
      if (selected.length !== new Set(parsed.data.destinationIds).size) return problem(reply, 422, "Invalid integration", "An integration is no longer available. Reload the form.");
      validateDestinations(selected.map(d => ({ kind: d.kind, config: { ...d.config, template: parsed.data.message, ...(d.kind === "email" && parsed.data.subject ? { subject: parsed.data.subject } : {}) }, secret: d.secret ?? undefined })), form.schema);
      const ids = [...new Set(parsed.data.submissionIds ?? await store.findReplySubmissions(form.publicKey, parsed.data.filters!))];
      if (!ids.length || ids.length > 10000) return problem(reply, 422, "Invalid audience", "Select between 1 and 10,000 accepted submissions. Narrow the filters if needed.");
      const queued = await store.queueReplies(form.publicKey, ids, [...new Set(parsed.data.destinationIds)], parsed.data.message, parsed.data.requestId, parsed.data.subject);
      return reply.code(202).send({ queued, message: `${queued} messages queued. Submissions without a valid recipient for the chosen channel are skipped.` });
    } catch (error) {
      if (error instanceof z.ZodError) return problem(reply, 422, "Invalid reply", "Check the message length for the selected channels.");
      if (error instanceof Error && (/Select accepted|Message exceeds|Form not found|Unknown template field/.test(error.message))) return problem(reply, 422, "Invalid reply", error.message);
      throw error;
    }
  });
}

export function registerDeleteV1AdminFormsPublickey(context: AppContext) {
const { config, store, dependencies, problem, app, adminFor, sameOrigin } = context;
app.delete<{ Params: { publicKey: string } }>("/v1/admin/forms/:publicKey", async (request, reply) => {
    if (!sameOrigin(request)) return problem(reply, 403, "Forbidden", "Invalid origin.");
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in required.");
    const tenantId = await store.getTenantIdForForm(request.params.publicKey);
    if (!tenantId || (actor.role === "tenant" && tenantId !== actor.tenantId)) return problem(reply, 404, "Not found", "Form not found.");
    if (!await store.deleteForm(request.params.publicKey)) return problem(reply, 404, "Not found", "Form not found.");
    return { ok: true };
  });
}
