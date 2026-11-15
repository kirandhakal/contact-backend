import { siteContactSchema, validateDestinations } from "../integrations/integration.schema.js";
import { randomUUID } from "node:crypto";
import multipart from "@fastify/multipart";
import { buildObjectKey, deleteFile, downloadFile, uploadFile } from "./storage.service.js";
import { validateUploadedFile } from "./media.schema.js";
import {
  extractMediaAttachments,
  formHasMediaFields,
  mediaFieldsFromSchema,
  MediaReferenceError,
  mediaTypeAllowed,
  mediaUploadPolicy,
  normalizeUploadConfig,
  uploadResponse
} from "./media.service.js";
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
export function registerPostV1AdminFormsPublickeyUpload(context: AppContext) {
const { config, store, dependencies, multipart, buildObjectKey, deleteFile, uploadFile, validateUploadedFile, formHasMediaFields, mediaTypeAllowed, mediaUploadPolicy, uploadResponse, hashIp, problem, maxFileSizeBytes, uploadBodyLimit, app, now, limiter, adminFor, sameOrigin } = context;
async function processMediaUpload(
    request: FastifyRequest,
    reply: FastifyReply,
    context: { route: "admin" | "public"; form: { id: string; tenantId: string; publicKey: string; schema: JsonObject; uploadConfig: import("../../common/types/index.js").UploadConfig } }
  ) {
    const { form } = context;
    const policy = mediaUploadPolicy(form, maxFileSizeBytes);
    request.log.info({
      event: "upload_received",
      route: context.route,
      publicKey: form.publicKey,
      contentLength: request.headers["content-length"],
      maxFileSizeBytes: policy.maxSizeBytes
    }, "Upload request received");

    if (!formHasMediaFields(form) || !policy.enabled) {
      return problem(reply, 403, "Uploads disabled", "This form does not allow file uploads.");
    }

    const ipHash = hashIp(request.ip, config.DATA_ENCRYPTION_KEY);
    const limited = limiter.check(`upload:${form.id}:${ipHash}`);
    if (!limited.allowed) {
      reply.header("Retry-After", limited.retryAfterSeconds);
      return problem(reply, 429, "Too many uploads", "Please wait before uploading another file.");
    }

    let data: Awaited<ReturnType<typeof request.file>>;
    try {
      data = await request.file();
    } catch (error) {
      const err = error as FastifyError;
      if (err.statusCode === 413 || err.code === "FST_REQ_FILE_TOO_LARGE" || err.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
        throw error;
      }
      request.log.warn({ event: "upload_validation_failed", reason: "malformed_multipart", route: context.route }, "Malformed multipart upload");
      return problem(reply, 400, "Bad request", "Malformed multipart upload.");
    }

    if (!data) {
      request.log.warn({ event: "upload_validation_failed", reason: "missing_file", route: context.route }, "Upload missing file part");
      return problem(reply, 400, "Bad request", "No file uploaded.");
    }

    let buffer: Buffer;
    try {
      buffer = await data.toBuffer();
    } catch (error) {
      const err = error as FastifyError;
      if (err.statusCode === 413 || err.code === "FST_REQ_FILE_TOO_LARGE") {
        throw error;
      }
      request.log.warn({ event: "upload_validation_failed", reason: "read_failed", route: context.route }, "Failed to read uploaded file");
      return problem(reply, 400, "Bad request", "Unable to read uploaded file.");
    }

    if (data.file.truncated) {
      request.log.warn({
        event: "upload_validation_failed",
        reason: "multipart_file_limit",
        route: context.route,
        mimetype: data.mimetype,
        size: buffer.length
      }, "Multipart file exceeded configured limit");
      return problem(reply, 413, "Payload too large", "Uploaded file exceeds the configured maximum size.", {
        code: "FILE_TOO_LARGE"
      });
    }

    const validated = validateUploadedFile({
      filename: data.filename,
      mimetype: data.mimetype,
      buffer,
      maxFileSizeBytes: policy.maxSizeBytes
    });
    if (!validated.ok) {
      request.log.warn({
        event: "upload_validation_failed",
        reason: validated.code,
        route: context.route,
        mimetype: data.mimetype,
        size: buffer.length
      }, "Upload validation failed");
      return problem(reply, validated.status, validated.title, validated.detail, { code: validated.code });
    }

    if (!mediaTypeAllowed(validated.filename, validated.mime, policy.allowedTypes)) {
      return problem(reply, 400, "Unsupported file type", "This form does not accept that file type.", { code: "UNSUPPORTED_FILE_TYPE" });
    }

    const storageBytes = await store.getTenantStorageBytes(form.tenantId);
    const quotaBytes = (config.MAX_TENANT_STORAGE_MB ?? 1024) * 1024 * 1024;
    if (storageBytes + buffer.length > quotaBytes) {
      return problem(reply, 413, "Storage quota reached", "This workspace has reached its media storage allowance.", { code: "STORAGE_QUOTA_EXCEEDED" });
    }

    const objectKey = buildObjectKey(form.tenantId, form.id, validated.filename);
    request.log.info({
      event: "oci_upload_started",
      route: context.route,
      publicKey: form.publicKey,
      mimetype: validated.mime,
      size: buffer.length
    }, "OCI upload started");

    let stored: { objectKey: string; url: string };
    try {
      stored = await uploadFile(buffer, objectKey, validated.mime);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unknown";
      request.log.error({
        event: "oci_upload_failed",
        route: context.route,
        publicKey: form.publicKey,
        mimetype: validated.mime,
        size: buffer.length,
        reason: reason.slice(0, 200)
      }, "OCI upload failed");
      return problem(reply, 502, "Upload failed", "Object storage could not store the file. Please try again shortly.", {
        code: "OCI_UPLOAD_FAILED"
      });
    }

    const expiresAt = new Date(Date.now() + config.UPLOAD_PENDING_TTL_SECONDS * 1000);
    try {
      const upload = await store.createUpload({
        tenantId: form.tenantId,
        formId: form.id,
        objectKey: stored.objectKey,
        url: stored.url,
        originalFilename: validated.filename,
        mimeType: validated.mime,
        sizeBytes: buffer.length,
        expiresAt
      });
      request.log.info({
        event: "oci_upload_completed",
        route: context.route,
        publicKey: form.publicKey,
        uploadId: upload.id,
        mimetype: validated.mime,
        size: buffer.length
      }, "OCI upload completed");
      return uploadResponse({ id: upload.id, url: upload.url, filename: validated.filename, mimetype: validated.mime, size: buffer.length, expiresAt });
    } catch (error) {
      void deleteFile(stored.objectKey).catch(() => undefined);
      try {
        await store.enqueueUploadDeletion(stored.objectKey);
      } catch (queueError) {
        request.log.error({
          event: "upload_deletion_enqueue_failed",
          route: context.route,
          publicKey: form.publicKey,
          reason: queueError instanceof Error ? queueError.message.slice(0, 200) : "unknown"
        }, "Failed to enqueue deletion for an orphaned upload");
      }
      request.log.error({ event: "upload_record_failed", route: context.route, publicKey: form.publicKey, reason: error instanceof Error ? error.message : "unknown" }, "Failed to persist upload record");
      return problem(reply, 500, "Upload failed", "The uploaded file could not be recorded. Please try again shortly.", { code: "UPLOAD_RECORD_FAILED" });
    }
  }
app.post<{ Params: { publicKey: string } }>("/v1/admin/forms/:publicKey/upload", { bodyLimit: uploadBodyLimit }, async (request, reply) => {
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in required.");
    if (!sameOrigin(request) && actor.id !== "service-key") return problem(reply, 403, "Forbidden", "Invalid origin.");
    const form = await store.getForm(request.params.publicKey);
    if (!form || (actor.role === "tenant" && actor.tenantId !== form.tenantId)) return problem(reply, 404, "Not found", "Form not found.");
    return processMediaUpload(request, reply, { route: "admin", form });
  });
}

export function registerGetV1AdminUploadsUploadidContent(context: AppContext) {
const { config, store, dependencies, downloadFile, z, problem, app, adminFor } = context;
app.get<{ Params: { uploadId: string } }>("/v1/admin/uploads/:uploadId/content", async (request, reply) => {
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in required.");
    if (!z.string().uuid().safeParse(request.params.uploadId).success) return problem(reply, 404, "Not found", "Upload not found.");
    const upload = await store.getUpload(request.params.uploadId);
    if (!upload || (actor.role === "tenant" && actor.tenantId !== upload.tenantId)) return problem(reply, 404, "Not found", "Upload not found.");
    try {
      const file = await downloadFile(upload.objectKey);
      reply.header("Content-Type", file.contentType || upload.mimeType);
      reply.header("Content-Disposition", `inline; filename="${upload.originalFilename.replace(/["\\\\]/g, "_")}"`);
      reply.header("Cache-Control", "private, max-age=300");
      reply.header("X-Content-Type-Options", "nosniff");
      return reply.send(file.body);
    } catch {
      return problem(reply, 502, "Unavailable", "The file could not be retrieved from object storage.");
    }
  });
}

export function registerGetV1AdminUploadsUploadid(context: AppContext) {
const { config, store, dependencies, uploadResponse, problem, app, adminFor } = context;
app.get<{ Params: { uploadId: string } }>("/v1/admin/uploads/:uploadId", async (request, reply) => {
    const actor = await adminFor(request);
    if (!actor) return problem(reply, 401, "Unauthorized", "Sign in required.");
    const upload = await store.getUpload(request.params.uploadId);
    if (!upload || (actor.role === "tenant" && actor.tenantId !== upload.tenantId)) return problem(reply, 404, "Not found", "Upload not found.");
    return uploadResponse({ id: upload.id, url: upload.url, filename: upload.originalFilename, mimetype: upload.mimeType, size: upload.sizeBytes, expiresAt: new Date(upload.expiresAt) });
  });
}

export function registerPostV1FormsPublickeyUpload(context: AppContext) {
const { config, store, dependencies, multipart, buildObjectKey, deleteFile, uploadFile, validateUploadedFile, formHasMediaFields, mediaTypeAllowed, mediaUploadPolicy, uploadResponse, applyCors, hashIp, problem, maxFileSizeBytes, uploadBodyLimit, app, now, limiter, allowsOrigin } = context;
async function processMediaUpload(
    request: FastifyRequest,
    reply: FastifyReply,
    context: { route: "admin" | "public"; form: { id: string; tenantId: string; publicKey: string; schema: JsonObject; uploadConfig: import("../../common/types/index.js").UploadConfig } }
  ) {
    const { form } = context;
    const policy = mediaUploadPolicy(form, maxFileSizeBytes);
    request.log.info({
      event: "upload_received",
      route: context.route,
      publicKey: form.publicKey,
      contentLength: request.headers["content-length"],
      maxFileSizeBytes: policy.maxSizeBytes
    }, "Upload request received");

    if (!formHasMediaFields(form) || !policy.enabled) {
      return problem(reply, 403, "Uploads disabled", "This form does not allow file uploads.");
    }

    const ipHash = hashIp(request.ip, config.DATA_ENCRYPTION_KEY);
    const limited = limiter.check(`upload:${form.id}:${ipHash}`);
    if (!limited.allowed) {
      reply.header("Retry-After", limited.retryAfterSeconds);
      return problem(reply, 429, "Too many uploads", "Please wait before uploading another file.");
    }

    let data: Awaited<ReturnType<typeof request.file>>;
    try {
      data = await request.file();
    } catch (error) {
      const err = error as FastifyError;
      if (err.statusCode === 413 || err.code === "FST_REQ_FILE_TOO_LARGE" || err.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
        throw error;
      }
      request.log.warn({ event: "upload_validation_failed", reason: "malformed_multipart", route: context.route }, "Malformed multipart upload");
      return problem(reply, 400, "Bad request", "Malformed multipart upload.");
    }

    if (!data) {
      request.log.warn({ event: "upload_validation_failed", reason: "missing_file", route: context.route }, "Upload missing file part");
      return problem(reply, 400, "Bad request", "No file uploaded.");
    }

    let buffer: Buffer;
    try {
      buffer = await data.toBuffer();
    } catch (error) {
      const err = error as FastifyError;
      if (err.statusCode === 413 || err.code === "FST_REQ_FILE_TOO_LARGE") {
        throw error;
      }
      request.log.warn({ event: "upload_validation_failed", reason: "read_failed", route: context.route }, "Failed to read uploaded file");
      return problem(reply, 400, "Bad request", "Unable to read uploaded file.");
    }

    if (data.file.truncated) {
      request.log.warn({
        event: "upload_validation_failed",
        reason: "multipart_file_limit",
        route: context.route,
        mimetype: data.mimetype,
        size: buffer.length
      }, "Multipart file exceeded configured limit");
      return problem(reply, 413, "Payload too large", "Uploaded file exceeds the configured maximum size.", {
        code: "FILE_TOO_LARGE"
      });
    }

    const validated = validateUploadedFile({
      filename: data.filename,
      mimetype: data.mimetype,
      buffer,
      maxFileSizeBytes: policy.maxSizeBytes
    });
    if (!validated.ok) {
      request.log.warn({
        event: "upload_validation_failed",
        reason: validated.code,
        route: context.route,
        mimetype: data.mimetype,
        size: buffer.length
      }, "Upload validation failed");
      return problem(reply, validated.status, validated.title, validated.detail, { code: validated.code });
    }

    if (!mediaTypeAllowed(validated.filename, validated.mime, policy.allowedTypes)) {
      return problem(reply, 400, "Unsupported file type", "This form does not accept that file type.", { code: "UNSUPPORTED_FILE_TYPE" });
    }

    const storageBytes = await store.getTenantStorageBytes(form.tenantId);
    const quotaBytes = (config.MAX_TENANT_STORAGE_MB ?? 1024) * 1024 * 1024;
    if (storageBytes + buffer.length > quotaBytes) {
      return problem(reply, 413, "Storage quota reached", "This workspace has reached its media storage allowance.", { code: "STORAGE_QUOTA_EXCEEDED" });
    }

    const objectKey = buildObjectKey(form.tenantId, form.id, validated.filename);
    request.log.info({
      event: "oci_upload_started",
      route: context.route,
      publicKey: form.publicKey,
      mimetype: validated.mime,
      size: buffer.length
    }, "OCI upload started");

    let stored: { objectKey: string; url: string };
    try {
      stored = await uploadFile(buffer, objectKey, validated.mime);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unknown";
      request.log.error({
        event: "oci_upload_failed",
        route: context.route,
        publicKey: form.publicKey,
        mimetype: validated.mime,
        size: buffer.length,
        reason: reason.slice(0, 200)
      }, "OCI upload failed");
      return problem(reply, 502, "Upload failed", "Object storage could not store the file. Please try again shortly.", {
        code: "OCI_UPLOAD_FAILED"
      });
    }

    const expiresAt = new Date(Date.now() + config.UPLOAD_PENDING_TTL_SECONDS * 1000);
    try {
      const upload = await store.createUpload({
        tenantId: form.tenantId,
        formId: form.id,
        objectKey: stored.objectKey,
        url: stored.url,
        originalFilename: validated.filename,
        mimeType: validated.mime,
        sizeBytes: buffer.length,
        expiresAt
      });
      request.log.info({
        event: "oci_upload_completed",
        route: context.route,
        publicKey: form.publicKey,
        uploadId: upload.id,
        mimetype: validated.mime,
        size: buffer.length
      }, "OCI upload completed");
      return uploadResponse({ id: upload.id, url: upload.url, filename: validated.filename, mimetype: validated.mime, size: buffer.length, expiresAt });
    } catch (error) {
      void deleteFile(stored.objectKey).catch(() => undefined);
      try {
        await store.enqueueUploadDeletion(stored.objectKey);
      } catch (queueError) {
        request.log.error({
          event: "upload_deletion_enqueue_failed",
          route: context.route,
          publicKey: form.publicKey,
          reason: queueError instanceof Error ? queueError.message.slice(0, 200) : "unknown"
        }, "Failed to enqueue deletion for an orphaned upload");
      }
      request.log.error({ event: "upload_record_failed", route: context.route, publicKey: form.publicKey, reason: error instanceof Error ? error.message : "unknown" }, "Failed to persist upload record");
      return problem(reply, 500, "Upload failed", "The uploaded file could not be recorded. Please try again shortly.", { code: "UPLOAD_RECORD_FAILED" });
    }
  }
app.post<{ Params: { publicKey: string } }>("/v1/forms/:publicKey/upload", { bodyLimit: uploadBodyLimit }, async (request, reply) => {
    const form = await store.getActiveForm(request.params.publicKey);
    if (!form) return problem(reply, 404, "Not found", "Form not found or disabled.");
    if (!allowsOrigin(request.headers.origin, form.allowedOrigins)) {
      return problem(reply, 403, "Forbidden", "Origin is not allowed for this form.");
    }
    applyCors(reply, request.headers.origin);
    return processMediaUpload(request, reply, { route: "public", form });
  });
}
