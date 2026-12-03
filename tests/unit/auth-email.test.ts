import { afterEach, expect, it, vi } from "vitest";
import { sendAuthEmail } from "../../src/modules/auth/auth-email.service.js";
import type { AppConfig } from "../../src/config/env.js";

const config = { OTP_SEND_TO_DISCORD: true, OTP_DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/123/secret", SMTP_TIMEOUT_MS: 1000 } as AppConfig;
const message = { kind: "signup_code", to: "test@example.com", code: "123456", expiresMinutes: 5 } as const;
afterEach(() => vi.unstubAllGlobals());
it("sends OTP directly to Discord with mentions disabled", async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal("fetch", fetch);
  await sendAuthEmail(message, config);
  const body = JSON.parse(fetch.mock.calls[0][1].body);
  expect(body.content).toContain(message.code);
  expect(body.allowed_mentions.parse).toEqual([]);
});
it("rejects untrusted webhook hosts", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await expect(sendAuthEmail(message, { ...config, OTP_DISCORD_WEBHOOK_URL: "https://example.com/api/webhooks/123/secret" })).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});
it("reports Discord delivery failure", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 429 }));
  await expect(sendAuthEmail(message, config)).rejects.toThrow("429");
});
