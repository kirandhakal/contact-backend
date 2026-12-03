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
export function registerPostV1SiteContact(context: AppContext) {
const { config, store, dependencies, z, isValidIdempotencyKey, problem, firstHeader, verifyTurnstile, app, limiter, sameOrigin } = context;
app.post("/v1/site-contact", async (request, reply) => {
    if (!sameOrigin(request)) return problem(reply, 403, "Forbidden", "Use the website contact page.");
    const rate = limiter.check(`site-contact:${request.ip}`);
    if (!rate.allowed) { reply.header("Retry-After", rate.retryAfterSeconds); return problem(reply, 429, "Rate limit exceeded", "Please wait before sending another message."); }
    const parsed = z.object({
      name: z.string().trim().min(1).max(100), email: z.string().trim().email().max(254),
      message: z.string().trim().min(10).max(5000), _website: z.string().max(500).optional()
    }).strict().safeParse(request.body);
    if (!parsed.success) return problem(reply, 422, "Invalid message", "Check your name, email, and message.");
    const turnstileToken = firstHeader(request.headers["turnstile-token"]);
    if (!(await verifyTurnstile(config.TURNSTILE_SECRET_KEY, turnstileToken, request.ip))) {
      return problem(reply, 403, "Forbidden", "Complete the verification and try again.");
    }
    const key = firstHeader(request.headers["idempotency-key"]);
    if (!key || !isValidIdempotencyKey(key)) return problem(reply, 422, "Invalid request", "A valid idempotency key is required.");
    if (!parsed.data._website) await store.saveSiteContact(parsed.data, key);
    return reply.code(202).send({ message: "Your message was received." });
  });
}

export function registerGetV1AdminSiteContact(context: AppContext) {
const { config, store, dependencies, z, problem, app, adminFor } = context;
app.get("/v1/admin/site-contact", async (request, reply) => {
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in to continue.");
    if (actor.role === "tenant") return problem(reply, 403, "Forbidden", "Only service administrators can read website messages.");
    const query = z.object({ page: z.coerce.number().int().min(1).max(100000).default(1), limit: z.coerce.number().int().min(1).max(100).default(20) }).safeParse(request.query);
    if (!query.success) return problem(reply, 422, "Invalid request", "Invalid page or limit.");
    const { page, limit } = query.data;
    const result = await store.listSiteContacts(page, limit);
    return { messages: result.messages, pagination: { page, limit, total: result.total, pages: Math.ceil(result.total / limit) } };
  });
}

export function registerDeleteV1AdminSiteContactId(context: AppContext) {
const { config, store, dependencies, z, problem, app, adminFor, sameOrigin } = context;
app.delete<{ Params: { id: string } }>("/v1/admin/site-contact/:id", async (request, reply) => {
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in to continue.");
    if (actor.role === "tenant") return problem(reply, 403, "Forbidden", "Only service administrators can delete website messages.");
    if (!sameOrigin(request)) return problem(reply, 403, "Forbidden", "Invalid request origin.");
    if (!z.string().uuid().safeParse(request.params.id).success) return problem(reply, 422, "Invalid request", "Invalid message ID.");
    if (!await store.deleteSiteContact(request.params.id)) return problem(reply, 404, "Not found", "Message not found.");
    return { deleted: true };
  });
}

export function registerGetV1AdminSiteContactIntegrations(context: AppContext) {
const { config, store, dependencies, problem, app, adminFor } = context;
app.get("/v1/admin/site-contact/integrations", async (request, reply) => {
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in to continue.");
    if (actor.role === "tenant") return problem(reply, 403, "Forbidden", "Only service administrators can manage website auto-replies.");
    reply.header("Cache-Control", "no-store");
    const destinations = await store.getSiteContactDestinations();
    return { destinations: destinations.map(({ id, kind, config, secret }) => ({ id, kind, config, hasSecret: !!secret })) };
  });
}

export function registerPatchV1AdminSiteContactIntegrations(context: AppContext) {
const { config, store, dependencies, siteContactSchema, validateDestinations, z, problem, assertPlainObject, app, adminFor, sameOrigin } = context;
app.patch("/v1/admin/site-contact/integrations", async (request, reply) => {
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in to continue.");
    if (actor.role === "tenant") return problem(reply, 403, "Forbidden", "Only service administrators can manage website auto-replies.");
    if (!sameOrigin(request) && actor.id !== "service-key") return problem(reply, 403, "Forbidden", "Invalid origin.");
    if (!assertPlainObject(request.body) || !Array.isArray(request.body.destinations)) return problem(reply, 422, "Invalid integration", "Supply a list of integrations.");
    let destinations: DestinationInput[];
    try {
      destinations = validateDestinations(request.body.destinations, siteContactSchema, await store.getSiteContactDestinations());
    } catch (error) {
      return problem(reply, 422, "Invalid integration", error instanceof z.ZodError ? "Check integration settings, recipients, and templates." : (error as Error).message);
    }
    if (destinations.some(destination => destination.config.deliveryMode === "manual")) {
      return problem(reply, 422, "Invalid integration", "Website auto-replies must be automatic.");
    }
    destinations = destinations.map(destination => ({ ...destination, config: { ...destination.config, deliveryMode: "automatic" } }));
    await store.updateSiteContactDestinations(destinations);
    return { saved: destinations.length };
  });
}

export function registerGetV1AdminSiteContactIdDelivery(context: AppContext) {
const { config, store, dependencies, z, problem, app, adminFor } = context;
app.get<{ Params: { id: string } }>("/v1/admin/site-contact/:id/delivery", async (request, reply) => {
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in to continue.");
    if (actor.role === "tenant") return problem(reply, 403, "Forbidden", "Only service administrators can read website delivery status.");
    if (!z.string().uuid().safeParse(request.params.id).success) return problem(reply, 422, "Invalid request", "Invalid message ID.");
    return { deliveries: await store.siteContactDeliveryStatus(request.params.id) };
  });
}
