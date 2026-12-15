import {
  chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, rmdirSync, unlinkSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { DEFAULT_ACCOUNT, isKiroAccountName } from "./accounts.mjs";

const require = createRequire(import.meta.url);
export const STORE_NAME = "accounts.sqlite3";
const oldNames = ["auth.sqlite3", "auth.sqlite"];
const attempted = new Set();

export function storePath(path) {
  return oldNames.includes(basename(path)) ? join(dirname(path), STORE_NAME) : path;
}

export function openDatabase(path, readOnly) {
  const db = process.versions.bun
    ? new (require("bun:sqlite").Database)(path, { readonly: readOnly, create: false })
    : new (require("node:sqlite").DatabaseSync)(path, { readOnly });
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

function sources(root, includeDefault = true) {
  const files = includeDefault
    ? oldNames.map((name) => [DEFAULT_ACCOUNT, join(root, name)]).filter(([, path]) => existsSync(path))
    : [];
  const directory = join(root, "accounts");
  let entries;
  try {
    if (!lstatSync(directory).isDirectory()) return { files };
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.warn("Kiro: could not list old account files; will retry on next startup.");
      return { files, incomplete: true };
    }
    return { files };
  }
  for (const entry of entries) {
    const name = entry.isFile() && /^(.+)\.sqlite3$/.exec(entry.name)?.[1];
    if (name !== DEFAULT_ACCOUNT && isKiroAccountName(name)) files.push([name, join(directory, entry.name)]);
  }
  return { files };
}

function columns(db) {
  return db.prepare("PRAGMA table_info(credentials)").all().map(({ name }) => name).join();
}

function oldRows(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
  if (tables.length !== 1 || tables[0].name !== "credentials" || columns(db) !== "id,value")
    throw new Error("Unrecognized account file");
  const rows = new Map(db.prepare("SELECT id, value FROM credentials").all().map(({ id, value }) => [id, value]));
  if (rows.has("refresh_lease")) {
    let lease;
    try { lease = JSON.parse(rows.get("refresh_lease")); } catch { /* A malformed lease has no owner. */ }
    if (lease?.expiresAt > Date.now()) throw new Error("Account refresh in progress");
    rows.delete("refresh_lease");
  }
  if (!rows.has("active") || [...rows.keys()].some((id) => id !== "active" && id !== "profiles" && !id.startsWith("models:")))
    throw new Error("Unrecognized account rows");
  return rows;
}

// Do not remove an unrelated database, a replaced file, or one still in use by an old client.
function readSource(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile()) throw new Error("Not a regular account file");
  const db = openDatabase(path, true);
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN");
    return { path, stat, rows: oldRows(db) };
  } finally {
    db.close();
  }
}

function removeSource({ path, stat }) {
  const current = lstatSync(path, { bigint: true });
  if (current.dev !== stat.dev || current.ino !== stat.ino || current.mtimeNs !== stat.mtimeNs ||
      current.size !== stat.size || existsSync(`${path}-wal`) || existsSync(`${path}-journal`))
    throw new Error("Source changed during migration");
  unlinkSync(path);
}

function initialize(db, path, legacy, prepareLegacy) {
  const imported = [];
  let retry = false;
  db.exec("BEGIN IMMEDIATE");
  try {
    // Another process may have finished the upgrade while this one waited.
    if (db.prepare("PRAGMA user_version").get().user_version === 0) {
      const layout = columns(db);
      // A user-selected custom path may itself contain the original schema.
      // Convert it in the same transaction, never by renaming over a live DB.
      let original;
      if (layout === "id,value") {
        original = oldRows(db);
        prepareLegacy(original);
        db.exec("DROP TABLE credentials");
      } else if (layout && layout !== "account,id,value") {
        throw new Error("Unrecognized Kiro account database");
      }
      legacy ??= layout ? sources(dirname(path), false) : { files: [] };
      retry = legacy.incomplete;
      db.exec(`CREATE TABLE IF NOT EXISTS credentials (
        account TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY (account, id)
      ) WITHOUT ROWID`);
      const existing = db.prepare("SELECT 1 FROM credentials WHERE account = ? AND id = 'active'");
      const insert = db.prepare("INSERT INTO credentials (account, id, value) VALUES (?, ?, ?)");
      if (original) {
        for (const [id, value] of original) insert.run(DEFAULT_ACCOUNT, id, value);
      }
      for (const [account, source] of legacy.files) {
        // Includes logout tombstones: a retry must never resurrect an old login.
        if (existing.get(account)) continue;
        db.exec("SAVEPOINT import_account");
        try {
          const file = readSource(source);
          prepareLegacy(file.rows);
          for (const [id, value] of file.rows) insert.run(account, id, value);
          imported.push({ path: file.path, stat: file.stat });
        } catch {
          db.exec("ROLLBACK TO import_account");
          retry = true;
          console.warn(`Kiro: skipped the old ${account} account; its file was left untouched. Will retry on next startup.`);
        }
        db.exec("RELEASE import_account");
      }
      if (!retry) db.exec("PRAGMA user_version = 1");
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK");
    throw error;
  }
  if (retry) attempted.add(path);
  for (const file of imported) {
    try {
      removeSource(file);
    } catch (error) {
      if (error.code !== "ENOENT") console.warn("Kiro: account imported, but its old file could not safely be removed.");
    }
  }
  if (imported.length) {
    try { rmdirSync(join(dirname(path), "accounts")); } catch { /* Never remove other files. */ }
  }
}

/** First access imports the old layout. Subsequent reads never enumerate individual databases. */
export function openStore(path, write, prepareLegacy) {
  path = storePath(path);
  let db;
  try {
    const exists = existsSync(path);
    if (exists) {
      db = openDatabase(path, !write);
      const version = db.prepare("PRAGMA user_version").get().user_version;
      if (version === 1 || (version === 0 && attempted.has(path))) {
        if (write) {
          if (process.platform !== "win32" && (lstatSync(path).mode & 0o077)) chmodSync(path, 0o600);
          db.exec("PRAGMA secure_delete = ON");
        }
        return db;
      }
      if (version !== 0) throw new Error("Unsupported Kiro account database version.");
      db.close();
      db = undefined;
    }
    const legacy = basename(path) === STORE_NAME ? sources(dirname(path)) : undefined;
    if (!exists && !write && !legacy?.files.length) return null;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, "a", 0o600));
    chmodSync(path, 0o600);
    db = openDatabase(path, false);
    db.exec("PRAGMA secure_delete = ON");
    initialize(db, path, legacy, prepareLegacy);
    return db;
  } catch (error) {
    db?.close();
    throw error;
  }
}
