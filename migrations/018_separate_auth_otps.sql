-- One current OTP per challenge; resending atomically replaces its hash.
-- Lifecycle and retry state remain owned by the authentication challenge.
CREATE TABLE auth_otps (
  challenge_id uuid PRIMARY KEY REFERENCES auth_challenges(id) ON DELETE CASCADE,
  otp_hash text NOT NULL CHECK (otp_hash ~ '^[a-f0-9]{64}$')
);
INSERT INTO auth_otps(challenge_id, otp_hash)
SELECT id, otp_hash FROM auth_challenges;
ALTER TABLE auth_challenges DROP COLUMN otp_hash;
