import type { Migration } from './types.js';

/**
 * Maps an HMAC-SHA256 hash of an authenticated SSO/local username (never an
 * email or raw identifier) to the single config UUID that account created, so
 * AIOMUX_ONE_CONFIG_PER_ACCOUNT can be enforced atomically and freed automatically
 * when the user row is deleted.
 */
export const aiomuxSignupOwners: Migration = {
  id: 60,
  name: 'aiomux_signup_owners',
  up: {
    sqlite: `
      CREATE TABLE IF NOT EXISTS aiomux_signup_owners (
        owner_hash TEXT PRIMARY KEY,
        uuid       TEXT NOT NULL REFERENCES users(uuid) ON DELETE CASCADE,
        created_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_aiomux_signup_owners_uuid
        ON aiomux_signup_owners (uuid);
    `,
    postgres: `
      CREATE TABLE IF NOT EXISTS aiomux_signup_owners (
        owner_hash TEXT PRIMARY KEY,
        uuid       TEXT NOT NULL REFERENCES users(uuid) ON DELETE CASCADE,
        created_at BIGINT NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_aiomux_signup_owners_uuid
        ON aiomux_signup_owners (uuid);
    `,
  },
};
