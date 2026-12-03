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
export function registerGetV1AdminTenants(context: AppContext) {
const { config, store, dependencies, listQuery, problem, app, adminFor } = context;
app.get("/v1/admin/tenants", async (request, reply) => {
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in required.");
    if (actor.role === "tenant") return problem(reply, 403, "Forbidden", "Tenant management requires a super or sudo admin.");
    const parsed = listQuery.safeParse(request.query);
    if (!parsed.success || (parsed.data.status && !["active", "inactive"].includes(parsed.data.status))) return problem(reply, 400, "Invalid filters", "Use valid pagination and active/inactive status.");
    const result = await store.managementPage("tenants", parsed.data);
    return { tenants: result.items, pagination: result.pagination };
  });
}

export function registerGetV1AdminTenantsTenantid(context: AppContext) {
const { config, store, dependencies, z, listQuery, problem, app, adminFor } = context;
app.get<{ Params: { tenantId: string } }>("/v1/admin/tenants/:tenantId", async (request, reply) => {
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in required.");
    if (!z.string().uuid().safeParse(request.params.tenantId).success) return problem(reply, 400, "Invalid tenant", "Tenant ID must be a UUID.");
    if (actor.role === "tenant" && actor.tenantId !== request.params.tenantId) return problem(reply, 404, "Not found", "Tenant not found.");
    const parsed = listQuery.safeParse(request.query);
    if (!parsed.success || (parsed.data.status && !["active", "disabled"].includes(parsed.data.status))) return problem(reply, 400, "Invalid filters", "Invalid form filters.");
    const tenantId = request.params.tenantId;
    const tenants = await store.managementPage("tenants", { page: 1, limit: 1, q: "", sort: "newest", tenantId });
    if (!tenants.items.length) return problem(reply, 404, "Not found", "Tenant not found.");
    const forms = await store.managementPage("forms", { ...parsed.data, tenantId });
    return { tenant: tenants.items[0], forms: forms.items, pagination: forms.pagination };
  });
}

export function registerPostV1AdminTenants(context: AppContext) {
const { config, store, dependencies, tenantSlug, z, hashPassword, problem, app, adminFor, sameOrigin } = context;
app.post("/v1/admin/tenants", async (request, reply) => {
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in required.");
    if (actor.id !== "service-key" && !sameOrigin(request)) return problem(reply, 403, "Forbidden", "Invalid origin.");
    if (actor.role === "tenant") return problem(reply, 403, "Forbidden", "Tenant management requires a super or sudo admin.");
    const allowance = z.number().int().min(1).max(2147483647).optional();
    const parsed = z.object({ limits: z.object({ maxDailySubmissions: allowance, maxTotalSubmissions: allowance, maxForms: allowance, maxOriginsPerForm: allowance }).optional(), name: z.string().trim().min(1).max(200).transform(tenantSlug).pipe(z.string().min(1).max(200)), email: z.string().trim().email().max(254).transform(v => v.toLowerCase()), password: z.string().min(8).max(256) }).safeParse(request.body);
    if (!parsed.success) return problem(reply, 422, "Invalid tenant", "Check the workspace name, owner email, password, and positive whole-number limits.");
    try {
      const account = await store.createSiteAccount(parsed.data.name, parsed.data.email, await hashPassword(parsed.data.password), parsed.data.limits);
      return reply.code(201).send({ ...account, name: parsed.data.name, email: parsed.data.email });
    } catch (error) {
      if (typeof error === "object" && error && "code" in error && error.code === "23505") return problem(reply, 409, "Conflict", "This email already has an account.");
      throw error;
    }
  });
}

export function registerPatchV1AdminTenantsTenantid(context: AppContext) {
const { config, store, dependencies, z, problem, assertPlainObject, app, adminFor, sameOrigin } = context;
app.patch<{ Params: { tenantId: string } }>("/v1/admin/tenants/:tenantId", async (request, reply) => {
    if (!sameOrigin(request)) return problem(reply, 403, "Forbidden", "Invalid origin.");
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in required.");
    if (actor.role === "tenant") return problem(reply, 403, "Forbidden", "Tenant management requires a super or sudo admin.");
    if (!assertPlainObject(request.body)) return problem(reply, 400, "Invalid request", "Permission limits are required.");
    const keys = ["maxOriginsPerForm", "maxForms", "maxTotalSubmissions", "maxDailySubmissions"] as const;
    const limitBody = request.body as JsonObject;
    const limits = Object.fromEntries(keys.map((key) => [key, Number(limitBody[key])])) as unknown as TenantLimits;
    if (!z.string().uuid().safeParse(request.params.tenantId).success || keys.some((key) => !Number.isInteger(limits[key]) || limits[key] < 1 || limits[key] > 2147483647)) {
      return problem(reply, 422, "Invalid request", "All limits must be positive integers.");
    }
    if (!(await store.updateTenantLimits(request.params.tenantId, limits))) return problem(reply, 404, "Not found", "Tenant not found.");
    return { tenantId: request.params.tenantId, ...limits };
  });
}
