-- One immutable encrypted recovery envelope per vault; rotation is not implemented.
CREATE TABLE vault_recovery_envelopes (
    vault_id uuid PRIMARY KEY REFERENCES vaults(id),
    version integer NOT NULL CHECK (version = 1),
    kdf text NOT NULL CHECK (kdf = 'argon2id-v19-m65536-t3-p1'),
    salt bytea NOT NULL CHECK (octet_length(salt) = 16),
    nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
    ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) = 48),
    created_at timestamptz NOT NULL DEFAULT now()
);
