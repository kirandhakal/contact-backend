import { randomUUID } from "node:crypto";
import { publicDeliveryError } from "../errors/delivery-errors.js";
import { otpMatches } from "../../modules/auth/auth-otp.service.js";
import pg from "pg";
import { encryptDestination, decryptDestination } from "../../modules/integrations/integration.schema.js";
import { formSlug, tenantSlug } from "../utils/tenant-name.js";
import type { ListQuery, PageResult } from "../../modules/management/management.schema.js";
import { payloadConditions, type ReplyFilters } from "../../modules/management/management.schema.js";
import { z } from "zod";
import type {
  CreateFormInput,
  AdminRole,
  DestinationInput,
  DestinationRecord,
  FormSummary,
  FormRecord,
  JsonObject,
  OutboxJob,
  Store,
  SubmissionRecord,
  SubmissionResult,
  SubmissionStatus,
  TenantLimits,
  TenantSummary,
  TenantUsage,
  StartSignupChallengeInput,
  StartPasswordResetChallengeInput,
  AuthChallenge,
  AuthChallengeResult,
  RotateAuthChallengeResult,
  VerifyAuthChallengeResult,
  CreateUploadInput,
  MediaAttachmentInput,
  UploadDeletionJob,
  UploadRecord
} from "../types/index.js";
import { MediaReferenceError, normalizeUploadConfig } from "../../modules/media/media.service.js";

const { Pool } = pg;

function mapForm(row: pg.QueryResultRow): FormRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    publicKey: row.public_key,
    name: row.name,
    status: row.status,
    allowedOrigins: row.allowed_origins,
    successMessage: row.success_message,
    honeypotField: row.honeypot_field,
    version: Number(row.version),
    schema: row.schema,
    maxDailySubmissions: row.max_daily_submissions,
    maxTotalSubmissions: row.max_total_submissions,
    uploadConfig: normalizeUploadConfig(row.upload_config)
  };
}

function mapUpload(row: pg.QueryResultRow): UploadRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    formId: row.form_id,
    objectKey: row.object_key,
    url: row.url,
    originalFilename: row.original_filename,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    status: row.status,
    submissionId: row.submission_id ?? undefined,
    fieldKey: row.field_key ?? undefined,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    expiresAt: row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at)
  };
}

function mapSubmission(row: pg.QueryResultRow): SubmissionRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    formId: row.form_id,
    formVersion: Number(row.form_version),
    payload: row.payload,
    status: row.status,
    sourceOrigin: row.source_origin ?? undefined,
    sourceIpHash: row.source_ip_hash,
    idempotencyKey: row.idempotency_key ?? undefined,
    expiresAt: row.expires_at instanceof Date ? row.expires_at.toISOString() : row.expires_at,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
  };
}

function mapDestination(row: pg.QueryResultRow, key: string): DestinationRecord {
  return {
    id: row.destination_id ?? row.id,
    formId: row.destination_form_id ?? row.form_id,
    kind: row.kind,
    ...decryptDestination(row.config, row.secret, key),
    active: row.active
  };
}

export class PostgresStore implements Store {
  async saveSiteContact(input: { name: string; email: string; message: string }, key: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const inserted = await client.query(`INSERT INTO site_contact_messages(name,email,message,idempotency_key)
        VALUES ($1,$2,$3,$4) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`, [input.name, input.email, input.message, key]);
      if (inserted.rowCount) {
        const destinations = await client.query("SELECT * FROM site_contact_destinations WHERE active=true ORDER BY id");
        for (const row of destinations.rows) {
          const destination = mapDestination({ ...row, form_id: "site-contact" }, this.encryptionKey);
          if (destination.config.deliveryMode === "manual") continue;
          await client.query("INSERT INTO site_contact_outbox_jobs(message_id,destination_id) VALUES($1,$2)", [inserted.rows[0].id, row.id]);
        }
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async listSiteContacts(page: number, limit: number) {
    const { rows } = await this.pool.query(`SELECT id,name,email,message,created_at AS "createdAt"
      FROM site_contact_messages ORDER BY created_at DESC,id DESC LIMIT $1 OFFSET $2`, [limit, (page - 1) * limit]);
    const count = await this.pool.query("SELECT count(*) FROM site_contact_messages");
    return { messages: rows.map(row => ({ id: row.id as string, name: row.name as string, email: row.email as string, message: row.message as string, createdAt: new Date(row.createdAt).toISOString() })), total: Number(count.rows[0].count) };
  }
  async deleteSiteContact(id: string) {
    return (await this.pool.query("DELETE FROM site_contact_messages WHERE id=$1", [id])).rowCount === 1;
  }

  async getSiteContactDestinations(): Promise<DestinationRecord[]> {
    const result = await this.pool.query("SELECT * FROM site_contact_destinations WHERE active=true ORDER BY id");
    return result.rows.map(row => mapDestination({ ...row, form_id: "site-contact" }, this.encryptionKey));
  }

  async updateSiteContactDestinations(destinations: DestinationInput[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE site_contact_destinations SET active=false WHERE active=true");
      for (const destination of destinations) {
        await client.query("INSERT INTO site_contact_destinations(kind,config,secret,active) VALUES($1,$2,NULL,true)",
          [destination.kind, encryptDestination(destination, this.encryptionKey)]);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async claimSiteContactJobs(limit: number, workerId = `worker-${randomUUID()}`, leaseSeconds = 60): Promise<OutboxJob[]> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `WITH claimed AS (
          SELECT j.id,j.attempts,m.id AS message_id,m.name,m.email,m.message,m.created_at,
            d.id AS destination_id,d.kind,d.config,d.secret,d.active
          FROM site_contact_outbox_jobs j
          JOIN site_contact_messages m ON m.id=j.message_id
          JOIN site_contact_destinations d ON d.id=j.destination_id
          WHERE (
            j.status IN ('pending','failed') AND j.available_at <= now()
          ) OR (
            j.status = 'processing' AND (
              (j.lease_expires_at IS NOT NULL AND j.lease_expires_at < now())
              OR (j.lease_expires_at IS NULL AND j.updated_at < now() - ($3 || ' seconds')::interval)
            )
          )
          ORDER BY j.available_at ASC LIMIT $1 FOR UPDATE OF j SKIP LOCKED
        )
        UPDATE site_contact_outbox_jobs j
        SET status='processing',locked_by=$2,lease_id=gen_random_uuid(),
            lease_expires_at=now()+($3 || ' seconds')::interval,updated_at=now()
        FROM claimed WHERE j.id=claimed.id
        RETURNING j.id,claimed.attempts,claimed.message_id,claimed.name,claimed.email,claimed.message,claimed.created_at,
          claimed.destination_id,claimed.kind,claimed.config,claimed.secret,claimed.active,j.lease_id`,
        [limit, workerId, leaseSeconds]
      );
      const jobs = result.rows.map((row) => {
        const createdAt = row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at);
        return {
          id: row.id,
          attempts: Number(row.attempts),
          leaseId: row.lease_id as string,
          submission: {
            id: row.message_id,
            tenantId: "",
            formId: "site-contact",
            formVersion: 1,
            payload: { name: row.name, email: row.email, message: row.message },
            status: "accepted" as const,
            sourceIpHash: "",
            expiresAt: createdAt,
            createdAt
          },
          form: { id: "site-contact", name: "Website contact" },
          destination: mapDestination({ ...row, form_id: "site-contact" }, this.encryptionKey)
        };
      });
      await client.query("COMMIT");
      return jobs;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async markSiteContactJobDelivered(id: string, leaseId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE site_contact_outbox_jobs
       SET status='delivered',locked_by=NULL,lease_id=NULL,lease_expires_at=NULL,updated_at=now()
       WHERE id=$1 AND lease_id=$2 AND status='processing'`,
      [id, leaseId]
    );
    return (result.rowCount ?? 0) === 1;
  }

  async markSiteContactJobFailed(id: string, attempts: number, error: string, leaseId: string): Promise<boolean> {
    const dead = attempts >= 8;
    const delaySeconds = Math.min(3600, 10 * 2 ** Math.max(0, attempts - 1));
    const result = await this.pool.query(
      `UPDATE site_contact_outbox_jobs
       SET status=$2,attempts=$3,available_at=now()+($4 || ' seconds')::interval,last_error=$5,
           locked_by=NULL,lease_id=NULL,lease_expires_at=NULL,updated_at=now()
       WHERE id=$1 AND lease_id=$6 AND status='processing'`,
      [id, dead ? "dead" : "failed", attempts, delaySeconds, error.slice(0, 1000), leaseId]
    );
    return (result.rowCount ?? 0) === 1;
  }

  async renewSiteContactJobLease(id: string, leaseId: string, leaseSeconds: number): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE site_contact_outbox_jobs
       SET lease_expires_at=now()+($3 || ' seconds')::interval,updated_at=now()
       WHERE id=$1 AND lease_id=$2 AND status='processing'`,
      [id, leaseId, leaseSeconds]
    );
    return (result.rowCount ?? 0) === 1;
  }

  async siteContactDeliveryStatus(messageId: string): Promise<JsonObject[]> {
    const result = await this.pool.query(`SELECT j.id,d.kind,j.status,j.attempts,j.last_error
      FROM site_contact_outbox_jobs j JOIN site_contact_destinations d ON d.id=j.destination_id
      WHERE j.message_id=$1 ORDER BY j.created_at`, [messageId]);
    return result.rows.map(({ last_error, ...row }) => ({ ...row, error: row.status === "delivered" ? null : publicDeliveryError(last_error) }));
  }

  async withLoginState<T>(key: string, action: (state: import("../../modules/auth/login-lockout.service.js").LoginState) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("INSERT INTO login_lockouts(account_key) VALUES ($1) ON CONFLICT DO NOTHING", [key]);
      const { rows } = await client.query("SELECT * FROM login_lockouts WHERE account_key = $1 FOR UPDATE", [key]);
      const state = { failures: rows[0].failures, level: rows[0].level, lockedUntil: Number(rows[0].locked_until) };
      const result = await action(state);
      await client.query("UPDATE login_lockouts SET failures=$2, level=$3, locked_until=$4 WHERE account_key=$1", [key, state.failures, state.level, state.lockedUntil]);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  private readonly pool: pg.Pool;

  constructor(databaseUrl: string, private readonly encryptionKey = process.env.DATA_ENCRYPTION_KEY ?? "") {
    this.pool = new Pool({ connectionString: databaseUrl });
  }

  async ready(): Promise<boolean> {
    try {
      await this.pool.query("select 1");
      return true;
    } catch {
      return false;
    }
  }

  async createSiteAccount(tenantName: string, email: string, passwordHash: string, limits?: Partial<TenantLimits>): Promise<{ tenantId: string }> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const tenant = await client.query("insert into tenants(name) values($1) returning id", [tenantSlug(tenantName)]);
      if (limits) {
        await client.query(
          `update tenants set max_forms=coalesce($2,max_forms), max_origins_per_form=coalesce($3,max_origins_per_form),
            max_daily_submissions=coalesce($4,max_daily_submissions), max_total_submissions=coalesce($5,max_total_submissions) where id=$1`,
          [tenant.rows[0].id, limits.maxForms, limits.maxOriginsPerForm, limits.maxDailySubmissions, limits.maxTotalSubmissions]
        );
      }
      await client.query(
        "insert into admin_users(email, password_hash, role, tenant_id) values($1, $2, 'tenant', $3)",
        [email, passwordHash, tenant.rows[0].id]
      );
      await client.query("commit");
      return { tenantId: tenant.rows[0].id as string };
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }
  async checkAuthRateLimit(key: string, windowSeconds: number, max: number, now: Date) {
    const expiresAt = new Date(now.getTime() + windowSeconds * 1000);
    const result = await this.pool.query(
      `insert into auth_rate_limits(key, window_started_at, count, expires_at)
       values($1, $2, 1, $3)
       on conflict (key) do update set
         count = case when auth_rate_limits.expires_at <= $2 then 1 else auth_rate_limits.count + 1 end,
         window_started_at = case when auth_rate_limits.expires_at <= $2 then $2 else auth_rate_limits.window_started_at end,
         expires_at = case when auth_rate_limits.expires_at <= $2 then $3 else auth_rate_limits.expires_at end
       returning count, expires_at`,
      [key, now, expiresAt]
    );
    const row = result.rows[0];
    const allowed = Number(row.count) <= max;
    return {
      allowed,
      retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((new Date(row.expires_at).getTime() - now.getTime()) / 1000))
    };
  }

  async startSignupChallenge(input: StartSignupChallengeInput): Promise<AuthChallengeResult> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [`signup:${input.email}`]);
      const active = await client.query(
        `select * from auth_challenges
         where email=$1 and purpose='signup' and consumed_at is null and expires_at > $2
         order by created_at desc limit 1 for update`,
        [input.email, input.now]
      );
      if (active.rowCount && new Date(active.rows[0].resend_available_at) > input.now) {
        const row = active.rows[0];
        const eligible = Boolean(row.pending_signup_id) && !(await client.query("select 1 from admin_users where email=$1", [input.email])).rowCount;
        await client.query("commit");
        return { challengeId: row.id, expiresAt: new Date(row.expires_at), resendAvailableAt: new Date(row.resend_available_at), shouldSend: false, eligible };
      }

      await client.query("update auth_challenges set consumed_at=$2 where email=$1 and purpose='signup' and consumed_at is null", [input.email, input.now]);
      const existing = await client.query("select id from admin_users where email=$1", [input.email]);
      if (existing.rowCount) {
        await client.query(
          `with challenge as (insert into auth_challenges(id,purpose,email,expires_at,resend_available_at,max_attempts)
           values($1,'signup',$2,$4,$5,$6) returning id)
         insert into auth_otps(challenge_id,otp_hash) select id,$3 from challenge`,
          [input.challengeId, input.email, input.otpHash, input.expiresAt, input.resendAvailableAt, input.maxAttempts]
        );
        await client.query("commit");
        return { challengeId: input.challengeId, expiresAt: input.expiresAt, resendAvailableAt: input.resendAvailableAt, shouldSend: false, eligible: false };
      }

      const pending = await client.query("select id, expires_at from pending_signups where email=$1 for update", [input.email]);
      let pendingId: string;
      if (!pending.rowCount) {
        const inserted = await client.query(
          `insert into pending_signups(email,workspace_name,password_hash,phone,expires_at,terms_version,privacy_version,accepted_ip,accepted_user_agent,accepted_at)
           values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
          [input.email, input.workspaceName, input.passwordHash, input.phone ?? null, new Date(input.now.getTime() + 24 * 60 * 60 * 1000),
           input.termsVersion, input.privacyVersion, input.acceptedIp ?? null, input.acceptedUserAgent ?? null, input.now]
        );
        pendingId = inserted.rows[0].id;
      } else {
        await client.query(
          `update pending_signups set workspace_name=$2,password_hash=$3,phone=$4,expires_at=$5,created_at=$6,
             terms_version=$7,privacy_version=$8,accepted_ip=$9,accepted_user_agent=$10,accepted_at=$11 where id=$1`,
          [pending.rows[0].id, input.workspaceName, input.passwordHash, input.phone ?? null, new Date(input.now.getTime() + 24 * 60 * 60 * 1000), input.now,
           input.termsVersion, input.privacyVersion, input.acceptedIp ?? null, input.acceptedUserAgent ?? null, input.now]
        );
        pendingId = pending.rows[0].id;
      }

      await client.query(
        `with challenge as (insert into auth_challenges(id,purpose,email,pending_signup_id,expires_at,resend_available_at,max_attempts)
         values($1,'signup',$2,$3,$5,$6,$7) returning id)
         insert into auth_otps(challenge_id,otp_hash) select id,$4 from challenge`,
        [input.challengeId, input.email, pendingId, input.otpHash, input.expiresAt, input.resendAvailableAt, input.maxAttempts]
      );
      await client.query("commit");
      return { challengeId: input.challengeId, expiresAt: input.expiresAt, resendAvailableAt: input.resendAvailableAt, shouldSend: true, eligible: true };
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally { client.release(); }
  }

  async startPasswordResetChallenge(input: StartPasswordResetChallengeInput): Promise<AuthChallengeResult> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [`password_reset:${input.email}`]);
      const active = await client.query(
        `select * from auth_challenges
         where email=$1 and purpose='password_reset' and consumed_at is null and expires_at > $2
         order by created_at desc limit 1 for update`,
        [input.email, input.now]
      );
      if (active.rowCount && new Date(active.rows[0].resend_available_at) > input.now) {
        const row = active.rows[0];
        await client.query("commit");
        return { challengeId: row.id, expiresAt: new Date(row.expires_at), resendAvailableAt: new Date(row.resend_available_at), shouldSend: false, eligible: Boolean(row.admin_id) };
      }
      await client.query("update auth_challenges set consumed_at=$2 where email=$1 and purpose='password_reset' and consumed_at is null", [input.email, input.now]);
      const admin = await client.query("select id from admin_users where email=$1 and role='tenant'", [input.email]);
      const adminId = admin.rowCount ? admin.rows[0].id as string : null;
      await client.query(
        `with challenge as (insert into auth_challenges(id,purpose,email,admin_id,expires_at,resend_available_at,max_attempts)
         values($1,'password_reset',$2,$3,$5,$6,$7) returning id)
         insert into auth_otps(challenge_id,otp_hash) select id,$4 from challenge`,
        [input.challengeId, input.email, adminId, input.otpHash, input.expiresAt, input.resendAvailableAt, input.maxAttempts]
      );
      await client.query("commit");
      return { challengeId: input.challengeId, expiresAt: input.expiresAt, resendAvailableAt: input.resendAvailableAt, shouldSend: Boolean(adminId), eligible: Boolean(adminId) };
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally { client.release(); }
  }

  async getAuthChallenge(challengeId: string): Promise<AuthChallenge | null> {
    const result = await this.pool.query(
      "select id,purpose,email,pending_signup_id,admin_id,expires_at,resend_available_at,consumed_at from auth_challenges where id=$1",
      [challengeId]
    );
    if (!result.rowCount) return null;
    const row = result.rows[0];
    return {
      id: row.id, purpose: row.purpose, email: row.email, pendingSignupId: row.pending_signup_id,
      adminId: row.admin_id, expiresAt: new Date(row.expires_at), resendAvailableAt: new Date(row.resend_available_at),
      consumedAt: row.consumed_at ? new Date(row.consumed_at) : null
    };
  }

  async rotateAuthChallenge(input: { challengeId: string; otpHash: string; expiresAt: Date; resendAvailableAt: Date; now: Date }): Promise<RotateAuthChallengeResult> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const result = await client.query("select * from auth_challenges where id=$1 for update", [input.challengeId]);
      if (!result.rowCount) { await client.query("rollback"); return { status: "not_found" }; }
      const row = result.rows[0];
      if (row.consumed_at) { await client.query("rollback"); return { status: "invalid" }; }
      if (row.locked_until && new Date(row.locked_until) > input.now) {
        await client.query("rollback");
        return { status: "locked", retryAfterSeconds: Math.max(1, Math.ceil((new Date(row.locked_until).getTime() - input.now.getTime()) / 1000)) };
      }
      if (new Date(row.resend_available_at) > input.now) {
        await client.query("rollback");
        return { status: "cooldown", retryAfterSeconds: Math.max(1, Math.ceil((new Date(row.resend_available_at).getTime() - input.now.getTime()) / 1000)) };
      }
      let shouldSend = false;
      if (row.purpose === "signup") {
        if (row.pending_signup_id) {
          const pending = await client.query("select expires_at from pending_signups where id=$1", [row.pending_signup_id]);
          if (!pending.rowCount || new Date(pending.rows[0].expires_at) <= input.now) { await client.query("rollback"); return { status: "expired" }; }
          shouldSend = !(await client.query("select 1 from admin_users where email=$1", [row.email])).rowCount;
        }
      } else if (row.admin_id) {
        const admin = await client.query("select 1 from admin_users where id=$1 and role='tenant'", [row.admin_id]);
        shouldSend = Boolean(admin.rowCount);
      }
      await client.query(
        `with updated as (update auth_challenges set expires_at=$3,resend_available_at=$4,attempts=0,locked_until=null
         where id=$1 returning id)
         update auth_otps set otp_hash=$2 from updated where challenge_id=updated.id`,
        [row.id, input.otpHash, input.expiresAt, input.resendAvailableAt]
      );
      await client.query("commit");
      return { status: "ok", email: row.email, expiresAt: input.expiresAt, resendAvailableAt: input.resendAvailableAt, shouldSend };
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally { client.release(); }
  }

  async verifySignupChallenge(input: { challengeId: string; otpHash: string; now: Date }): Promise<VerifyAuthChallengeResult> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const result = await client.query(
        `select c.*, o.otp_hash, p.workspace_name, p.password_hash, p.phone, p.expires_at as pending_expires_at,
                p.terms_version, p.privacy_version, p.accepted_ip, p.accepted_user_agent, p.accepted_at
         from auth_challenges c join auth_otps o on o.challenge_id=c.id left join pending_signups p on p.id=c.pending_signup_id
         where c.id=$1 and c.purpose='signup' for update of c`,
        [input.challengeId]
      );
      if (!result.rowCount) { await client.query("rollback"); return { status: "not_found", attemptsRemaining: 0, retryAfterSeconds: 0 }; }
      const row = result.rows[0];
      const check = await this.checkChallengeForVerification(client, row, input.now);
      if (check) { await client.query(check.commit ? "commit" : "rollback"); return check.result; }
      if (!otpMatches(row.otp_hash, input.otpHash)) {
        const failure = await this.recordChallengeFailure(client, row, input.now);
        await client.query("commit");
        return failure;
      }
      if (!row.pending_signup_id || !row.workspace_name || !row.password_hash || new Date(row.pending_expires_at) <= input.now) {
        await client.query("rollback");
        return { status: "expired", attemptsRemaining: 0, retryAfterSeconds: 0 };
      }
      try {
        const tenant = await client.query("insert into tenants(name) values($1) returning id", [tenantSlug(row.workspace_name)]);
        const admin = await client.query(
          "insert into admin_users(email,password_hash,role,tenant_id) values($1,$2,'tenant',$3) returning id",
          [row.email, row.password_hash, tenant.rows[0].id]
        );
        if (row.terms_version && row.privacy_version) {
          await client.query(
            `insert into consent_records(admin_id,terms_version,privacy_version,ip_address,user_agent,accepted_at)
             values($1,$2,$3,$4,$5,$6)`,
            [admin.rows[0].id, row.terms_version, row.privacy_version, row.accepted_ip ?? null, row.accepted_user_agent ?? null, row.accepted_at ?? input.now]
          );
        }
        await client.query("update auth_challenges set consumed_at=$2, pending_signup_id=null where id=$1", [row.id, input.now]);
        await client.query("delete from pending_signups where id=$1", [row.pending_signup_id]);
        await client.query("commit");
        return { status: "ok", attemptsRemaining: 0, retryAfterSeconds: 0, tenantId: tenant.rows[0].id as string, adminId: admin.rows[0].id as string };
      } catch (error) {
        await client.query("rollback");
        if (typeof error === "object" && error && "code" in error && error.code === "23505") {
          return { status: "invalid", attemptsRemaining: 0, retryAfterSeconds: 0 };
        }
        throw error;
      }
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally { client.release(); }
  }

  async verifyPasswordResetChallenge(input: { challengeId: string; otpHash: string; resetTokenHash: string; resetTokenExpiresAt: Date; now: Date }): Promise<VerifyAuthChallengeResult> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const result = await client.query("select c.*, o.otp_hash from auth_challenges c join auth_otps o on o.challenge_id=c.id where c.id=$1 and c.purpose='password_reset' for update of c", [input.challengeId]);
      if (!result.rowCount) { await client.query("rollback"); return { status: "not_found", attemptsRemaining: 0, retryAfterSeconds: 0 }; }
      const row = result.rows[0];
      const check = await this.checkChallengeForVerification(client, row, input.now);
      if (check) { await client.query(check.commit ? "commit" : "rollback"); return check.result; }
      if (!otpMatches(row.otp_hash, input.otpHash) || !row.admin_id) {
        const failure = await this.recordChallengeFailure(client, row, input.now);
        await client.query("commit");
        return failure;
      }
      const admin = await client.query("select email from admin_users where id=$1 and role='tenant'", [row.admin_id]);
      if (!admin.rowCount) {
        const failure = await this.recordChallengeFailure(client, row, input.now);
        await client.query("commit");
        return failure;
      }
      await client.query(
        `update auth_challenges set consumed_at=$2,reset_token_hash=$3,reset_token_expires_at=$4,reset_consumed_at=null
         where id=$1`,
        [row.id, input.now, input.resetTokenHash, input.resetTokenExpiresAt]
      );
      await client.query("commit");
      return { status: "ok", attemptsRemaining: 0, retryAfterSeconds: 0, email: admin.rows[0].email, adminId: row.admin_id };
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally { client.release(); }
  }

  private async checkChallengeForVerification(client: pg.PoolClient, row: pg.QueryResultRow, now: Date): Promise<{ commit: boolean; result: VerifyAuthChallengeResult } | null> {
    if (row.consumed_at) return { commit: false, result: { status: "invalid", attemptsRemaining: 0, retryAfterSeconds: 0 } };
    if (row.locked_until && new Date(row.locked_until) > now) {
      return { commit: false, result: { status: "locked", attemptsRemaining: 0, retryAfterSeconds: Math.max(1, Math.ceil((new Date(row.locked_until).getTime() - now.getTime()) / 1000)) } };
    }
    if (new Date(row.expires_at) <= now) return { commit: false, result: { status: "expired", attemptsRemaining: 0, retryAfterSeconds: 0 } };
    if (Number(row.attempts) >= Number(row.max_attempts)) {
      const lockedUntil = new Date(now.getTime() + 15 * 60 * 1000);
      await client.query("update auth_challenges set locked_until=$2 where id=$1", [row.id, lockedUntil]);
      return { commit: true, result: { status: "locked", attemptsRemaining: 0, retryAfterSeconds: 900 } };
    }
    return null;
  }

  private async recordChallengeFailure(client: pg.PoolClient, row: pg.QueryResultRow, now: Date): Promise<VerifyAuthChallengeResult> {
    const attempts = Number(row.attempts) + 1;
    const remaining = Math.max(0, Number(row.max_attempts) - attempts);
    if (remaining === 0) {
      const lockedUntil = new Date(now.getTime() + 15 * 60 * 1000);
      await client.query("update auth_challenges set attempts=$2,locked_until=$3 where id=$1", [row.id, attempts, lockedUntil]);
      return { status: "locked", attemptsRemaining: 0, retryAfterSeconds: 900 };
    }
    await client.query("update auth_challenges set attempts=$2 where id=$1", [row.id, attempts]);
    return { status: "invalid", attemptsRemaining: remaining, retryAfterSeconds: 0 };
  }

  async resetPasswordWithToken(input: { tokenHash: string; passwordHash: string; now: Date }) {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const result = await client.query(
        `select c.id, c.admin_id, u.email from auth_challenges c
         join admin_users u on u.id=c.admin_id
         where c.purpose='password_reset' and c.reset_token_hash=$1
           and c.reset_token_expires_at > $2 and c.reset_consumed_at is null and c.consumed_at is not null
         for update of c`,
        [input.tokenHash, input.now]
      );
      if (!result.rowCount) { await client.query("rollback"); return null; }
      const row = result.rows[0];
      await client.query("update admin_users set password_hash=$2 where id=$1", [row.admin_id, input.passwordHash]);
      await client.query("delete from admin_sessions where admin_id=$1", [row.admin_id]);
      await client.query("update auth_challenges set reset_token_hash=null,reset_consumed_at=$2 where id=$1", [row.id, input.now]);
      await client.query("commit");
      return { email: row.email as string, adminId: row.admin_id as string };
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally { client.release(); }
  }

  async deleteExpiredAuthData(now: Date): Promise<number> {
    const result = await this.pool.query(
      `with deleted_challenges as (
         delete from auth_challenges
         where expires_at < $1::timestamptz - interval '1 day' or (consumed_at is not null and consumed_at < $1::timestamptz - interval '1 day')
         returning 1
       ), deleted_signups as (
         delete from pending_signups where expires_at < $1::timestamptz returning 1
       ), deleted_limits as (
         delete from auth_rate_limits where expires_at < $1::timestamptz returning 1
       )
       select (select count(*) from deleted_challenges) + (select count(*) from deleted_signups) + (select count(*) from deleted_limits) as total`,
      [now]
    );
    return Number(result.rows[0].total);
  }


  async createForm(input: CreateFormInput, publicKey: string): Promise<FormRecord> {
    const name = formSlug(input.name);
    if (!name || name.length > 200) throw Object.assign(new Error("Invalid form name"), { code: "22P02" });
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const tenant = input.tenantId
        ? await client.query("select id, max_forms, max_origins_per_form from tenants where id = $1 for update", [input.tenantId])
        : await client.query("insert into tenants(name) values($1) returning id, max_forms, max_origins_per_form", [tenantSlug(input.tenantName)]);
      if (!tenant.rowCount) throw new Error("Tenant not found");
      if (input.allowedOrigins.length > tenant.rows[0].max_origins_per_form) {
        throw Object.assign(new Error("Workspace CORS origin allowance reached."), { statusCode: 422 });
      }
      if (input.tenantId) {
        const count = await client.query("select count(*) from forms where tenant_id=$1", [input.tenantId]);
        if (Number(count.rows[0].count) >= tenant.rows[0].max_forms) {
          throw Object.assign(new Error("Workspace form allowance reached."), { statusCode: 422 });
        }
      }
      const form = await client.query(
        `insert into forms(tenant_id, public_key, name, allowed_origins, success_message, honeypot_field, upload_config, max_daily_submissions, max_total_submissions)
         values($1, $2, $3, $4, $5, $6, $7, $8, $9)
         returning *`,
        [
          tenant.rows[0].id,
          publicKey,
          name,
          input.allowedOrigins,
          input.successMessage ?? "Thank you. We received your message.",
          input.honeypotField ?? "_website",
          normalizeUploadConfig(input.uploadConfig), input.maxDailySubmissions ?? null, input.maxTotalSubmissions ?? null
        ]
      );
      await client.query("insert into form_versions(form_id, version, schema) values($1, 1, $2)", [
        form.rows[0].id,
        input.schema
      ]);
      for (const destination of input.destinations ?? []) {
        await client.query(
          "insert into destinations(form_id, kind, config, secret, active) values($1, $2, $3, $4, true)",
          [form.rows[0].id, destination.kind, encryptDestination(destination, this.encryptionKey), null]
        );
      }
      await client.query("commit");
      return { ...mapForm({ ...form.rows[0], version: 1, schema: input.schema }), tenantId: tenant.rows[0].id };
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async getActiveForm(publicKey: string): Promise<FormRecord | null> {
    const result = await this.pool.query(
      `select f.*, fv.version, fv.schema
       from forms f
       join lateral (
         select version, schema from form_versions
         where form_id = f.id
         order by version desc
         limit 1
       ) fv on true
       where f.public_key = $1 and f.status = 'active'`,
      [publicKey]
    );
    return result.rowCount ? mapForm(result.rows[0]) : null;
  }

  async getForm(publicKey: string): Promise<FormRecord | null> {
    const result = await this.pool.query(
      `select f.*, fv.version, fv.schema from forms f
       join lateral (select version, schema from form_versions where form_id = f.id order by version desc limit 1) fv on true
       where f.public_key = $1`, [publicKey]
    );
    return result.rowCount ? mapForm(result.rows[0]) : null;
  }

  async getFormDestinations(publicKey: string): Promise<DestinationRecord[]> {
    const result = await this.pool.query("SELECT d.* FROM destinations d JOIN forms f ON f.id=d.form_id WHERE f.public_key=$1 AND d.active=true ORDER BY d.id", [publicKey]);
    return result.rows.map(row => mapDestination(row, this.encryptionKey));
  }

  async updateForm(publicKey: string, input: Partial<Pick<CreateFormInput, "name" | "allowedOrigins" | "successMessage" | "schema" | "destinations" | "uploadConfig" | "maxDailySubmissions" | "maxTotalSubmissions">> & { status?: "active" | "disabled" }): Promise<FormRecord | null> {
    const name = input.name === undefined ? null : formSlug(input.name);
    if (input.name !== undefined && (!name || name.length > 200)) throw Object.assign(new Error("Invalid form name"), { code: "22P02" });
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const updated = await client.query(
        `update forms set
          name = coalesce($2, name), allowed_origins = coalesce($3, allowed_origins),
          success_message = coalesce($4, success_message), status = coalesce($5, status),
          upload_config = case when $6::jsonb is null then upload_config else $6::jsonb end,
          max_daily_submissions = case when $7 then $8::int else max_daily_submissions end,
          max_total_submissions = case when $9 then $10::int else max_total_submissions end
         where public_key = $1 returning *`,
        [publicKey, name, input.allowedOrigins ?? null, input.successMessage ?? null, input.status ?? null, input.uploadConfig === undefined ? null : JSON.stringify(normalizeUploadConfig(input.uploadConfig)),
          input.maxDailySubmissions !== undefined, input.maxDailySubmissions ?? null, input.maxTotalSubmissions !== undefined, input.maxTotalSubmissions ?? null]
      );
      if (!updated.rowCount) { await client.query("rollback"); return null; }
      if (input.destinations !== undefined) {
        // Retain old destinations for already queued deliveries; new submissions use the new settings.
        await client.query("UPDATE destinations SET active=false WHERE form_id=$1", [updated.rows[0].id]);
        for (const destination of input.destinations) {
          await client.query("INSERT INTO destinations(form_id,kind,config,secret,active) VALUES($1,$2,$3,NULL,true)",
            [updated.rows[0].id, destination.kind, encryptDestination(destination, this.encryptionKey)]);
        }
      }
      let version: number;
      let schema: JsonObject;
      const current = await client.query("select version, schema from form_versions where form_id = $1 order by version desc limit 1", [updated.rows[0].id]);
      if (input.schema) {
        version = Number(current.rows[0].version) + 1;
        schema = input.schema as JsonObject;
        await client.query("insert into form_versions(form_id, version, schema) values($1, $2, $3)", [updated.rows[0].id, version, schema]);
      } else {
        version = Number(current.rows[0].version);
        schema = current.rows[0].schema as JsonObject;
      }
      await client.query("commit");
      return mapForm({ ...updated.rows[0], version, schema });
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally { client.release(); }
  }

  async createSubmission(args: {
    skipAutomatic?: boolean;
    form: FormRecord;
    payload: JsonObject;
    status: SubmissionStatus;
    sourceOrigin?: string;
    sourceIpHash: string;
    idempotencyKey?: string;
    accessTokenHash: string;
    expiresAt: Date;
    media?: MediaAttachmentInput[];
  }): Promise<SubmissionResult> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      if (args.idempotencyKey) {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`${args.form.id}:${args.idempotencyKey}`]);
        const existing = await client.query(
          "select * from submissions where form_id = $1 and idempotency_key = $2",
          [args.form.id, args.idempotencyKey]
        );
        if (existing.rowCount) {
          await client.query("commit");
          return { submission: mapSubmission(existing.rows[0]), duplicate: true };
        }
      }

      // Serialize admissions across this workspace so concurrent forms share the tenant allowance.
      const tenant = await client.query("select max_daily_submissions, max_total_submissions from tenants where id=$1 for update", [args.form.tenantId]);
      const form = await client.query("select max_daily_submissions, max_total_submissions from forms where id=$1 for share", [args.form.id]);
      const usage = await client.query(
        `select count(*) as total, count(*) filter (where created_at >= date_trunc('day', now())) as daily,
          count(*) filter (where form_id=$2) as form_total,
          count(*) filter (where form_id=$2 and created_at >= date_trunc('day', now())) as form_daily
         from submissions where tenant_id=$1 and status <> 'deleted'`, [args.form.tenantId, args.form.id]
      );
      const counts = usage.rows[0];
      const caps = form.rows[0];
      if (Number(counts.total) >= tenant.rows[0].max_total_submissions || Number(counts.daily) >= tenant.rows[0].max_daily_submissions ||
          (caps.max_total_submissions !== null && Number(counts.form_total) >= caps.max_total_submissions) ||
          (caps.max_daily_submissions !== null && Number(counts.form_daily) >= caps.max_daily_submissions)) {
        throw Object.assign(new Error("Submission allowance reached."), { statusCode: 429 });
      }

      // Upload references are resolved inside the same transaction as the
      // submission so a row can never be attached to two submissions.
      const resolvedUploads = new Map<string, string>();
      if (args.media?.length) {
        const references = [...new Set(args.media.map((item) => item.uploadId))];
        const uploads = await client.query(
          `select id, url from uploads
           where form_id = $1 and tenant_id = $2 and status = 'pending' and expires_at > now()
             and (id::text = any($3::text[]) or url = any($3::text[]))
           for update`,
          [args.form.id, args.form.tenantId, references]
        );
        for (const row of uploads.rows) {
          resolvedUploads.set(String(row.id), String(row.id));
          resolvedUploads.set(String(row.url), String(row.id));
        }
        const missing = references.filter((reference) => !resolvedUploads.has(reference));
        if (missing.length) throw new MediaReferenceError("One or more uploads are invalid, expired, or belong to another form.");
      }

      const inserted = await client.query(
        `insert into submissions(tenant_id, form_id, form_version, payload, status, source_origin, source_ip_hash, idempotency_key, access_token_hash, expires_at)
         values($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         returning *`,
        [
          args.form.tenantId,
          args.form.id,
          args.form.version,
          args.payload,
          args.status,
          args.sourceOrigin ?? null,
          args.sourceIpHash,
          args.idempotencyKey ?? null,
          args.accessTokenHash,
          args.expiresAt
        ]
      );
      if (args.media?.length) {
        for (const item of args.media) {
          const uploadId = resolvedUploads.get(item.uploadId);
          if (!uploadId) throw new MediaReferenceError("One or more uploads are invalid, expired, or belong to another form.");
          const attached = await client.query(
            `update uploads set status = 'attached', submission_id = $1, field_key = $2
             where id = $3 and form_id = $4 and tenant_id = $5 and status = 'pending'`,
            [inserted.rows[0].id, item.fieldKey, uploadId, args.form.id, args.form.tenantId]
          );
          if (!attached.rowCount) throw new MediaReferenceError("One or more uploads could not be attached.");
        }
      }
      if (args.status === "accepted" && !args.skipAutomatic) {
        const destinations = await client.query("SELECT * FROM destinations WHERE form_id=$1 AND active=true", [args.form.id]);
        for (const row of destinations.rows) {
          if (mapDestination(row, this.encryptionKey).config.deliveryMode === "manual") continue;
          await client.query("INSERT INTO outbox_jobs(submission_id,destination_id) VALUES($1,$2)", [inserted.rows[0].id, row.id]);
        }
      }
      await client.query("commit");
      return { submission: mapSubmission(inserted.rows[0]), duplicate: false };
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async getSubmissionByAccessToken(submissionId: string, accessTokenHash: string) {
    const result = await this.pool.query(
      `select s.*, f.allowed_origins
       from submissions s
       join forms f on f.id = s.form_id
       where s.id = $1 and s.access_token_hash = $2 and s.status <> 'deleted' and s.expires_at > now()`,
      [submissionId, accessTokenHash]
    );
    return result.rowCount
      ? { submission: mapSubmission(result.rows[0]), allowedOrigins: result.rows[0].allowed_origins as string[] }
      : null;
  }

  async createAdmin(email: string, passwordHash: string, role: AdminRole, tenantId: string | null): Promise<void> {
    await this.pool.query(
      "insert into admin_users(email, password_hash, role, tenant_id) values($1, $2, $3, $4)",
      [email, passwordHash, role, tenantId]
    );
  }

  async getAdminByEmail(email: string) {
    const result = await this.pool.query("select id, email, password_hash, role, tenant_id from admin_users where email = $1", [email]);
    if (!result.rowCount) return null;
    const row = result.rows[0];
    return { id: row.id as string, email: row.email as string, passwordHash: row.password_hash as string, role: row.role as AdminRole, tenantId: row.tenant_id as string | null };
  }

  async recordConsent(input: { adminId: string; termsVersion: string; privacyVersion: string; ipAddress?: string | null; userAgent?: string | null; now: Date }): Promise<void> {
    await this.pool.query(
      `insert into consent_records(admin_id,terms_version,privacy_version,ip_address,user_agent,accepted_at)
       values($1,$2,$3,$4,$5,$6)`,
      [input.adminId, input.termsVersion, input.privacyVersion, input.ipAddress ?? null, input.userAgent ?? null, input.now]
    );
  }

  async getLatestConsent(adminId: string): Promise<{ termsVersion: string; privacyVersion: string; acceptedAt: Date } | null> {
    const result = await this.pool.query(
      "select terms_version, privacy_version, accepted_at from consent_records where admin_id=$1 order by accepted_at desc limit 1",
      [adminId]
    );
    if (!result.rowCount) return null;
    const row = result.rows[0];
    return { termsVersion: row.terms_version as string, privacyVersion: row.privacy_version as string, acceptedAt: new Date(row.accepted_at) };
  }

  async createAdminSession(adminId: string, tokenHash: string, expiresAt: Date): Promise<void> {
    await this.pool.query("insert into admin_sessions(token_hash, admin_id, expires_at) values($1, $2, $3)", [tokenHash, adminId, expiresAt]);
  }

  async getAdminBySession(tokenHash: string) {
    const result = await this.pool.query(
      `select u.id, u.email, u.role, u.tenant_id from admin_sessions s
       join admin_users u on u.id = s.admin_id where s.token_hash = $1 and s.expires_at > now()`, [tokenHash]
    );
    if (!result.rowCount) return null;
    const row = result.rows[0];
    return { id: row.id as string, email: row.email as string, role: row.role as AdminRole, tenantId: row.tenant_id as string | null };
  }

  async updateAdminPassword(adminId: string, passwordHash: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query("update admin_users set password_hash = $2 where id = $1", [adminId, passwordHash]);
      await client.query("delete from admin_sessions where admin_id = $1", [adminId]);
      await client.query("commit");
    } catch (error) { await client.query("rollback"); throw error; }
    finally { client.release(); }
  }

  async managementPage(resource: "forms" | "tenants" | "submissions", query: ListQuery, publicKey?: string): Promise<PageResult> {
    const values: unknown[] = [];
    const bind = (value: unknown) => { values.push(value); return `$${values.length}`; };
    const where: string[] = [];
    let source: string;
    if (resource === "submissions") {
      if (publicKey) where.push(`f.public_key = ${bind(publicKey)}`);
      if (query.formKey) where.push(`f.public_key = ${bind(query.formKey)}`);
      where.push("s.status <> 'deleted'");
      if (query.tenantId) where.push(`s.tenant_id = ${bind(query.tenantId)}`);
      if (query.status) where.push(`s.status = ${bind(query.status)}`);
      if (query.q) {
        const search = bind(`%${query.q}%`);
        where.push(`(s.payload::text ilike ${search} or f.name ilike ${search} or t.name ilike ${search})`);
      }
      if (query.from) where.push(`s.created_at >= ${bind(query.from)}::timestamptz`);
      if (query.to) where.push(`s.created_at <= ${bind(query.to)}::timestamptz`);
      where.push(...payloadConditions(query.fields, bind));
      source = `select s.id, s.created_at, f.name, 0 as usage,
        jsonb_build_object('id',s.id,'payload',s.payload,'status',s.status,'createdAt',s.created_at,'sourceOrigin',s.source_origin,'formName',f.name,'formPublicKey',f.public_key,'tenantName',t.name,
          'attachments',coalesce((select jsonb_agg(jsonb_build_object('id',u.id,'filename',u.original_filename,'mimeType',u.mime_type,'size',u.size_bytes,'fieldKey',u.field_key,'status',u.status,'url',u.url,'contentUrl','/v1/admin/uploads/' || u.id || '/content') order by u.created_at) from uploads u where u.submission_id=s.id and u.status='attached'),'[]'::jsonb)) as item
        from submissions s join forms f on f.id=s.form_id join tenants t on t.id=s.tenant_id where ${where.join(" and ")}`;
    } else if (resource === "forms") {
      if (query.tenantId) where.push(`f.tenant_id = ${bind(query.tenantId)}`);
      if (query.status) where.push(`f.status = ${bind(query.status)}`);
      if (query.q) where.push(`(f.name ilike ${bind(`%${query.q}%`)} or f.public_key ilike $${values.length})`);
      const dates = ["s.form_id=f.id", "s.status <> 'deleted'"];
      if (query.from) dates.push(`s.created_at >= ${bind(query.from)}::timestamptz`);
      if (query.to) dates.push(`s.created_at <= ${bind(query.to)}::timestamptz`);
      source = `select f.id, f.created_at, f.name, stats.total as usage,
        jsonb_build_object('publicKey',f.public_key,'tenantId',f.tenant_id,'tenantName',t.name,'name',f.name,'status',f.status,'allowedOrigins',f.allowed_origins,'submissionCount',stats.total,'acceptedCount',stats.accepted,'spamCount',stats.spam,'lastSubmittedAt',stats.last_at,'schema',v.schema,'successMessage',f.success_message,'honeypotField',f.honeypot_field,'maxDailySubmissions',f.max_daily_submissions,'maxTotalSubmissions',f.max_total_submissions,'uploadConfig',coalesce(f.upload_config,'{}'::jsonb)) as item
        from forms f join tenants t on t.id=f.tenant_id
        join lateral (select schema from form_versions where form_id=f.id order by version desc limit 1) v on true
        cross join lateral (select count(*)::int total, count(*) filter(where s.status='accepted')::int accepted, count(*) filter(where s.status='spam')::int spam, max(s.created_at) last_at from submissions s where ${dates.join(" and ")}) stats
        ${where.length ? `where ${where.join(" and ")}` : ""}`;
    } else {
      if (query.tenantId) where.push(`t.id = ${bind(query.tenantId)}`);
      if (query.q) where.push(`t.name ilike ${bind(`%${query.q}%`)}`);
      if (query.status) where.push(`${query.status === "inactive" ? "not " : ""}exists(select 1 from forms where tenant_id=t.id and status='active')`);
      source = `select t.id,t.created_at,t.name,stats.total as usage,
        jsonb_build_object('id',t.id,'name',t.name,'createdAt',t.created_at,'formCount',(select count(*) from forms where tenant_id=t.id),'activeFormCount',(select count(*) from forms where tenant_id=t.id and status='active'),'totalSubmissions',stats.total,'dailySubmissions',stats.daily,'maxForms',t.max_forms,'maxOriginsPerForm',t.max_origins_per_form,'maxTotalSubmissions',t.max_total_submissions,'maxDailySubmissions',t.max_daily_submissions) as item
        from tenants t cross join lateral (select count(*)::int total, count(*) filter(where created_at >= date_trunc('day',now()))::int daily from submissions where tenant_id=t.id and status <> 'deleted') stats
        ${where.length ? `where ${where.join(" and ")}` : ""}`;
    }
    const order = { newest: "created_at desc,id", oldest: "created_at asc,id", name: "name asc,id", "most-used": "usage desc,id" }[query.sort];
    const limit = bind(query.limit), offset = bind((query.page - 1) * query.limit);
    const result = await this.pool.query(`with filtered as (${source}), page as (select * from filtered order by ${order} limit ${limit} offset ${offset}) select (select count(*)::int from filtered) total, coalesce((select jsonb_agg(item order by ${order}) from page),'[]'::jsonb) items`, values);
    const { items, total } = result.rows[0];
    return { items, pagination: { page: query.page, limit: query.limit, total, pages: Math.ceil(total / query.limit) } };
  }

  async analytics(tenantId?: string, from?: string, to?: string): Promise<JsonObject> {
    const result = await this.pool.query(`with scoped_forms as (select * from forms where ($1::uuid is null or tenant_id=$1)), scoped_submissions as (
      select s.* from submissions s join scoped_forms f on f.id=s.form_id where s.status <> 'deleted' and ($2::timestamptz is null or s.created_at >= $2) and ($3::timestamptz is null or s.created_at <= $3)
    ) select jsonb_build_object(
      'forms',(select count(*) from scoped_forms),
      'activeForms',(select count(*) from scoped_forms where status='active'),
      'tenants',(select count(*) from tenants where ($1::uuid is null or id=$1)),
      'activeTenants',(select count(distinct tenant_id) from scoped_forms where status='active'),
      'submissions',(select count(*) from scoped_submissions),
      'accepted',(select count(*) from scoped_submissions where status='accepted'),
      'spam',(select count(*) from scoped_submissions where status='spam'),
      'mostUsedForms',coalesce((select jsonb_agg(row_to_json(top_forms)) from (select f.public_key as "publicKey", f.name, count(s.id)::int as "submissionCount" from scoped_forms f left join scoped_submissions s on s.form_id=f.id group by f.id,f.public_key,f.name order by count(s.id) desc,f.id limit 10) top_forms),'[]'::jsonb),
      'daily',coalesce((select jsonb_agg(row_to_json(days)) from (select to_char(created_at at time zone 'UTC','YYYY-MM-DD') as day,count(*)::int as count from scoped_submissions group by day order by day) days),'[]'::jsonb)
    ) as data`, [tenantId ?? null, from ?? null, to ?? null]);
    return result.rows[0].data;
  }

  async createTenant(name: string): Promise<string> {
    const result = await this.pool.query("insert into tenants(name) values($1) returning id", [tenantSlug(name)]);
    return result.rows[0].id as string;
  }

  async listTenants(): Promise<TenantSummary[]> {
    const result = await this.pool.query(
      `select t.*, count(distinct f.id)::int form_count,
        count(s.id) filter (where s.status <> 'deleted')::int total_submissions,
        count(s.id) filter (where s.status <> 'deleted' and s.created_at >= date_trunc('day', now()))::int daily_submissions
       from tenants t left join forms f on f.tenant_id = t.id left join submissions s on s.form_id = f.id
       group by t.id order by t.created_at desc`
    );
    return result.rows.map((row) => ({ id: row.id, name: row.name, formCount: Number(row.form_count),
      totalSubmissions: Number(row.total_submissions), dailySubmissions: Number(row.daily_submissions),
      maxOriginsPerForm: Number(row.max_origins_per_form), maxForms: Number(row.max_forms),
      maxTotalSubmissions: Number(row.max_total_submissions), maxDailySubmissions: Number(row.max_daily_submissions) }));
  }

  async getTenantLimits(tenantId: string): Promise<TenantUsage | null> {
    const result = await this.pool.query(
      `select t.max_origins_per_form, t.max_forms, t.max_total_submissions, t.max_daily_submissions,
        (select count(*)::int from forms where tenant_id=t.id) form_count,
        (select count(*)::int from submissions where tenant_id=t.id and status <> 'deleted') total_submissions,
        (select count(*)::int from submissions where tenant_id=t.id and status <> 'deleted' and created_at >= date_trunc('day', now())) daily_submissions
       from tenants t where t.id=$1`, [tenantId]
    );
    if (!result.rowCount) return null;
    const row = result.rows[0];
    return { maxOriginsPerForm: Number(row.max_origins_per_form), maxForms: Number(row.max_forms),
      maxTotalSubmissions: Number(row.max_total_submissions), maxDailySubmissions: Number(row.max_daily_submissions),
      formCount: Number(row.form_count), totalSubmissions: Number(row.total_submissions), dailySubmissions: Number(row.daily_submissions) };
  }

  async updateTenantLimits(tenantId: string, limits: TenantLimits): Promise<boolean> {
    const result = await this.pool.query(
      `update tenants set max_origins_per_form=$2, max_forms=$3, max_total_submissions=$4, max_daily_submissions=$5 where id=$1`,
      [tenantId, limits.maxOriginsPerForm, limits.maxForms, limits.maxTotalSubmissions, limits.maxDailySubmissions]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async deleteAdminSession(tokenHash: string): Promise<void> {
    await this.pool.query("delete from admin_sessions where token_hash = $1", [tokenHash]);
  }

  async deleteAdminSessions(adminId: string): Promise<void> {
    await this.pool.query("delete from admin_sessions where admin_id = $1", [adminId]);
  }

  async getTenantIdForForm(publicKey: string): Promise<string | null> {
    const result = await this.pool.query("select tenant_id from forms where public_key = $1", [publicKey]);
    return result.rowCount ? result.rows[0].tenant_id as string : null;
  }

  async getTenantIdForSubmission(submissionId: string): Promise<string | null> {
    const result = await this.pool.query("select tenant_id from submissions where id=$1", [submissionId]);
    return result.rowCount ? result.rows[0].tenant_id as string : null;
  }

  async deleteForm(publicKey: string): Promise<boolean> {
    const result = await this.pool.query("delete from forms where public_key=$1", [publicKey]);
    return Boolean(result.rowCount);
  }

  async deleteSubmission(submissionId: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      // Mark attachments deleted before the row disappears; the FK would
      // otherwise null submission_id and leave the uploads unreachable. The
      // uploads trigger enqueues object deletion.
      await client.query(
        "update uploads set status = 'deleted' where submission_id = $1 and status = 'attached'",
        [submissionId]
      );
      const result = await client.query("delete from submissions where id=$1", [submissionId]);
      await client.query("commit");
      return Boolean(result.rowCount);
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async updateSubmission(submissionId: string, payload: JsonObject, status: SubmissionStatus): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const result = await client.query("update submissions set payload=$2, status=$3 where id=$1", [submissionId, payload, status]);
      if ((result.rowCount ?? 0) > 0 && status === "deleted") {
        await client.query(
          "update uploads set status = 'deleted' where submission_id = $1 and status = 'attached'",
          [submissionId]
        );
      }
      await client.query("commit");
      return (result.rowCount ?? 0) > 0;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async setFormStatus(publicKey: string, status: "active" | "disabled"): Promise<boolean> {
    const result = await this.pool.query("update forms set status = $2 where public_key = $1", [publicKey, status]);
    return (result.rowCount ?? 0) > 0;
  }

  async listSubmissions(publicKey: string, limit: number): Promise<SubmissionRecord[]> {
    const result = await this.pool.query(
      `select s.*
       from submissions s
       join forms f on f.id = s.form_id
       where f.public_key = $1 and s.status <> 'deleted'
       order by s.created_at desc
       limit $2`,
      [publicKey, limit]
    );
    return result.rows.map(mapSubmission);
  }

  async listFormSummaries(): Promise<FormSummary[]> {
    const result = await this.pool.query(
      `select
         t.name as tenant_name,
         f.tenant_id,
         f.public_key,
         f.name,
         f.status,
         f.allowed_origins,
         f.success_message,
         latest.schema,
         totals.submission_count,
         totals.accepted_count,
         totals.spam_count,
         totals.last_submitted_at,
         origins.source_origin_counts
       from forms f
       join tenants t on t.id = f.tenant_id
       join lateral (select schema from form_versions where form_id=f.id order by version desc limit 1) latest on true
       left join lateral (
         select
           count(*)::int as submission_count,
           count(*) filter (where status = 'accepted')::int as accepted_count,
           count(*) filter (where status = 'spam')::int as spam_count,
           max(created_at) as last_submitted_at
         from submissions
         where form_id = f.id and status <> 'deleted'
       ) totals on true
       left join lateral (
         select coalesce(jsonb_object_agg(origin, submission_count), '{}'::jsonb) as source_origin_counts
         from (
           select coalesce(source_origin, 'unknown') as origin, count(*)::int as submission_count
           from submissions
           where form_id = f.id and status <> 'deleted'
           group by coalesce(source_origin, 'unknown')
         ) grouped_origins
       ) origins on true
       order by totals.submission_count desc, totals.last_submitted_at desc nulls last, f.created_at desc`
    );
    return result.rows.map((row) => ({
      tenantId: row.tenant_id,
      tenantName: row.tenant_name,
      publicKey: row.public_key,
      name: row.name,
      status: row.status,
      allowedOrigins: row.allowed_origins,
      submissionCount: Number(row.submission_count),
      acceptedCount: Number(row.accepted_count),
      spamCount: Number(row.spam_count),
      lastSubmittedAt:
        row.last_submitted_at instanceof Date
          ? row.last_submitted_at.toISOString()
          : row.last_submitted_at ?? undefined,
      sourceOriginCounts: row.source_origin_counts ?? {},
      successMessage: row.success_message,
      schema: row.schema
    }));
  }

  async claimJobs(limit: number, workerId = `worker-${randomUUID()}`, leaseSeconds = 60): Promise<OutboxJob[]> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const result = await client.query(
        `with claimed as (
          select
            j.id,
            j.attempts,
            s.id as submission_id,
            s.tenant_id,
            s.form_id,
            s.form_version,
            s.payload,
            s.status as submission_status,
            s.source_origin,
            s.source_ip_hash,
            s.idempotency_key,
            s.expires_at,
            s.created_at,
            f.name as form_name,
            d.id as destination_id,
            d.form_id as destination_form_id,
            d.kind,
            d.config,
            d.secret,
            d.active
          from outbox_jobs j
          join submissions s on s.id = j.submission_id
          join forms f on f.id = s.form_id
          join destinations d on d.id = j.destination_id
          where (
            (j.status in ('pending', 'failed') and j.available_at <= now())
            or (
              j.status = 'processing' and (
                (j.lease_expires_at is not null and j.lease_expires_at < now())
                or (j.lease_expires_at is null and j.updated_at < now() - ($3 || ' seconds')::interval)
              )
            )
          )
          order by j.available_at asc
          limit $1
          for update of j skip locked
        )
        update outbox_jobs j
        set status = 'processing', locked_by = $2, lease_id = gen_random_uuid(),
            lease_expires_at = now() + ($3 || ' seconds')::interval, updated_at = now()
        from claimed
        where j.id = claimed.id
        returning
          j.id,
          claimed.attempts,
          claimed.submission_id,
          claimed.tenant_id,
          claimed.form_id,
          claimed.form_version,
          claimed.payload,
          claimed.submission_status as status,
          claimed.source_origin,
          claimed.source_ip_hash,
          claimed.idempotency_key,
          claimed.expires_at,
          claimed.created_at,
          claimed.form_name,
          claimed.destination_id,
          claimed.destination_form_id,
          claimed.kind,
          claimed.config,
          claimed.secret,
          claimed.active,
          j.lease_id`,
        [limit, workerId, leaseSeconds]
      );
      const jobs = result.rows.map((row) => ({
        id: row.id,
        attempts: Number(row.attempts),
        leaseId: row.lease_id as string,
        submission: mapSubmission({ ...row, id: row.submission_id }),
        form: { id: row.form_id, name: row.form_name },
        destination: mapDestination(row, this.encryptionKey)
      }));
      await client.query("commit");
      return jobs;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async markJobDelivered(id: string, leaseId: string): Promise<boolean> {
    const result = await this.pool.query(
      `update outbox_jobs
       set status = 'delivered', locked_by = null, lease_id = null, lease_expires_at = null, updated_at = now()
       where id = $1 and lease_id = $2 and status = 'processing'`,
      [id, leaseId]
    );
    return (result.rowCount ?? 0) === 1;
  }

  async renewJobLease(id: string, leaseId: string, leaseSeconds: number): Promise<boolean> {
    const result = await this.pool.query(
      `update outbox_jobs
       set lease_expires_at = now() + ($3 || ' seconds')::interval, updated_at = now()
       where id = $1 and lease_id = $2 and status = 'processing'`,
      [id, leaseId, leaseSeconds]
    );
    return (result.rowCount ?? 0) === 1;
  }

  async deliveryStatus(publicKey: string, submissionId: string): Promise<JsonObject[]> {
    const result = await this.pool.query(`SELECT j.id,d.kind,j.status,j.attempts,j.last_error FROM outbox_jobs j
      JOIN destinations d ON d.id=j.destination_id JOIN submissions s ON s.id=j.submission_id
      JOIN forms f ON f.id=s.form_id WHERE f.public_key=$1 AND s.id=$2 ORDER BY j.created_at`, [publicKey, submissionId]);
    return result.rows.map(({ last_error, ...row }) => ({ ...row, error: row.status === "delivered" ? null : publicDeliveryError(last_error) }));
  }

  async findReplySubmissions(publicKey: string, filters: ReplyFilters): Promise<string[]> {
    const values: unknown[] = [publicKey];
    const bind = (value: unknown) => { values.push(value); return `$${values.length}`; };
    const where = ["f.public_key=$1", "s.status='accepted'", "s.expires_at>now()", ...payloadConditions(filters.fields, bind)];
    if (filters.q) { const q = bind(`%${filters.q}%`); where.push(`(s.payload::text ILIKE ${q} OR f.name ILIKE ${q} OR t.name ILIKE ${q})`); }
    if (filters.from) where.push(`s.created_at>=${bind(filters.from)}::timestamptz`);
    if (filters.to) where.push(`s.created_at<=${bind(filters.to)}::timestamptz`);
    const result = await this.pool.query(`SELECT s.id FROM submissions s JOIN forms f ON f.id=s.form_id JOIN tenants t ON t.id=s.tenant_id WHERE ${where.join(" AND ")} ORDER BY s.id LIMIT 10001`, values);
    return result.rows.map(row => row.id);
  }

  async queueReplies(publicKey: string, submissionIds: string[], destinationIds: string[], message: string, requestId: string, subject?: string): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const forms = await client.query("SELECT id FROM forms WHERE public_key=$1 AND status='active' FOR UPDATE", [publicKey]);
      if (!forms.rowCount) throw new Error("Form not found or disabled.");
      const formId = forms.rows[0].id;
      const previous = await client.query("SELECT queued FROM reply_batches WHERE form_id=$1 AND request_id=$2", [formId, requestId]);
      if (previous.rowCount) { await client.query("COMMIT"); return previous.rows[0].queued; }
      const submissions = await client.query("SELECT id,payload FROM submissions WHERE form_id=$1 AND id=ANY($2::uuid[]) AND status='accepted' AND expires_at>now() FOR SHARE", [formId, submissionIds]);
      const destinations = await client.query("SELECT * FROM destinations WHERE form_id=$1 AND id=ANY($2::uuid[]) AND active=true FOR SHARE", [formId, destinationIds]);
      if (submissions.rowCount !== submissionIds.length || destinations.rowCount !== destinationIds.length) throw new Error("Select accepted, unexpired submissions and current integrations from this form.");
      let queued = 0;
      for (const row of destinations.rows) {
        const destination = mapDestination(row, this.encryptionKey);
        const eligibleIds = submissions.rows.filter(row => {
          if (!["email", "sms", "whatsapp"].includes(destination.kind)) return true;
          const recipient = destination.config.recipientField ? row.payload[String(destination.config.recipientField)] : destination.config.to;
          return (destination.kind === "email" ? z.string().email() : z.string().regex(/^\+[1-9]\d{7,14}$/)).safeParse(recipient).success;
        }).map(row => row.id);
        if (!eligibleIds.length) continue;
        const max = destination.kind === "discord" ? 2000 : destination.kind === "slack" ? 4000 : destination.kind === "sms" ? 1600 : 8000;
        if (message.length > max) throw new Error(`Message exceeds the ${max} character limit for ${destination.kind}.`);
        // Snapshot the message and credentials so later edits cannot change a queued reply.
        const snapshot = await client.query("INSERT INTO destinations(form_id,kind,config,active) VALUES($1,$2,$3,false) RETURNING id", [formId, destination.kind,
          encryptDestination({ kind: destination.kind, config: { ...destination.config, ...(message ? { template: message, eventType: "form.reply.created" } : {}), ...(subject && destination.kind === "email" ? { subject } : {}) }, secret: destination.secret ?? undefined }, this.encryptionKey)]);
        await client.query("INSERT INTO outbox_jobs(submission_id,destination_id) SELECT unnest($1::uuid[]),$2", [eligibleIds, snapshot.rows[0].id]);
        queued += eligibleIds.length;
      }
      await client.query("INSERT INTO reply_batches(form_id,request_id,queued) VALUES($1,$2,$3)", [formId, requestId, queued]);
      await client.query("COMMIT");
      return queued;
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }

  async markJobFailed(id: string, attempts: number, error: string, leaseId: string): Promise<boolean> {
    const dead = attempts >= 8;
    const delaySeconds = Math.min(3600, 10 * 2 ** Math.max(0, attempts - 1));
    const result = await this.pool.query(
      `update outbox_jobs
       set status = $2, attempts = $3, available_at = now() + ($4 || ' seconds')::interval,
           last_error = $5, locked_by = null, lease_id = null, lease_expires_at = null, updated_at = now()
       where id = $1 and lease_id = $6 and status = 'processing'`,
      [id, dead ? "dead" : "failed", attempts, delaySeconds, error.slice(0, 1000), leaseId]
    );
    return (result.rowCount ?? 0) === 1;
  }

  async createUpload(input: CreateUploadInput): Promise<UploadRecord> {
    const result = await this.pool.query(
      `insert into uploads(tenant_id, form_id, object_key, url, original_filename, mime_type, size_bytes, expires_at)
       values($1, $2, $3, $4, $5, $6, $7, $8)
       returning *`,
      [input.tenantId, input.formId, input.objectKey, input.url, input.originalFilename, input.mimeType, input.sizeBytes, input.expiresAt]
    );
    return mapUpload(result.rows[0]);
  }

  async getUpload(uploadId: string): Promise<UploadRecord | null> {
    const result = await this.pool.query("select * from uploads where id = $1 and status <> 'deleted'", [uploadId]);
    return result.rowCount ? mapUpload(result.rows[0]) : null;
  }

  async getUploadForForm(uploadId: string, formId: string): Promise<UploadRecord | null> {
    const result = await this.pool.query(
      "select * from uploads where id = $1 and form_id = $2 and status <> 'deleted'",
      [uploadId, formId]
    );
    return result.rowCount ? mapUpload(result.rows[0]) : null;
  }

  async listUploadsForSubmission(submissionId: string): Promise<UploadRecord[]> {
    const result = await this.pool.query(
      "select * from uploads where submission_id = $1 and status = 'attached' order by created_at",
      [submissionId]
    );
    return result.rows.map(mapUpload);
  }

  async getTenantStorageBytes(tenantId: string): Promise<number> {
    const result = await this.pool.query(
      "select coalesce(sum(size_bytes), 0)::bigint as total from uploads where tenant_id = $1 and status <> 'deleted'",
      [tenantId]
    );
    return Number(result.rows[0]?.total ?? 0);
  }

  async deleteExpiredUploads(now: Date, limit = 100): Promise<UploadRecord[]> {
    const result = await this.pool.query(
      `with target as (
         select id from uploads
         where status = 'pending' and expires_at <= $1
         order by expires_at asc
         limit $2
         for update skip locked
       ), expired as (
         update uploads u set status = 'deleted'
         from target t
         where u.id = t.id
         returning u.*
       ), queued as (
         insert into upload_deletion_jobs(upload_id, object_key)
         select id, object_key from expired
         on conflict (upload_id) do nothing
         returning 1
       )
       select * from expired`,
      [now, limit]
    );
    return result.rows.map(mapUpload);
  }

  async enqueueUploadDeletion(objectKey: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO upload_deletion_jobs(upload_id, object_key)
       VALUES (gen_random_uuid(), $1)
       ON CONFLICT (upload_id) DO NOTHING`,
      [objectKey]
    );
  }

  async claimUploadDeletionJobs(limit: number, workerId = `worker-${randomUUID()}`, leaseSeconds = 60): Promise<UploadDeletionJob[]> {
    const result = await this.pool.query(
      `with claimed as (
         select upload_id from upload_deletion_jobs
         where (
           status in ('pending', 'failed') and available_at <= now()
         ) or (
           status = 'processing' and (
             (lease_expires_at is not null and lease_expires_at < now())
             or (lease_expires_at is null and updated_at < now() - ($3 || ' seconds')::interval)
           )
         )
         order by available_at asc
         limit $1
         for update skip locked
       )
       update upload_deletion_jobs j
       set status = 'processing', locked_by = $2, lease_id = gen_random_uuid(),
           lease_expires_at = now() + ($3 || ' seconds')::interval, updated_at = now()
       from claimed c
       where j.upload_id = c.upload_id
       returning j.upload_id as "uploadId", j.object_key as "objectKey", j.attempts, j.lease_id as "leaseId"`,
      [limit, workerId, leaseSeconds]
    );
    return result.rows.map((row) => ({
      uploadId: row.uploadId as string,
      objectKey: row.objectKey as string,
      attempts: Number(row.attempts),
      leaseId: row.leaseId as string
    }));
  }

  async markUploadDeleted(uploadId: string, leaseId: string): Promise<boolean> {
    const result = await this.pool.query(
      `update upload_deletion_jobs
       set status = 'deleted', deleted_at = now(), last_error = null,
           locked_by = null, lease_id = null, lease_expires_at = null, updated_at = now()
       where upload_id = $1 and lease_id = $2 and status = 'processing'`,
      [uploadId, leaseId]
    );
    return (result.rowCount ?? 0) === 1;
  }

  async markUploadDeletionFailed(uploadId: string, leaseId: string, attempts: number, error: string): Promise<boolean> {
    const dead = attempts >= 8;
    const delaySeconds = Math.min(3600, 10 * 2 ** Math.max(0, attempts - 1));
    const result = await this.pool.query(
      `update upload_deletion_jobs
       set status = $3, attempts = $4, available_at = now() + ($5 || ' seconds')::interval,
           last_error = $6, locked_by = null, lease_id = null, lease_expires_at = null, updated_at = now()
       where upload_id = $1 and lease_id = $2 and status = 'processing'`,
      [uploadId, leaseId, dead ? "dead" : "failed", attempts, delaySeconds, error.slice(0, 1000)]
    );
    return (result.rowCount ?? 0) === 1;
  }

  async deleteExpiredSubmissions(now: Date): Promise<number> {
    // Attached uploads outlive their own expiry because a submission references
    // them. When the submission expires, transition those uploads to "deleted"
    // in the same statement; the uploads trigger enqueues object deletion.
    const result = await this.pool.query(
      `with expired as (
         update submissions set status = 'deleted', payload = '{}'::jsonb
         where status <> 'deleted' and expires_at <= $1
         returning id
       ), expired_uploads as (
         update uploads u set status = 'deleted'
         from expired e
         where u.submission_id = e.id and u.status = 'attached'
         returning u.id
       )
       select count(*)::int as count from expired`,
      [now]
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
