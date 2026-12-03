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
export function registerGetV1AdminAnalytics(context: AppContext) {
const { config, store, dependencies, listQuery, problem, app, adminFor } = context;
app.get("/v1/admin/analytics", async (request, reply) => {
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in required.");
    const parsed = listQuery.safeParse(request.query);
    if (!parsed.success) return problem(reply, 400, "Invalid filters", "Use valid tenant and ISO date filters.");
    const tenantId = actor.role === "tenant" ? actor.tenantId! : parsed.data.tenantId;
    return store.analytics(tenantId, parsed.data.from, parsed.data.to);
  });
}

export function registerGetHealthLive(context: AppContext) {
const { config, store, dependencies, app } = context;
app.get("/health/live", async () => ({ status: "ok" }));
}

export function registerGetRoot(context: AppContext) {
const { config, store, dependencies, app } = context;
app.get("/", async () => ({
    service: "Contact API", version: "v1",
    message: "Welcome to Contact API. Use the Contact web app to sign in and manage your workspace, or submit forms through the API.",
    health: "/health/ready",
    endpoints: { liveness: "/health/live", readiness: "/health/ready", login: "POST /v1/admin/login", signup: "POST /v1/auth/signup", submit: "POST /v1/forms/{publicKey}/submissions" }
  }));
}

export function registerGetHealthReady(context: AppContext) {
const { config, store, dependencies, problem, app } = context;
app.get("/health/ready", async (_request, reply) => {
    if (await store.ready()) return { status: "ok" };
    return problem(reply, 503, "Database not ready", "Database connectivity check failed.");
  });
}
