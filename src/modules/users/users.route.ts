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
export function registerPostV1AdminUsers(context: AppContext) {
const { config, store, dependencies, tenantSlug, hashPassword, constantTimeEqual, problem, assertPlainObject, app, adminFor, sameOrigin } = context;
app.post("/v1/admin/users", async (request, reply) => {
    if (!sameOrigin(request) && !constantTimeEqual(request.headers.authorization ?? "", `Bearer ${config.ADMIN_API_KEY}`)) {
      return problem(reply, 403, "Forbidden", "Invalid origin.");
    }
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in required.");
    if (!assertPlainObject(request.body) || typeof request.body.email !== "string" ||
      typeof request.body.password !== "string" || typeof request.body.role !== "string") {
      return problem(reply, 400, "Invalid request", "Email, password, and role are required.");
    }
    const { email, password } = request.body;
    const role = request.body.role === "service" ? "super" : request.body.role === "site" ? "tenant" : request.body.role;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || password.length < 8 || password.length > 256 ||
      !["super", "tenant"].includes(String(role))) return problem(reply, 422, "Invalid request", "Invalid email, password, or role.");
    if (role === "super" && actor.role !== "sudo") return problem(reply, 403, "Forbidden", "Only sudo admins can create super admins.");
    if (actor.role === "tenant" && role !== "tenant") return problem(reply, 403, "Forbidden", "Tenant admins can add tenant admins only.");
    const formKey = request.body.formKey;
    let requestedTenantId = typeof request.body.tenantId === "string" ? request.body.tenantId : null;
    if (role === "tenant" && !requestedTenantId && typeof request.body.tenantName === "string" && actor.role === "sudo") {
      const tenantName = tenantSlug(request.body.tenantName);
      if (!tenantName || tenantName.length > 200 || request.body.tenantName.length > 200) return problem(reply, 422, "Invalid request", "A valid tenant name is required.");
      requestedTenantId = await store.createTenant(tenantName);
    }
    const tenantId = role === "tenant"
      ? actor.role === "tenant" ? actor.tenantId : requestedTenantId ?? (typeof formKey === "string" ? await store.getTenantIdForForm(formKey) : null)
      : null;
    if (role === "tenant" && !tenantId) return problem(reply, 422, "Invalid request", "A tenant, tenantId, or registered form key is required.");
    try {
      await store.createAdmin(email.trim().toLowerCase(), await hashPassword(password), role as AdminRole, tenantId);
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
        return problem(reply, 409, "Conflict", "This email already has an account.");
      }
      throw error;
    }
    return reply.code(201).send({ email: email.trim().toLowerCase(), role, tenantId });
  });
}
