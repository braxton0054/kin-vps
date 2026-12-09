CREATE TABLE IF NOT EXISTS saved_commands (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    command    TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
