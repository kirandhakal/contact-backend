import { hashPassword } from "../modules/auth/auth.service.js";
import { getConfig } from "./env.js";
import { PostgresStore } from "../common/repositories/postgres.repository.js";

async function main() {
  const config = getConfig();
  const email = config.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  const password = config.SEED_ADMIN_PASSWORD;
  if (!email || !password) {
    throw new Error("Set SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD (8–256 characters) before seeding an administrator.");
  }
  const store = new PostgresStore(config.DATABASE_URL, config.DATA_ENCRYPTION_KEY);
  try {
    const existing = await store.getAdminByEmail(email);
    if (existing) {
      console.log(`Admin ${email} already exists; no changes made.`);
      return;
    }
    await store.createAdmin(email, await hashPassword(password), "sudo", null);
    console.log(`Created sudo admin: ${email}`);
    console.log("Change the seeded password after the first login.");
  } finally {
    await store.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
