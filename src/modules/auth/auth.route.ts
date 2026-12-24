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
import { generateOtp, hashOtp, hashResetToken, isSixDigitCode, newResetToken, normalizeEmail } from "./auth-otp.service.js";
import { sendAuthEmail, type AuthEmailMessage } from "./auth-email.service.js";
import { formSlug, tenantSlug } from "../../common/utils/tenant-name.js";
import { checkLogin } from "./login-lockout.service.js";
import { createRequire } from "node:module";
import { z } from "zod";
import { listQuery, replyFilters } from "../management/management.schema.js";
import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";
import type { FormatsPlugin } from "ajv-formats";
import Fastify, { type FastifyError, type FastifyReply, type FastifyRequest } from "fastify";
import { hashPassword, hashSessionToken, newSessionToken, verifyPassword } from "./auth.service.js";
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
export function registerPostV1AuthSignup(context: AppContext) {
const { config, store, dependencies, randomUUID, generateOtp, hashOtp, normalizeEmail, tenantSlug, z, hashPassword, GENERIC_AUTH_MESSAGE, secondsUntil, problem, firstHeader, verifyTurnstile, app, now, otpKey, otpExpirySeconds, otpResendSeconds, otpMaxAttempts, padAuthResponse, enforceAuthRate, sendChallengeEmail, sameOrigin } = context;
app.post("/v1/auth/signup", async (request, reply) => {
    const startedAt = Date.now();
    if (!sameOrigin(request)) return problem(reply, 403, "Forbidden", "Use the hosted signup page.");
    const parsed = z.object({
      workspaceName: z.string().trim().min(1).max(200),
      email: z.string().trim().email().max(254),
      password: z.string().min(8).max(256),
      phone: z.string().trim().max(32).optional().or(z.literal("")),
      acceptedTerms: z.boolean().optional()
    }).strict().safeParse(request.body);
    if (!parsed.success) return problem(reply, 422, "Invalid request", "Use a valid workspace, email, and password of at least 8 characters.");
    if (parsed.data.acceptedTerms !== true) {
      return problem(reply, 422, "Consent required", "You must accept the Terms and Conditions and the Privacy Policy to create an account.", { code: "CONSENT_REQUIRED" });
    }
    const workspaceName = tenantSlug(parsed.data.workspaceName);
    const email = normalizeEmail(parsed.data.email);
    const phone = parsed.data.phone?.trim() || null;
    if (!workspaceName || workspaceName.length > 200 || parsed.data.workspaceName.length > 200) {
      return problem(reply, 422, "Invalid request", "Use a workspace name that produces a valid workspace.");
    }
    if (phone && !/^\+[1-9]\d{7,14}$/.test(phone)) return problem(reply, 422, "Invalid request", "Use an international phone number, or leave it blank.");
    const turnstileToken = firstHeader(request.headers["turnstile-token"]);
    if (!(await verifyTurnstile(config.TURNSTILE_SECRET_KEY, turnstileToken, request.ip))) {
      return problem(reply, 403, "Forbidden", "Bot verification failed.");
    }

    const limited = await enforceAuthRate("signup:ip", request.ip, 15 * 60, 5, reply);
    if (limited) return limited;
    const deliveryLimited = await enforceAuthRate("otp:deliver", email, 60 * 60, 5, reply);
    if (deliveryLimited) return deliveryLimited;

    const challengeId = randomUUID();
    const code = generateOtp();
    const createdAt = now();
    const result = await store.startSignupChallenge({
      challengeId,
      workspaceName,
      email,
      passwordHash: await hashPassword(parsed.data.password),
      phone,
      termsVersion: config.TERMS_VERSION,
      privacyVersion: config.PRIVACY_VERSION,
      acceptedIp: request.ip,
      acceptedUserAgent: firstHeader(request.headers["user-agent"]) ?? null,
      otpHash: hashOtp(otpKey, "signup", email, challengeId, code),
      expiresAt: new Date(createdAt.getTime() + otpExpirySeconds * 1000),
      resendAvailableAt: new Date(createdAt.getTime() + otpResendSeconds * 1000),
      maxAttempts: otpMaxAttempts,
      now: createdAt
    });
    if (result.shouldSend) {
      await sendChallengeEmail({ kind: "signup_code", to: email, code, expiresMinutes: Math.ceil(otpExpirySeconds / 60) });
    }
    await padAuthResponse(startedAt);
    return reply.code(202).send({
      message: GENERIC_AUTH_MESSAGE,
      challengeId: result.challengeId,
      expiresInSeconds: secondsUntil(result.expiresAt, createdAt),
      resendAfterSeconds: secondsUntil(result.resendAvailableAt, createdAt)
    });
  });
}

export function registerPostV1AuthSignupVerify(context: AppContext) {
const { config, store, dependencies, hashOtp, isSixDigitCode, z, challengeStatusProblem, problem, app, now, otpKey, enforceAuthRate, sameOrigin } = context;
app.post("/v1/auth/signup/verify", async (request, reply) => {
    if (!sameOrigin(request)) return problem(reply, 403, "Forbidden", "Use the hosted signup page.");
    const parsed = z.object({ challengeId: z.string().uuid(), code: z.string() }).strict().safeParse(request.body);
    if (!parsed.success || !isSixDigitCode(parsed.data.code)) return problem(reply, 422, "Invalid request", "Enter the six-digit verification code.");
    const limited = await enforceAuthRate("otp:verify:ip", request.ip, 15 * 60, 30, reply);
    if (limited) return limited;
    const challenge = await store.getAuthChallenge(parsed.data.challengeId);
    if (!challenge || challenge.purpose !== "signup") return challengeStatusProblem(reply, { status: "invalid", attemptsRemaining: 0 });
    const result = await store.verifySignupChallenge({
      challengeId: parsed.data.challengeId,
      otpHash: hashOtp(otpKey, "signup", challenge.email, parsed.data.challengeId, parsed.data.code),
      now: now()
    });
    if (result.status !== "ok") return challengeStatusProblem(reply, result);
    return { message: "Your email is verified and your workspace is ready. Sign in to continue." };
  });
}

export function registerPostV1AuthSignupResend(context: AppContext) {
const { config, store, dependencies, generateOtp, hashOtp, z, GENERIC_AUTH_MESSAGE, secondsUntil, problem, app, now, otpKey, otpExpirySeconds, otpResendSeconds, padAuthResponse, enforceAuthRate, sendChallengeEmail, sameOrigin } = context;
app.post("/v1/auth/signup/resend", async (request, reply) => {
    const startedAt = Date.now();
    if (!sameOrigin(request)) return problem(reply, 403, "Forbidden", "Use the hosted signup page.");
    const parsed = z.object({ challengeId: z.string().uuid() }).strict().safeParse(request.body);
    if (!parsed.success) return problem(reply, 422, "Invalid request", "A valid verification challenge is required.");
    const challenge = await store.getAuthChallenge(parsed.data.challengeId);
    if (!challenge || challenge.purpose !== "signup") return problem(reply, 400, "Invalid request", "This verification request is no longer valid.");
    const deliveryLimited = await enforceAuthRate("otp:deliver", challenge.email, 60 * 60, 5, reply);
    if (deliveryLimited) return deliveryLimited;
    const createdAt = now();
    const code = generateOtp();
    const result = await store.rotateAuthChallenge({
      challengeId: challenge.id,
      otpHash: hashOtp(otpKey, "signup", challenge.email, challenge.id, code),
      expiresAt: new Date(createdAt.getTime() + otpExpirySeconds * 1000),
      resendAvailableAt: new Date(createdAt.getTime() + otpResendSeconds * 1000),
      now: createdAt
    });
    if (result.status === "cooldown" || result.status === "locked") {
      const retryAfter = result.retryAfterSeconds ?? otpResendSeconds;
      reply.header("Retry-After", retryAfter);
      return problem(reply, 429, "Too many requests", "Please wait before requesting another code.", { code: "RESEND_COOLDOWN", retryAfterSeconds: retryAfter });
    }
    if (result.status !== "ok" || !result.expiresAt || !result.resendAvailableAt) {
      return problem(reply, 400, "Invalid request", "This verification request is no longer valid.");
    }
    if (result.shouldSend) {
      await sendChallengeEmail({ kind: "signup_code", to: challenge.email, code, expiresMinutes: Math.ceil(otpExpirySeconds / 60) });
    }
    await padAuthResponse(startedAt);
    return reply.code(202).send({
      message: GENERIC_AUTH_MESSAGE,
      challengeId: challenge.id,
      expiresInSeconds: secondsUntil(result.expiresAt, createdAt),
      resendAfterSeconds: secondsUntil(result.resendAvailableAt, createdAt)
    });
  });
}

export function registerPostV1AuthForgotPassword(context: AppContext) {
const { config, store, dependencies, randomUUID, generateOtp, hashOtp, normalizeEmail, z, GENERIC_AUTH_MESSAGE, secondsUntil, problem, app, now, otpKey, otpExpirySeconds, otpResendSeconds, otpMaxAttempts, padAuthResponse, enforceAuthRate, sendChallengeEmail, sameOrigin } = context;
app.post("/v1/auth/forgot-password", async (request, reply) => {
    const startedAt = Date.now();
    if (!sameOrigin(request)) return problem(reply, 403, "Forbidden", "Use the hosted signup page.");
    const parsed = z.object({ email: z.string().trim().email().max(254) }).strict().safeParse(request.body);
    if (!parsed.success) return problem(reply, 422, "Invalid request", "Enter a valid email address.");
    const email = normalizeEmail(parsed.data.email);
    const limited = await enforceAuthRate("forgot:ip", request.ip, 15 * 60, 5, reply);
    if (limited) return limited;
    const accountLimited = await enforceAuthRate("forgot:account", email, 60 * 60, 3, reply);
    if (accountLimited) return accountLimited;
    const deliveryLimited = await enforceAuthRate("otp:deliver", email, 60 * 60, 5, reply);
    if (deliveryLimited) return deliveryLimited;

    const challengeId = randomUUID();
    const code = generateOtp();
    const createdAt = now();
    const result = await store.startPasswordResetChallenge({
      challengeId,
      email,
      otpHash: hashOtp(otpKey, "password_reset", email, challengeId, code),
      expiresAt: new Date(createdAt.getTime() + otpExpirySeconds * 1000),
      resendAvailableAt: new Date(createdAt.getTime() + otpResendSeconds * 1000),
      maxAttempts: otpMaxAttempts,
      now: createdAt
    });
    if (result.shouldSend) {
      await sendChallengeEmail({ kind: "password_reset_code", to: email, code, expiresMinutes: Math.ceil(otpExpirySeconds / 60) });
    }
    await padAuthResponse(startedAt);
    return reply.code(202).send({
      message: GENERIC_AUTH_MESSAGE,
      challengeId: result.challengeId,
      expiresInSeconds: secondsUntil(result.expiresAt, createdAt),
      resendAfterSeconds: secondsUntil(result.resendAvailableAt, createdAt)
    });
  });
}

export function registerPostV1AuthForgotPasswordVerify(context: AppContext) {
const { config, store, dependencies, hashOtp, hashResetToken, isSixDigitCode, newResetToken, z, challengeStatusProblem, problem, app, now, otpKey, resetTokenTtlSeconds, enforceAuthRate, sameOrigin } = context;
app.post("/v1/auth/forgot-password/verify", async (request, reply) => {
    if (!sameOrigin(request)) return problem(reply, 403, "Forbidden", "Use the hosted signup page.");
    const parsed = z.object({ challengeId: z.string().uuid(), code: z.string() }).strict().safeParse(request.body);
    if (!parsed.success || !isSixDigitCode(parsed.data.code)) return problem(reply, 422, "Invalid request", "Enter the six-digit verification code.");
    const limited = await enforceAuthRate("otp:verify:ip", request.ip, 15 * 60, 30, reply);
    if (limited) return limited;
    const challenge = await store.getAuthChallenge(parsed.data.challengeId);
    if (!challenge || challenge.purpose !== "password_reset") return challengeStatusProblem(reply, { status: "invalid", attemptsRemaining: 0 });
    const resetToken = newResetToken();
    const createdAt = now();
    const result = await store.verifyPasswordResetChallenge({
      challengeId: parsed.data.challengeId,
      otpHash: hashOtp(otpKey, "password_reset", challenge.email, parsed.data.challengeId, parsed.data.code),
      resetTokenHash: hashResetToken(resetToken),
      resetTokenExpiresAt: new Date(createdAt.getTime() + resetTokenTtlSeconds * 1000),
      now: createdAt
    });
    if (result.status !== "ok") return challengeStatusProblem(reply, result);
    return {
      message: "Email verified. Choose a new password.",
      token: resetToken,
      resetToken,
      expiresInSeconds: resetTokenTtlSeconds
    };
  });
}

export function registerPostV1AuthForgotPasswordResend(context: AppContext) {
const { config, store, dependencies, generateOtp, hashOtp, z, GENERIC_AUTH_MESSAGE, secondsUntil, problem, app, now, otpKey, otpExpirySeconds, otpResendSeconds, padAuthResponse, enforceAuthRate, sendChallengeEmail, sameOrigin } = context;
app.post("/v1/auth/forgot-password/resend", async (request, reply) => {
    const startedAt = Date.now();
    if (!sameOrigin(request)) return problem(reply, 403, "Forbidden", "Use the hosted signup page.");
    const parsed = z.object({ challengeId: z.string().uuid() }).strict().safeParse(request.body);
    if (!parsed.success) return problem(reply, 422, "Invalid request", "A valid verification challenge is required.");
    const challenge = await store.getAuthChallenge(parsed.data.challengeId);
    if (!challenge || challenge.purpose !== "password_reset") return problem(reply, 400, "Invalid request", "This verification request is no longer valid.");
    const deliveryLimited = await enforceAuthRate("otp:deliver", challenge.email, 60 * 60, 5, reply);
    if (deliveryLimited) return deliveryLimited;
    const createdAt = now();
    const code = generateOtp();
    const result = await store.rotateAuthChallenge({
      challengeId: challenge.id,
      otpHash: hashOtp(otpKey, "password_reset", challenge.email, challenge.id, code),
      expiresAt: new Date(createdAt.getTime() + otpExpirySeconds * 1000),
      resendAvailableAt: new Date(createdAt.getTime() + otpResendSeconds * 1000),
      now: createdAt
    });
    if (result.status === "cooldown" || result.status === "locked") {
      const retryAfter = result.retryAfterSeconds ?? otpResendSeconds;
      reply.header("Retry-After", retryAfter);
      return problem(reply, 429, "Too many requests", "Please wait before requesting another code.", { code: "RESEND_COOLDOWN", retryAfterSeconds: retryAfter });
    }
    if (result.status !== "ok" || !result.expiresAt || !result.resendAvailableAt) {
      return problem(reply, 400, "Invalid request", "This verification request is no longer valid.");
    }
    if (result.shouldSend) {
      await sendChallengeEmail({ kind: "password_reset_code", to: challenge.email, code, expiresMinutes: Math.ceil(otpExpirySeconds / 60) });
    }
    await padAuthResponse(startedAt);
    return reply.code(202).send({
      message: GENERIC_AUTH_MESSAGE,
      challengeId: challenge.id,
      expiresInSeconds: secondsUntil(result.expiresAt, createdAt),
      resendAfterSeconds: secondsUntil(result.resendAvailableAt, createdAt)
    });
  });
}

export function registerPostV1AuthResetPassword(context: AppContext) {
const { config, store, dependencies, hashResetToken, z, hashPassword, problem, app, now, enforceAuthRate, sendChallengeEmail, sameOrigin } = context;
app.post("/v1/auth/reset-password", async (request, reply) => {
    if (!sameOrigin(request)) return problem(reply, 403, "Forbidden", "Use the hosted signup page.");
    const parsed = z.object({
      token: z.string().min(20).max(256),
      password: z.string().min(8).max(256).optional(),
      newPassword: z.string().min(8).max(256).optional(),
      confirmPassword: z.string().max(256).optional()
    }).strict().safeParse(request.body);
    const password = parsed.success ? parsed.data.password ?? parsed.data.newPassword : undefined;
    if (!parsed.success || !password || (parsed.data.confirmPassword !== undefined && parsed.data.confirmPassword !== password)) {
      return problem(reply, 422, "Invalid request", "Use a new password of 8–256 characters and make sure both entries match.");
    }
    const limited = await enforceAuthRate("password:reset:ip", request.ip, 15 * 60, 10, reply);
    if (limited) return limited;
    const changed = await store.resetPasswordWithToken({
      tokenHash: hashResetToken(parsed.data.token),
      passwordHash: await hashPassword(password),
      now: now()
    });
    if (!changed) return problem(reply, 400, "Invalid request", "This password reset link is invalid or has expired.", { code: "RESET_TOKEN_INVALID" });
    await sendChallengeEmail({ kind: "password_changed", to: changed.email });
    return { message: "Your password has been reset. Sign in with your new password." };
  });
}

export function registerPostV1AdminLogout(context: AppContext) {
const { config, store, dependencies, hashSessionToken, problem, app, sameOrigin } = context;
app.post("/v1/admin/logout", async (request, reply) => {
    if (!sameOrigin(request)) return problem(reply, 403, "Forbidden", "Invalid origin.");
    const token = /(?:^|;\s*)contact_admin=([A-Za-z0-9_-]{43})/.exec(request.headers.cookie ?? "")?.[1];
    if (token) await store.deleteAdminSession(hashSessionToken(token));
    reply.header("Set-Cookie", "contact_admin=; HttpOnly; SameSite=Strict; Path=/v1/admin; Max-Age=0");
    return { ok: true };
  });
}

export function registerPostV1AdminLogoutAll(context: AppContext) {
const { store, problem, app, adminFor, sameOrigin } = context;
app.post("/v1/admin/logout-all", async (request, reply) => {
    if (!sameOrigin(request)) return problem(reply, 403, "Forbidden", "Invalid origin.");
    const admin = await adminFor(request);
    if (!admin || admin.id === "service-key") return problem(reply, 401, "Unauthorized", "Sign in required.");
    await store.deleteAdminSessions(admin.id);
    reply.header("Set-Cookie", "contact_admin=; HttpOnly; SameSite=Strict; Path=/v1/admin; Max-Age=0");
    return { ok: true };
  });
}

export function registerGetV1AdminMe(context: AppContext) {
const { config, store, dependencies, problem, app, adminFor } = context;
app.get("/v1/admin/me", async (request, reply) => {
    const admin = await adminFor(request);
    if (!admin) return problem(reply, 401, "Unauthorized", "Sign in required.");
    reply.header("Cache-Control", "no-store");
    const consent = admin.role === "tenant" && admin.id !== "service-key" ? await store.getLatestConsent(admin.id) : null;
    const requiresConsent = admin.role === "tenant" && (!consent || consent.termsVersion !== config.TERMS_VERSION || consent.privacyVersion !== config.PRIVACY_VERSION);
    return {
      email: admin.email,
      role: admin.role,
      tenantId: admin.tenantId,
      requiresConsent,
      termsVersion: config.TERMS_VERSION,
      privacyVersion: config.PRIVACY_VERSION
    };
  });
}

export function registerPostV1AdminConsent(context: AppContext) {
const { config, store, dependencies, z, problem, firstHeader, app, now, adminFor, sameOrigin } = context;
app.post("/v1/admin/consent", async (request, reply) => {
    if (!sameOrigin(request)) return problem(reply, 403, "Forbidden", "Invalid origin.");
    const admin = await adminFor(request);
    if (!admin) return problem(reply, 401, "Unauthorized", "Sign in required.");
    const parsed = z.object({
      accepted: z.literal(true),
      termsVersion: z.string().max(40).optional(),
      privacyVersion: z.string().max(40).optional()
    }).strict().safeParse(request.body);
    if (!parsed.success) {
      return problem(reply, 422, "Consent required", "You must accept the Terms and Conditions and the Privacy Policy to continue.", { code: "CONSENT_REQUIRED" });
    }
    await store.recordConsent({
      adminId: admin.id,
      termsVersion: config.TERMS_VERSION,
      privacyVersion: config.PRIVACY_VERSION,
      ipAddress: request.ip,
      userAgent: firstHeader(request.headers["user-agent"]) ?? null,
      now: now()
    });
    return { ok: true, termsVersion: config.TERMS_VERSION, privacyVersion: config.PRIVACY_VERSION };
  });
}

export function registerPostV1AdminPassword(context: AppContext) {
const { config, store, dependencies, hashPassword, verifyPassword, problem, assertPlainObject, app, passwordLimiter, adminFor, sameOrigin } = context;
app.post("/v1/admin/password", async (request, reply) => {
    if (!sameOrigin(request)) return problem(reply, 403, "Forbidden", "Invalid origin.");
    const actor = await adminFor(request);
    if (!actor || actor.id === "service-key") return problem(reply, 401, "Unauthorized", "Sign in required.");
    if (!passwordLimiter.check(actor.id).allowed) return problem(reply, 429, "Too many attempts", "Try again later.");
    if (!assertPlainObject(request.body) || typeof request.body.currentPassword !== "string" || typeof request.body.newPassword !== "string" ||
      request.body.newPassword.length < 8 || request.body.newPassword.length > 256) {
      return problem(reply, 422, "Invalid request", "Current password and a new password of at least 8 characters are required.");
    }
    const account = await store.getAdminByEmail(actor.email);
    if (!account || !(await verifyPassword(request.body.currentPassword, account.passwordHash))) {
      return problem(reply, 401, "Unauthorized", "Current password is incorrect.");
    }
    await store.updateAdminPassword(actor.id, await hashPassword(request.body.newPassword));
    return { ok: true };
  });
}

export function registerPostV1AdminTenantsTenantidPassword(context: AppContext) {
const { config, store, dependencies, z, hashPassword, problem, app, adminFor, sameOrigin } = context;
app.post<{ Params: { tenantId: string } }>("/v1/admin/tenants/:tenantId/password", async (request, reply) => {
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in required.");
    if (actor.id !== "service-key" && !sameOrigin(request)) return problem(reply, 403, "Forbidden", "Invalid origin.");
    if (actor.role === "tenant") return problem(reply, 403, "Forbidden", "Use the current-password flow for your own account.");
    const parsed = z.object({ email: z.string().trim().email().transform(v => v.toLowerCase()), newPassword: z.string().min(8).max(256) }).safeParse(request.body);
    if (!parsed.success || !z.string().uuid().safeParse(request.params.tenantId).success) return problem(reply, 422, "Invalid request", "Valid tenant, email, and 8–256 character password required.");
    const account = await store.getAdminByEmail(parsed.data.email);
    if (!account || account.role !== "tenant" || account.tenantId !== request.params.tenantId) return problem(reply, 404, "Not found", "Tenant account not found.");
    await store.updateAdminPassword(account.id, await hashPassword(parsed.data.newPassword));
    return { ok: true };
  });
}

export function registerPostV1AdminLogin(context: AppContext) {
const { config, store, dependencies, checkLogin, hashSessionToken, newSessionToken, hashPassword, verifyPassword, constantTimeEqual, problem, assertPlainObject, app, now, authTrafficLimiter, dummyPasswordHash, sameOrigin } = context;
app.post("/v1/admin/login", async (request, reply) => {
    if (!sameOrigin(request)) return problem(reply, 403, "Forbidden", "Use the hosted admin page.");
    const limit = authTrafficLimiter.check(request.ip);
    if (!limit.allowed) return problem(reply, 429, "Too many attempts", "Try again later.");
    if (!assertPlainObject(request.body) || Object.keys(request.body).some((key) => !["email", "password", "portal", "rememberMe"].includes(key)) ||
      typeof request.body.email !== "string" || typeof request.body.password !== "string" ||
      ![undefined, "admin", "tenant"].includes(request.body.portal as string | undefined) ||
      ![undefined, true, false].includes(request.body.rememberMe as boolean | undefined)) return problem(reply, 400, "Invalid request", "Email and password are required.");
    const email = request.body.email.trim().toLowerCase();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !request.body.password || request.body.password.length > 256) return problem(reply, 400, "Invalid request", "Invalid credentials.");
    const portal = request.body.portal;
    const password = request.body.password;
    const seedEmail = config.SEED_ADMIN_EMAIL?.trim().toLowerCase();
    const seedPassword = config.SEED_ADMIN_PASSWORD;
    const isSeedAdmin = !!seedEmail && !!seedPassword && constantTimeEqual(email, seedEmail) && constantTimeEqual(password, seedPassword);
    let admin = await store.getAdminByEmail(email);
    if (isSeedAdmin && !admin) {
      await store.createAdmin(email, await hashPassword(password), "sudo", null);
      admin = await store.getAdminByEmail(email);
    }
    const result = await store.withLoginState(hashSessionToken(email), (state) => checkLogin(state, async () => {
      const matches = isSeedAdmin || await verifyPassword(password, admin?.passwordHash ?? await dummyPasswordHash);
      const isStaff = admin?.role === "sudo" || admin?.role === "super";
      return !!admin && matches && !(portal === "admin" && !isStaff) && !(portal === "tenant" && isStaff);
    }));
    if (result.retryAfterSeconds > 0) {
      reply.header("Retry-After", result.retryAfterSeconds);
      return problem(reply, 429, "Sign-in temporarily locked", "Too many failed sign-in attempts. Please wait before trying again.", {
        code: "LOGIN_LOCKED", retryAfterSeconds: result.retryAfterSeconds,
        lockedUntil: new Date(Date.now() + result.retryAfterSeconds * 1000).toISOString()
      });
    }
    if (!result.allowed || !admin) return problem(reply, 401, "Unauthorized", "Invalid email or password.");
    const token = newSessionToken();
    const rememberMe = request.body.rememberMe === true;
    const sessionSeconds = rememberMe ? 30 * 24 * 60 * 60 : 8 * 60 * 60;
    await store.createAdminSession(admin.id, hashSessionToken(token), new Date(Date.now() + sessionSeconds * 1000));
    const secure = new URL(config.PUBLIC_BASE_URL).protocol === "https:" ? "; Secure" : "";
    reply.header("Set-Cookie", `contact_admin=${token}; HttpOnly; SameSite=Strict; Path=/v1/admin; Max-Age=${sessionSeconds}${secure}`);
    reply.header("Cache-Control", "no-store");
    const consent = admin.role === "tenant" ? await store.getLatestConsent(admin.id) : null;
    const requiresConsent = admin.role === "tenant" && (!consent || consent.termsVersion !== config.TERMS_VERSION || consent.privacyVersion !== config.PRIVACY_VERSION);
    return { email: admin.email, role: admin.role, requiresConsent, termsVersion: config.TERMS_VERSION, privacyVersion: config.PRIVACY_VERSION };
  });
}
