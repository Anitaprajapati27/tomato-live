import { config } from "../../config.js";
import { query } from "../../db/pool.js";
import { hashPassword } from "./password.js";

export async function ensureAdmin() {
  if (!config.ADMIN_EMAIL || !config.ADMIN_PASSWORD) return;
  const hash = await hashPassword(config.ADMIN_PASSWORD);
  await query(
    `INSERT INTO users(role, name, email, password_hash)
     VALUES ('admin', 'Admin', lower($1), $2) ON CONFLICT DO NOTHING`,
    [config.ADMIN_EMAIL, hash]
  );
}