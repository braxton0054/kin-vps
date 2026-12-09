CREATE TABLE IF NOT EXISTS servers (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    name            TEXT NOT NULL,
    host            TEXT NOT NULL,
    port            INTEGER NOT NULL DEFAULT 22,
    username        TEXT NOT NULL,
    auth            TEXT NOT NULL,
    secret          TEXT NOT NULL,
    passphrase      TEXT,
    host_key_sha256 TEXT,
    created_at      INTEGER NOT NULL
);
