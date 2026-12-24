import type Database from "better-sqlite3";

export const STORAGE_SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS documents (
  doc_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  file_key TEXT,
  editor_type TEXT,
  root_id TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  page_count INTEGER NOT NULL DEFAULT 0,
  node_count INTEGER NOT NULL DEFAULT 0,
  last_scan_id TEXT,
  crawled_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pages (
  doc_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  name TEXT NOT NULL,
  idx INTEGER NOT NULL DEFAULT 0,
  background_color TEXT,
  node_count INTEGER NOT NULL DEFAULT 0,
  frame_count INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  scanned_at TEXT,
  PRIMARY KEY (doc_id, page_id)
);

CREATE INDEX IF NOT EXISTS idx_pages_doc_idx ON pages(doc_id, idx);

CREATE TABLE IF NOT EXISTS nodes (
  doc_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  parent_id TEXT,
  depth INTEGER NOT NULL DEFAULT 0,
  order_index INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  visible INTEGER NOT NULL DEFAULT 1,
  x REAL NOT NULL DEFAULT 0,
  y REAL NOT NULL DEFAULT 0,
  width REAL NOT NULL DEFAULT 0,
  height REAL NOT NULL DEFAULT 0,
  text_content TEXT,
  component_id TEXT,
  content_hash TEXT NOT NULL DEFAULT '',
  props_json TEXT NOT NULL,
  PRIMARY KEY (doc_id, node_id)
);

CREATE INDEX IF NOT EXISTS idx_nodes_doc_page ON nodes(doc_id, page_id);
CREATE INDEX IF NOT EXISTS idx_nodes_doc_parent ON nodes(doc_id, parent_id, order_index);
CREATE INDEX IF NOT EXISTS idx_nodes_doc_type ON nodes(doc_id, type);
CREATE INDEX IF NOT EXISTS idx_nodes_doc_name ON nodes(doc_id, name);
CREATE INDEX IF NOT EXISTS idx_nodes_doc_component ON nodes(doc_id, component_id);
CREATE INDEX IF NOT EXISTS idx_nodes_doc_hash ON nodes(doc_id, content_hash);

CREATE TABLE IF NOT EXISTS components (
  doc_id TEXT NOT NULL,
  component_id TEXT NOT NULL,
  component_set_id TEXT,
  key TEXT,
  name TEXT NOT NULL,
  description TEXT,
  page_id TEXT NOT NULL,
  remote INTEGER NOT NULL DEFAULT 0,
  props_json TEXT NOT NULL,
  PRIMARY KEY (doc_id, component_id)
);

CREATE INDEX IF NOT EXISTS idx_components_doc ON components(doc_id, name);

CREATE TABLE IF NOT EXISTS component_sets (
  doc_id TEXT NOT NULL,
  set_id TEXT NOT NULL,
  key TEXT,
  name TEXT NOT NULL,
  description TEXT,
  page_id TEXT NOT NULL,
  remote INTEGER NOT NULL DEFAULT 0,
  props_json TEXT NOT NULL,
  PRIMARY KEY (doc_id, set_id)
);

CREATE TABLE IF NOT EXISTS variable_collections (
  doc_id TEXT NOT NULL,
  collection_id TEXT NOT NULL,
  name TEXT NOT NULL,
  key TEXT,
  default_mode_id TEXT NOT NULL,
  remote INTEGER NOT NULL DEFAULT 0,
  props_json TEXT NOT NULL,
  PRIMARY KEY (doc_id, collection_id)
);

CREATE TABLE IF NOT EXISTS variables (
  doc_id TEXT NOT NULL,
  variable_id TEXT NOT NULL,
  collection_id TEXT NOT NULL,
  name TEXT NOT NULL,
  key TEXT,
  resolved_type TEXT NOT NULL,
  remote INTEGER NOT NULL DEFAULT 0,
  props_json TEXT NOT NULL,
  PRIMARY KEY (doc_id, variable_id)
);

CREATE INDEX IF NOT EXISTS idx_variables_doc_col ON variables(doc_id, collection_id);

CREATE TABLE IF NOT EXISTS styles (
  doc_id TEXT NOT NULL,
  style_id TEXT NOT NULL,
  key TEXT,
  name TEXT NOT NULL,
  style_type TEXT NOT NULL,
  description TEXT,
  remote INTEGER NOT NULL DEFAULT 0,
  props_json TEXT NOT NULL,
  PRIMARY KEY (doc_id, style_id)
);

CREATE INDEX IF NOT EXISTS idx_styles_doc_type ON styles(doc_id, style_type);

CREATE TABLE IF NOT EXISTS assets (
  doc_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  page_id TEXT,
  node_id TEXT,
  kind TEXT NOT NULL,
  format TEXT NOT NULL,
  file_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes_size INTEGER NOT NULL DEFAULT 0,
  width REAL,
  height REAL,
  image_hash TEXT,
  created_at TEXT NOT NULL,
  scale REAL,
  PRIMARY KEY (doc_id, asset_id)
);

CREATE INDEX IF NOT EXISTS idx_assets_doc_node ON assets(doc_id, node_id, format);
CREATE INDEX IF NOT EXISTS idx_assets_doc_hash ON assets(doc_id, image_hash);

CREATE TABLE IF NOT EXISTS jobs (
  job_id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL,
  doc_name TEXT,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  batch_size INTEGER NOT NULL DEFAULT 100,
  page_ids_json TEXT,
  page_names_json TEXT,
  total_pages INTEGER NOT NULL DEFAULT 0,
  processed_pages INTEGER NOT NULL DEFAULT 0,
  total_nodes INTEGER NOT NULL DEFAULT 0,
  processed_nodes INTEGER NOT NULL DEFAULT 0,
  current_page_id TEXT,
  current_page_name TEXT,
  error TEXT,
  checkpoint_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_jobs_doc_updated ON jobs(doc_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS snapshots (
  snapshot_id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL,
  job_id TEXT,
  file_path TEXT NOT NULL,
  node_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
`;

export function initializeSchema(db: Database.Database): void {
  db.exec(STORAGE_SCHEMA_SQL);
  addColumnIfMissing(db, "pages", "scanned_at", "TEXT");
  addColumnIfMissing(db, "assets", "scale", "REAL");
}

function addColumnIfMissing(
  db: Database.Database,
  table: string,
  column: string,
  type: string,
): void {
  const columns = db.pragma(`table_info(${table})`) as Array<{ name: string }>;
  if (columns.some((entry) => entry.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
