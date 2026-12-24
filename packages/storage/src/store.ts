import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { createWriteStream, mkdirSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  generateId,
  type CrawlBatchPayload,
  type CrawlCheckpoint,
  type CrawlJob,
  type DesignSystemPayload,
  type ExtractedAsset,
  type ExtractedComponent,
  type ExtractedComponentSet,
  type ExtractedDocument,
  type ExtractedNode,
  type ExtractedPage,
  type ExtractedStyle,
  type ExtractedVariable,
  type ExtractedVariableCollection,
  type JobStatus,
  type ScanMode,
} from "@figspec/core";
import { initializeSchema } from "./schema.js";

export interface StorageOptions {
  dataDir?: string;
  dbPath?: string;
}

export interface SnapshotResult {
  snapshotId: string;
  docId: string;
  filePath: string;
  nodeCount: number;
  bytesSize: number;
  createdAt: string;
}

export interface NodeText {
  id: string;
  text: string;
  x: number;
  y: number;
  /** Set when the text or one of its ancestors is hidden. */
  hidden?: true;
}

export interface MainFrame {
  id: string;
  pageId: string;
}

/** Smaller top-level frames are usually icons or notes rather than screens. */
const MAIN_FRAME_MIN_SIZE = 200;

export function resolveDefaultDataDir(): string {
  return process.env.FIGSPEC_DATA_DIR || join(os.homedir(), ".figspec", "data");
}

function sanitizePathSegment(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "item";
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, "\\$&");
}

export class FigspecStorage {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly snapshotsDir: string;
  readonly assetsDir: string;
  private readonly db: Database.Database;

  constructor(options: StorageOptions = {}) {
    this.dataDir = resolve(options.dataDir ?? resolveDefaultDataDir());
    this.snapshotsDir = join(this.dataDir, "snapshots");
    this.assetsDir = join(this.dataDir, "assets");
    this.dbPath = options.dbPath ?? join(this.dataDir, "figspec.sqlite");

    mkdirSync(this.dataDir, { recursive: true });
    mkdirSync(this.snapshotsDir, { recursive: true });
    mkdirSync(this.assetsDir, { recursive: true });
    mkdirSync(dirname(this.dbPath), { recursive: true });

    this.db = new Database(this.dbPath);
    initializeSchema(this.db);
  }

  close(): void {
    this.db.close();
  }

  // ---- Documents ----

  upsertDocument(doc: ExtractedDocument): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO documents (
        doc_id, name, file_key, editor_type, root_id, schema_version,
        page_count, node_count, last_scan_id, crawled_at, created_at, updated_at
      ) VALUES (
        @docId, @name, @fileKey, @editorType, @rootId, @schemaVersion,
        @pageCount, @nodeCount, @lastScanId, @crawledAt, @createdAt, @updatedAt
      )
      ON CONFLICT(doc_id) DO UPDATE SET
        name = excluded.name,
        file_key = COALESCE(excluded.file_key, documents.file_key),
        editor_type = COALESCE(excluded.editor_type, documents.editor_type),
        root_id = excluded.root_id,
        schema_version = excluded.schema_version,
        page_count = excluded.page_count,
        node_count = CASE
          WHEN excluded.node_count > 0 THEN excluded.node_count
          ELSE documents.node_count
        END,
        last_scan_id = COALESCE(excluded.last_scan_id, documents.last_scan_id),
        crawled_at = excluded.crawled_at,
        updated_at = excluded.updated_at
    `);
    stmt.run({
      docId: doc.docId,
      name: doc.name,
      fileKey: doc.fileKey ?? null,
      editorType: doc.editorType ?? null,
      rootId: doc.rootId,
      schemaVersion: doc.schemaVersion,
      pageCount: doc.pageCount,
      nodeCount: doc.nodeCount,
      lastScanId: doc.lastScanId ?? null,
      crawledAt: doc.crawledAt,
      createdAt: now,
      updatedAt: now,
    });
  }

  getDocument(docId: string): ExtractedDocument | null {
    const row = this.db
      .prepare(`SELECT * FROM documents WHERE doc_id = ?`)
      .get(docId) as Record<string, unknown> | undefined;
    return row ? this.mapDocumentRow(row) : null;
  }

  getLatestDocument(): ExtractedDocument | null {
    const row = this.db
      .prepare(`SELECT * FROM documents ORDER BY updated_at DESC LIMIT 1`)
      .get() as Record<string, unknown> | undefined;
    return row ? this.mapDocumentRow(row) : null;
  }

  listDocuments(): ExtractedDocument[] {
    const rows = this.db
      .prepare(`SELECT * FROM documents ORDER BY updated_at DESC`)
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapDocumentRow(r));
  }

  recomputeCounts(docId?: string): void {
    if (docId) {
      this.refreshDocumentCounts(docId);
      return;
    }
    const rows = this.db.prepare(`SELECT doc_id FROM documents`).all() as Array<{ doc_id: string }>;
    for (const row of rows) {
      this.refreshDocumentCounts(row.doc_id);
    }
  }

  private refreshDocumentCounts(docId: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `
        UPDATE pages
        SET node_count = (
          SELECT COUNT(*) FROM nodes
          WHERE nodes.doc_id = pages.doc_id AND nodes.page_id = pages.page_id
        ),
        updated_at = ?
        WHERE doc_id = ?
      `,
      )
      .run(now, docId);

    const pageCount = (
      this.db.prepare(`SELECT COUNT(*) AS c FROM pages WHERE doc_id = ?`).get(docId) as { c: number }
    ).c;
    const nodeCount = (
      this.db.prepare(`SELECT COUNT(*) AS c FROM nodes WHERE doc_id = ?`).get(docId) as { c: number }
    ).c;
    this.db
      .prepare(`UPDATE documents SET page_count = ?, node_count = ?, updated_at = ? WHERE doc_id = ?`)
      .run(pageCount, nodeCount, now, docId);
  }

  private mapDocumentRow(r: Record<string, unknown>): ExtractedDocument {
    return {
      docId: String(r.doc_id),
      name: String(r.name),
      ...(r.file_key ? { fileKey: String(r.file_key) } : {}),
      ...(r.editor_type ? { editorType: String(r.editor_type) } : {}),
      rootId: String(r.root_id),
      schemaVersion: String(r.schema_version),
      pageCount: Number(r.page_count),
      nodeCount: Number(r.node_count),
      crawledAt: String(r.crawled_at),
      ...(r.last_scan_id ? { lastScanId: String(r.last_scan_id) } : {}),
    };
  }

  // ---- Pages ----

  upsertPage(page: ExtractedPage, scannedAt: string | null = null): void {
    this.db
      .prepare(`
        INSERT INTO pages (
          doc_id, page_id, name, idx, background_color, node_count, frame_count, content_hash, updated_at, scanned_at
        ) VALUES (
          @docId, @id, @name, @index, @backgroundColor, @nodeCount, @frameCount, @contentHash, @updatedAt, @scannedAt
        )
        ON CONFLICT(doc_id, page_id) DO UPDATE SET
          name = excluded.name,
          idx = excluded.idx,
          background_color = excluded.background_color,
          node_count = CASE
            WHEN excluded.node_count > 0 THEN excluded.node_count
            ELSE pages.node_count
          END,
          frame_count = CASE
            WHEN excluded.frame_count > 0 THEN excluded.frame_count
            ELSE pages.frame_count
          END,
          content_hash = excluded.content_hash,
          updated_at = excluded.updated_at,
          scanned_at = COALESCE(excluded.scanned_at, pages.scanned_at)
      `)
      .run({
        docId: page.docId,
        id: page.id,
        name: page.name,
        index: page.index,
        backgroundColor: page.backgroundColor ?? null,
        nodeCount: page.nodeCount,
        frameCount: page.frameCount,
        contentHash: page.contentHash,
        updatedAt: new Date().toISOString(),
        scannedAt,
      });
  }

  getPages(docId: string): ExtractedPage[] {
    const rows = this.db
      .prepare(`SELECT * FROM pages WHERE doc_id = ? ORDER BY idx ASC, name ASC`)
      .all(docId) as Record<string, unknown>[];
    return rows.map((r) => this.mapPageRow(r));
  }

  getPage(docId: string, pageId: string): ExtractedPage | null {
    const row = this.db
      .prepare(`SELECT * FROM pages WHERE doc_id = ? AND page_id = ?`)
      .get(docId, pageId) as Record<string, unknown> | undefined;
    return row ? this.mapPageRow(row) : null;
  }

  clearPageNodes(docId: string, pageId: string): void {
    const tx = this.db.transaction(() => {
      this.db.prepare(`DELETE FROM nodes WHERE doc_id = ? AND page_id = ?`).run(docId, pageId);
      this.db.prepare(`DELETE FROM components WHERE doc_id = ? AND page_id = ?`).run(docId, pageId);
      this.db.prepare(`DELETE FROM component_sets WHERE doc_id = ? AND page_id = ?`).run(docId, pageId);
      this.db
        .prepare(
          `UPDATE pages SET node_count = 0, frame_count = 0, updated_at = ? WHERE doc_id = ? AND page_id = ?`,
        )
        .run(new Date().toISOString(), docId, pageId);
    });
    tx();
    this.refreshDocumentCounts(docId);
  }

  private mapPageRow(r: Record<string, unknown>): ExtractedPage {
    return {
      docId: String(r.doc_id),
      id: String(r.page_id),
      name: String(r.name),
      index: Number(r.idx),
      ...(r.background_color ? { backgroundColor: String(r.background_color) } : {}),
      nodeCount: Number(r.node_count),
      frameCount: Number(r.frame_count),
      contentHash: String(r.content_hash),
      ...(r.scanned_at ? { scannedAt: String(r.scanned_at) } : {}),
    };
  }

  // ---- Batch Ingestion ----

  ingestBatch(batch: CrawlBatchPayload): void {
    const upsertNode = this.db.prepare(`
      INSERT INTO nodes (
        doc_id, node_id, page_id, parent_id, depth, order_index,
        name, type, visible, x, y, width, height, text_content,
        component_id, content_hash, props_json
      ) VALUES (
        @docId, @id, @pageId, @parentId, @depth, @orderIndex,
        @name, @type, @visible, @x, @y, @width, @height, @textContent,
        @componentId, @contentHash, @propsJson
      )
      ON CONFLICT(doc_id, node_id) DO UPDATE SET
        page_id = excluded.page_id,
        parent_id = excluded.parent_id,
        depth = excluded.depth,
        order_index = excluded.order_index,
        name = excluded.name,
        type = excluded.type,
        visible = excluded.visible,
        x = excluded.x,
        y = excluded.y,
        width = excluded.width,
        height = excluded.height,
        text_content = excluded.text_content,
        component_id = excluded.component_id,
        content_hash = excluded.content_hash,
        props_json = excluded.props_json
    `);

    const upsertComponent = this.db.prepare(`
      INSERT INTO components (
        doc_id, component_id, component_set_id, key, name, description, page_id, remote, props_json
      ) VALUES (
        @docId, @id, @componentSetId, @key, @name, @description, @pageId, @remote, @propsJson
      )
      ON CONFLICT(doc_id, component_id) DO UPDATE SET
        component_set_id = excluded.component_set_id,
        key = excluded.key,
        name = excluded.name,
        description = excluded.description,
        page_id = excluded.page_id,
        remote = excluded.remote,
        props_json = excluded.props_json
    `);

    const upsertComponentSet = this.db.prepare(`
      INSERT INTO component_sets (
        doc_id, set_id, key, name, description, page_id, remote, props_json
      ) VALUES (
        @docId, @id, @key, @name, @description, @pageId, @remote, @propsJson
      )
      ON CONFLICT(doc_id, set_id) DO UPDATE SET
        key = excluded.key,
        name = excluded.name,
        description = excluded.description,
        page_id = excluded.page_id,
        remote = excluded.remote,
        props_json = excluded.props_json
    `);

    const tx = this.db.transaction(() => {
      if (batch.page) {
        // A selection scan refreshes only part of the page, so the page keeps its older scan date.
        const partial = batch.checkpoint?.mode === "selection";
        this.upsertPage(batch.page, partial ? null : new Date().toISOString());
      }

      for (const node of batch.nodes) {
        upsertNode.run({
          docId: batch.docId,
          id: node.id,
          pageId: node.pageId,
          parentId: node.parentId,
          depth: node.depth,
          orderIndex: node.orderIndex,
          name: node.name,
          type: node.type,
          visible: node.visible ? 1 : 0,
          x: node.bbox.x,
          y: node.bbox.y,
          width: node.bbox.width,
          height: node.bbox.height,
          textContent: node.text?.characters ?? null,
          componentId: node.componentId ?? null,
          contentHash: node.contentHash,
          propsJson: JSON.stringify(node),
        });
      }

      if (batch.components?.length) {
        for (const c of batch.components) {
          upsertComponent.run({
            docId: batch.docId,
            id: c.id,
            componentSetId: c.componentSetId ?? null,
            key: c.key ?? null,
            name: c.name,
            description: c.description ?? null,
            pageId: c.pageId,
            remote: c.remote ? 1 : 0,
            propsJson: JSON.stringify(c),
          });
        }
      }

      if (batch.componentSets?.length) {
        for (const cs of batch.componentSets) {
          upsertComponentSet.run({
            docId: batch.docId,
            id: cs.id,
            key: cs.key ?? null,
            name: cs.name,
            description: cs.description ?? null,
            pageId: cs.pageId,
            remote: cs.remote ? 1 : 0,
            propsJson: JSON.stringify(cs),
          });
        }
      }

      if (batch.checkpoint) {
        this.updateJob(batch.jobId, {
          processedNodes: batch.checkpoint.processedNodes,
          processedPages: batch.checkpoint.processedPages,
          totalPages: batch.checkpoint.totalPages,
          totalNodes: batch.checkpoint.estimatedTotalNodes,
          currentPageId: batch.checkpoint.currentPageId,
          checkpoint: batch.checkpoint,
        });
      }

      this.refreshDocumentCounts(batch.docId);
    });

    tx();
  }

  ingestDesignSystem(payload: DesignSystemPayload): void {
    const upsertCollection = this.db.prepare(`
      INSERT INTO variable_collections (
        doc_id, collection_id, name, key, default_mode_id, remote, props_json
      ) VALUES (
        @docId, @id, @name, @key, @defaultModeId, @remote, @propsJson
      )
      ON CONFLICT(doc_id, collection_id) DO UPDATE SET
        name = excluded.name,
        key = excluded.key,
        default_mode_id = excluded.default_mode_id,
        remote = excluded.remote,
        props_json = excluded.props_json
    `);

    const upsertVariable = this.db.prepare(`
      INSERT INTO variables (
        doc_id, variable_id, collection_id, name, key, resolved_type, remote, props_json
      ) VALUES (
        @docId, @id, @collectionId, @name, @key, @resolvedType, @remote, @propsJson
      )
      ON CONFLICT(doc_id, variable_id) DO UPDATE SET
        collection_id = excluded.collection_id,
        name = excluded.name,
        key = excluded.key,
        resolved_type = excluded.resolved_type,
        remote = excluded.remote,
        props_json = excluded.props_json
    `);

    const upsertStyle = this.db.prepare(`
      INSERT INTO styles (
        doc_id, style_id, key, name, style_type, description, remote, props_json
      ) VALUES (
        @docId, @id, @key, @name, @styleType, @description, @remote, @propsJson
      )
      ON CONFLICT(doc_id, style_id) DO UPDATE SET
        key = excluded.key,
        name = excluded.name,
        style_type = excluded.style_type,
        description = excluded.description,
        remote = excluded.remote,
        props_json = excluded.props_json
    `);

    const tx = this.db.transaction(() => {
      for (const vc of payload.variableCollections) {
        upsertCollection.run({
          docId: payload.docId,
          id: vc.id,
          name: vc.name,
          key: vc.key ?? null,
          defaultModeId: vc.defaultModeId,
          remote: vc.remote ? 1 : 0,
          propsJson: JSON.stringify(vc),
        });
      }
      for (const v of payload.variables) {
        upsertVariable.run({
          docId: payload.docId,
          id: v.id,
          collectionId: v.collectionId,
          name: v.name,
          key: v.key ?? null,
          resolvedType: v.resolvedType,
          remote: v.remote ? 1 : 0,
          propsJson: JSON.stringify(v),
        });
      }
      for (const s of payload.styles) {
        upsertStyle.run({
          docId: payload.docId,
          id: s.id,
          key: s.key ?? null,
          name: s.name,
          styleType: s.styleType,
          description: s.description ?? null,
          remote: s.remote ? 1 : 0,
          propsJson: JSON.stringify(s),
        });
      }
    });

    tx();
  }

  // ---- Node Queries ----

  getNode(docId: string, nodeId: string): ExtractedNode | null {
    const row = this.db
      .prepare(`SELECT props_json FROM nodes WHERE doc_id = ? AND node_id = ?`)
      .get(docId, nodeId) as { props_json: string } | undefined;
    return row ? (JSON.parse(row.props_json) as ExtractedNode) : null;
  }

  getNodeChildren(
    docId: string,
    parentId: string,
    opts: { limit?: number; offset?: number } = {},
  ): ExtractedNode[] {
    const limit = opts.limit ?? 500;
    const offset = opts.offset ?? 0;
    const rows = this.db
      .prepare(
        `SELECT props_json FROM nodes WHERE doc_id = ? AND parent_id = ? ORDER BY order_index ASC LIMIT ? OFFSET ?`,
      )
      .all(docId, parentId, limit, offset) as { props_json: string }[];
    return rows.map((r) => JSON.parse(r.props_json) as ExtractedNode);
  }

  getNodesByPage(
    docId: string,
    pageId: string,
    opts: { maxDepth?: number; limit?: number; offset?: number } = {},
  ): ExtractedNode[] {
    const limit = opts.limit ?? 5000;
    const offset = opts.offset ?? 0;
    if (typeof opts.maxDepth === "number") {
      const rows = this.db
        .prepare(
          `SELECT props_json FROM nodes WHERE doc_id = ? AND page_id = ? AND depth <= ? ORDER BY depth ASC, order_index ASC LIMIT ? OFFSET ?`,
        )
        .all(docId, pageId, opts.maxDepth, limit, offset) as { props_json: string }[];
      return rows.map((r) => JSON.parse(r.props_json) as ExtractedNode);
    }
    const rows = this.db
      .prepare(
        `SELECT props_json FROM nodes WHERE doc_id = ? AND page_id = ? ORDER BY depth ASC, order_index ASC LIMIT ? OFFSET ?`,
      )
      .all(docId, pageId, limit, offset) as { props_json: string }[];
    return rows.map((r) => JSON.parse(r.props_json) as ExtractedNode);
  }

  getAllFrames(docId: string, pageId?: string): ExtractedNode[] {
    const sql = pageId
      ? `SELECT props_json FROM nodes WHERE doc_id = ? AND page_id = ? AND type IN ('FRAME', 'SECTION', 'COMPONENT', 'COMPONENT_SET') ORDER BY depth ASC, order_index ASC`
      : `SELECT props_json FROM nodes WHERE doc_id = ? AND type IN ('FRAME', 'SECTION', 'COMPONENT', 'COMPONENT_SET') ORDER BY page_id ASC, depth ASC, order_index ASC`;
    const rows = (pageId
      ? this.db.prepare(sql).all(docId, pageId)
      : this.db.prepare(sql).all(docId)) as { props_json: string }[];
    return rows.map((r) => JSON.parse(r.props_json) as ExtractedNode);
  }

  /** Screens on the canvas: large frames at page level or directly inside sections. */
  getMainFrames(
    docId: string,
    opts: { pageIds?: string[]; limit: number },
  ): { frames: MainFrame[]; total: number } {
    const rows = this.db
      .prepare(
        `SELECT n.node_id AS id, n.page_id AS pageId
         FROM nodes n
         LEFT JOIN nodes parent ON parent.doc_id = n.doc_id AND parent.node_id = n.parent_id
         WHERE n.doc_id = @docId AND n.type = 'FRAME' AND n.visible = 1
           AND n.width >= @min AND n.height >= @min
           AND (n.parent_id IS NULL OR parent.type = 'SECTION')
         ORDER BY n.depth ASC, n.order_index ASC`,
      )
      .all({ docId, min: MAIN_FRAME_MIN_SIZE }) as MainFrame[];

    const byPage = new Map<string, MainFrame[]>();
    for (const row of rows) {
      if (opts.pageIds && !opts.pageIds.includes(row.pageId)) continue;
      const queue = byPage.get(row.pageId);
      if (queue) queue.push(row);
      else byPage.set(row.pageId, [row]);
    }
    // Take frames page by page in turn, so one large page cannot use up the whole limit.
    const queues = [...byPage.values()];
    const total = queues.reduce((sum, queue) => sum + queue.length, 0);
    const frames: MainFrame[] = [];
    for (let i = 0; frames.length < Math.min(total, opts.limit); i++) {
      for (const queue of queues) {
        if (queue[i] && frames.length < opts.limit) frames.push(queue[i]!);
      }
    }
    return { frames, total };
  }

  /** All text below a node (or page), in layer order. */
  getTexts(docId: string, rootId: string): NodeText[] {
    const rows = this.db
      .prepare(
        // Ordering the queue by level DESC makes SQLite walk the tree depth-first.
        // Without the forced index it rescans the whole document at every step.
        `WITH RECURSIVE tree(node_id, level, order_index, type, text_content, x, y, visible) AS (
           SELECT node_id, 0, order_index, type, text_content, x, y, visible
           FROM nodes
           WHERE doc_id = @docId AND node_id = @rootId
           UNION ALL
           SELECT node_id, 0, order_index, type, text_content, x, y, visible
           FROM nodes INDEXED BY idx_nodes_doc_parent
           WHERE doc_id = @docId AND parent_id IS NULL AND page_id = @rootId
           UNION ALL
           SELECT n.node_id, tree.level + 1, n.order_index, n.type, n.text_content, n.x, n.y,
                  tree.visible AND n.visible
           FROM tree CROSS JOIN nodes n INDEXED BY idx_nodes_doc_parent
             ON n.doc_id = @docId AND n.parent_id = tree.node_id
           ORDER BY 2 DESC, 3 ASC
         )
         SELECT node_id AS id, text_content AS text, x, y, visible
         FROM tree WHERE type = 'TEXT' AND text_content <> ''`,
      )
      .all({ docId, rootId }) as Array<Omit<NodeText, "hidden"> & { visible: number }>;
    return rows.map(({ visible, ...text }) => ({ ...text, ...(visible ? {} : { hidden: true }) }));
  }

  searchNodes(
    docId: string,
    query: string,
    opts: { type?: string; pageId?: string; limit?: number; offset?: number } = {},
  ): ExtractedNode[] {
    const q = `%${escapeLike(query.toLowerCase())}%`;
    const limit = Math.min(opts.limit ?? 50, 500);
    const offset = opts.offset ?? 0;
    const clauses = [
      `doc_id = @docId`,
      `(LOWER(name) LIKE @q ESCAPE '\\' OR LOWER(COALESCE(text_content, '')) LIKE @q ESCAPE '\\' OR LOWER(node_id) LIKE @q ESCAPE '\\')`,
    ];
    const params: Record<string, unknown> = { docId, q, limit, offset };
    if (opts.type) {
      clauses.push(`type = @type`);
      params.type = opts.type;
    }
    if (opts.pageId) {
      clauses.push(`page_id = @pageId`);
      params.pageId = opts.pageId;
    }
    const sql = `SELECT props_json FROM nodes WHERE ${clauses.join(" AND ")} ORDER BY depth ASC, order_index ASC LIMIT @limit OFFSET @offset`;
    const rows = this.db.prepare(sql).all(params) as { props_json: string }[];
    return rows.map((r) => JSON.parse(r.props_json) as ExtractedNode);
  }

  findNodesByType(
    docId: string,
    type: string,
    opts: { pageId?: string; limit?: number; offset?: number } = {},
  ): ExtractedNode[] {
    const limit = Math.min(opts.limit ?? 100, 1000);
    const offset = opts.offset ?? 0;
    const rows = (opts.pageId
      ? this.db
          .prepare(
            `SELECT props_json FROM nodes WHERE doc_id = ? AND type = ? AND page_id = ? ORDER BY depth ASC, order_index ASC LIMIT ? OFFSET ?`,
          )
          .all(docId, type, opts.pageId, limit, offset)
      : this.db
          .prepare(
            `SELECT props_json FROM nodes WHERE doc_id = ? AND type = ? ORDER BY page_id ASC, depth ASC, order_index ASC LIMIT ? OFFSET ?`,
          )
          .all(docId, type, limit, offset)) as { props_json: string }[];
    return rows.map((r) => JSON.parse(r.props_json) as ExtractedNode);
  }

  findNodesByName(
    docId: string,
    name: string,
    opts: { exact?: boolean; pageId?: string; limit?: number; offset?: number } = {},
  ): ExtractedNode[] {
    const limit = Math.min(opts.limit ?? 100, 1000);
    const offset = opts.offset ?? 0;
    const matchClause = opts.exact
      ? `LOWER(name) = LOWER(@name)`
      : `LOWER(name) LIKE @pattern ESCAPE '\\'`;
    const clauses = [`doc_id = @docId`, matchClause];
    const params: Record<string, unknown> = {
      docId,
      name,
      pattern: `%${escapeLike(name.toLowerCase())}%`,
      limit,
      offset,
    };
    if (opts.pageId) {
      clauses.push(`page_id = @pageId`);
      params.pageId = opts.pageId;
    }
    const rows = this.db
      .prepare(
        `SELECT props_json FROM nodes WHERE ${clauses.join(" AND ")} ORDER BY depth ASC, order_index ASC LIMIT @limit OFFSET @offset`,
      )
      .all(params) as { props_json: string }[];
    return rows.map((r) => JSON.parse(r.props_json) as ExtractedNode);
  }

  getAllNodes(docId: string, pageId?: string): ExtractedNode[] {
    const out: ExtractedNode[] = [];
    for (const chunk of this.streamNodes(docId, 500, pageId)) {
      out.push(...chunk);
    }
    return out;
  }

  *streamNodes(docId: string, batchSize = 500, pageId?: string): Generator<ExtractedNode[]> {
    let lastRowId = 0;
    while (true) {
      const rows = (pageId
        ? this.db
            .prepare(
              `SELECT rowid, props_json FROM nodes WHERE doc_id = ? AND page_id = ? AND rowid > ? ORDER BY rowid ASC LIMIT ?`,
            )
            .all(docId, pageId, lastRowId, batchSize)
        : this.db
            .prepare(
              `SELECT rowid, props_json FROM nodes WHERE doc_id = ? AND rowid > ? ORDER BY rowid ASC LIMIT ?`,
            )
            .all(docId, lastRowId, batchSize)) as Array<{ rowid: number; props_json: string }>;

      if (rows.length === 0) break;
      lastRowId = rows[rows.length - 1]!.rowid;
      yield rows.map((r) => JSON.parse(r.props_json) as ExtractedNode);
      if (rows.length < batchSize) break;
    }
  }

  // ---- Design System Queries ----

  getAllComponents(docId: string): ExtractedComponent[] {
    const rows = this.db
      .prepare(`SELECT props_json FROM components WHERE doc_id = ? ORDER BY name ASC`)
      .all(docId) as { props_json: string }[];
    return rows.map((r) => JSON.parse(r.props_json) as ExtractedComponent);
  }

  getComponent(docId: string, componentId: string): ExtractedComponent | null {
    const row = this.db
      .prepare(`SELECT props_json FROM components WHERE doc_id = ? AND component_id = ?`)
      .get(docId, componentId) as { props_json: string } | undefined;
    return row ? (JSON.parse(row.props_json) as ExtractedComponent) : null;
  }

  getAllComponentSets(docId: string): ExtractedComponentSet[] {
    const rows = this.db
      .prepare(`SELECT props_json FROM component_sets WHERE doc_id = ? ORDER BY name ASC`)
      .all(docId) as { props_json: string }[];
    return rows.map((r) => JSON.parse(r.props_json) as ExtractedComponentSet);
  }

  getComponentSet(docId: string, setId: string): ExtractedComponentSet | null {
    const row = this.db
      .prepare(`SELECT props_json FROM component_sets WHERE doc_id = ? AND set_id = ?`)
      .get(docId, setId) as { props_json: string } | undefined;
    return row ? (JSON.parse(row.props_json) as ExtractedComponentSet) : null;
  }

  getComponentInstances(
    docId: string,
    componentId?: string,
    opts: { limit?: number; offset?: number } = {},
  ): ExtractedNode[] {
    let sql = componentId
      ? `SELECT props_json FROM nodes WHERE doc_id = ? AND type = 'INSTANCE' AND component_id = ?`
      : `SELECT props_json FROM nodes WHERE doc_id = ? AND type = 'INSTANCE'`;
    const params: Array<string | number> = componentId ? [docId, componentId] : [docId];
    if (opts.limit !== undefined) {
      sql += ` LIMIT ?`;
      params.push(opts.limit);
      if (opts.offset !== undefined) {
        sql += ` OFFSET ?`;
        params.push(opts.offset);
      }
    }
    const rows = this.db.prepare(sql).all(...params) as { props_json: string }[];
    return rows.map((r) => JSON.parse(r.props_json) as ExtractedNode);
  }

  getAllVariableCollections(docId: string): ExtractedVariableCollection[] {
    const rows = this.db
      .prepare(`SELECT props_json FROM variable_collections WHERE doc_id = ? ORDER BY name ASC`)
      .all(docId) as { props_json: string }[];
    return rows.map((r) => JSON.parse(r.props_json) as ExtractedVariableCollection);
  }

  getAllVariables(docId: string, collectionId?: string): ExtractedVariable[] {
    const rows = (collectionId
      ? this.db
          .prepare(`SELECT props_json FROM variables WHERE doc_id = ? AND collection_id = ? ORDER BY name ASC`)
          .all(docId, collectionId)
      : this.db
          .prepare(`SELECT props_json FROM variables WHERE doc_id = ? ORDER BY name ASC`)
          .all(docId)) as { props_json: string }[];
    return rows.map((r) => JSON.parse(r.props_json) as ExtractedVariable);
  }

  getAllStyles(docId: string, styleType?: string): ExtractedStyle[] {
    const rows = (styleType
      ? this.db
          .prepare(`SELECT props_json FROM styles WHERE doc_id = ? AND style_type = ? ORDER BY name ASC`)
          .all(docId, styleType)
      : this.db
          .prepare(`SELECT props_json FROM styles WHERE doc_id = ? ORDER BY style_type ASC, name ASC`)
          .all(docId)) as { props_json: string }[];
    return rows.map((r) => JSON.parse(r.props_json) as ExtractedStyle);
  }

  // ---- Assets ----

  async saveAsset(
    docId: string,
    input: {
      assetId?: string;
      pageId?: string;
      nodeId?: string;
      kind: "png" | "svg" | "image";
      format: "PNG" | "SVG" | "IMAGE";
      bytes: Buffer | Uint8Array | string;
      width?: number;
      height?: number;
      imageHash?: string;
      scale?: number;
    },
  ): Promise<ExtractedAsset> {
    const buf =
      typeof input.bytes === "string"
        ? Buffer.from(input.bytes, "utf8")
        : Buffer.from(input.bytes);
    const sha256 = createHash("sha256").update(buf).digest("hex");
    const ext = input.format === "SVG" ? "svg" : input.format === "PNG" ? "png" : "bin";
    const assetId =
      input.assetId ??
      (input.nodeId
        ? `${sanitizePathSegment(input.nodeId)}_${input.format.toLowerCase()}`
        : `img_${sha256.slice(0, 16)}`);
    const docAssetsDir = join(this.assetsDir, sanitizePathSegment(docId));
    mkdirSync(docAssetsDir, { recursive: true });
    const filePath = join(docAssetsDir, `${sanitizePathSegment(assetId)}.${ext}`);
    await writeFile(filePath, buf);

    const createdAt = new Date().toISOString();
    const record: ExtractedAsset = {
      docId,
      assetId,
      ...(input.pageId ? { pageId: input.pageId } : {}),
      ...(input.nodeId ? { nodeId: input.nodeId } : {}),
      kind: input.kind,
      format: input.format,
      filePath,
      sha256,
      bytesSize: buf.byteLength,
      ...(input.width !== undefined ? { width: input.width } : {}),
      ...(input.height !== undefined ? { height: input.height } : {}),
      ...(input.imageHash ? { imageHash: input.imageHash } : {}),
      ...(input.scale !== undefined ? { scale: input.scale } : {}),
      createdAt,
    };

    this.db
      .prepare(`
        INSERT INTO assets (
          doc_id, asset_id, page_id, node_id, kind, format,
          file_path, sha256, bytes_size, width, height, image_hash, created_at, scale
        ) VALUES (
          @docId, @assetId, @pageId, @nodeId, @kind, @format,
          @filePath, @sha256, @bytesSize, @width, @height, @imageHash, @createdAt, @scale
        )
        ON CONFLICT(doc_id, asset_id) DO UPDATE SET
          page_id = COALESCE(excluded.page_id, assets.page_id),
          node_id = COALESCE(excluded.node_id, assets.node_id),
          file_path = excluded.file_path,
          sha256 = excluded.sha256,
          bytes_size = excluded.bytes_size,
          width = COALESCE(excluded.width, assets.width),
          height = COALESCE(excluded.height, assets.height),
          image_hash = COALESCE(excluded.image_hash, assets.image_hash),
          created_at = excluded.created_at,
          scale = excluded.scale
      `)
      .run({
        docId: record.docId,
        assetId: record.assetId,
        pageId: record.pageId ?? null,
        nodeId: record.nodeId ?? null,
        kind: record.kind,
        format: record.format,
        filePath: record.filePath,
        sha256: record.sha256,
        bytesSize: record.bytesSize,
        width: record.width ?? null,
        height: record.height ?? null,
        imageHash: record.imageHash ?? null,
        createdAt: record.createdAt,
        scale: record.scale ?? null,
      });

    return record;
  }

  findAssetByNode(docId: string, nodeId: string, format?: string): ExtractedAsset | null {
    const row = (format
      ? this.db
          .prepare(`SELECT * FROM assets WHERE doc_id = ? AND node_id = ? AND format = ? ORDER BY created_at DESC LIMIT 1`)
          .get(docId, nodeId, format)
      : this.db
          .prepare(`SELECT * FROM assets WHERE doc_id = ? AND node_id = ? ORDER BY created_at DESC LIMIT 1`)
          .get(docId, nodeId)) as Record<string, unknown> | undefined;
    return row ? this.mapAssetRow(row) : null;
  }

  listAssets(docId: string, opts: { kind?: string; pageId?: string } = {}): ExtractedAsset[] {
    const clauses = [`doc_id = @docId`];
    const params: Record<string, unknown> = { docId };
    if (opts.kind) {
      clauses.push(`kind = @kind`);
      params.kind = opts.kind;
    }
    if (opts.pageId) {
      clauses.push(`page_id = @pageId`);
      params.pageId = opts.pageId;
    }
    const rows = this.db
      .prepare(`SELECT * FROM assets WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC`)
      .all(params) as Record<string, unknown>[];
    return rows.map((r) => this.mapAssetRow(r));
  }

  private mapAssetRow(r: Record<string, unknown>): ExtractedAsset {
    return {
      docId: String(r.doc_id),
      assetId: String(r.asset_id),
      ...(r.page_id ? { pageId: String(r.page_id) } : {}),
      ...(r.node_id ? { nodeId: String(r.node_id) } : {}),
      kind: String(r.kind) as ExtractedAsset["kind"],
      format: String(r.format) as ExtractedAsset["format"],
      filePath: String(r.file_path),
      sha256: String(r.sha256),
      bytesSize: Number(r.bytes_size),
      ...(r.width !== null && r.width !== undefined ? { width: Number(r.width) } : {}),
      ...(r.height !== null && r.height !== undefined ? { height: Number(r.height) } : {}),
      ...(r.image_hash ? { imageHash: String(r.image_hash) } : {}),
      ...(r.scale !== null && r.scale !== undefined ? { scale: Number(r.scale) } : {}),
      createdAt: String(r.created_at),
    };
  }

  // ---- Jobs & Checkpoints ----

  createJob(input: {
    jobId?: string;
    docId: string;
    docName?: string;
    mode: ScanMode;
    status?: JobStatus;
    batchSize?: number;
    pageIds?: string[];
    pageNames?: string[];
    totalPages?: number;
    totalNodes?: number;
  }): CrawlJob {
    const now = new Date().toISOString();
    const job: CrawlJob = {
      jobId: input.jobId ?? generateId("job"),
      docId: input.docId,
      docName: input.docName,
      mode: input.mode,
      status: input.status ?? "queued",
      batchSize: input.batchSize ?? 100,
      pageIds: input.pageIds,
      pageNames: input.pageNames,
      totalPages: input.totalPages ?? 0,
      processedPages: 0,
      totalNodes: input.totalNodes ?? 0,
      processedNodes: 0,
      currentPageId: null,
      currentPageName: null,
      error: null,
      checkpoint: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };

    this.db
      .prepare(`
        INSERT INTO jobs (
          job_id, doc_id, doc_name, mode, status, batch_size,
          page_ids_json, page_names_json, total_pages, processed_pages,
          total_nodes, processed_nodes, current_page_id, current_page_name,
          error, checkpoint_json, created_at, updated_at, completed_at
        ) VALUES (
          @jobId, @docId, @docName, @mode, @status, @batchSize,
          @pageIdsJson, @pageNamesJson, @totalPages, @processedPages,
          @totalNodes, @processedNodes, @currentPageId, @currentPageName,
          @error, @checkpointJson, @createdAt, @updatedAt, @completedAt
        )
      `)
      .run({
        jobId: job.jobId,
        docId: job.docId,
        docName: job.docName ?? null,
        mode: job.mode,
        status: job.status,
        batchSize: job.batchSize,
        pageIdsJson: job.pageIds ? JSON.stringify(job.pageIds) : null,
        pageNamesJson: job.pageNames ? JSON.stringify(job.pageNames) : null,
        totalPages: job.totalPages,
        processedPages: job.processedPages,
        totalNodes: job.totalNodes,
        processedNodes: job.processedNodes,
        currentPageId: null,
        currentPageName: null,
        error: null,
        checkpointJson: null,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        completedAt: null,
      });

    return job;
  }

  getJob(jobId: string): CrawlJob | null {
    const row = this.db
      .prepare(`SELECT * FROM jobs WHERE job_id = ?`)
      .get(jobId) as Record<string, unknown> | undefined;
    return row ? this.mapJobRow(row) : null;
  }

  listJobs(docId?: string, limit = 50): CrawlJob[] {
    const rows = (docId
      ? this.db
          .prepare(`SELECT * FROM jobs WHERE doc_id = ? ORDER BY updated_at DESC LIMIT ?`)
          .all(docId, limit)
      : this.db
          .prepare(`SELECT * FROM jobs ORDER BY updated_at DESC LIMIT ?`)
          .all(limit)) as Record<string, unknown>[];
    return rows.map((r) => this.mapJobRow(r));
  }

  getLatestJob(docId?: string): CrawlJob | null {
    const jobs = this.listJobs(docId, 1);
    return jobs[0] ?? null;
  }

  getResumableJob(docId?: string): CrawlJob | null {
    const row = (docId
      ? this.db
          .prepare(
            `SELECT * FROM jobs WHERE doc_id = ? AND status IN ('paused', 'running', 'queued', 'failed') ORDER BY updated_at DESC LIMIT 1`,
          )
          .get(docId)
      : this.db
          .prepare(
            `SELECT * FROM jobs WHERE status IN ('paused', 'running', 'queued', 'failed') ORDER BY updated_at DESC LIMIT 1`,
          )
          .get()) as Record<string, unknown> | undefined;
    return row ? this.mapJobRow(row) : null;
  }

  updateJob(
    jobId: string,
    patch: Partial<{
      docName: string;
      status: JobStatus;
      totalPages: number;
      processedPages: number;
      totalNodes: number;
      processedNodes: number;
      currentPageId: string | null;
      currentPageName: string | null;
      error: string | null;
      checkpoint: CrawlCheckpoint | null;
      completedAt: string | null;
    }>,
  ): CrawlJob | null {
    const existing = this.getJob(jobId);
    if (!existing) return null;
    const now = new Date().toISOString();
    const updated: CrawlJob = {
      ...existing,
      ...patch,
      updatedAt: now,
    };

    this.db
      .prepare(`
        UPDATE jobs SET
          doc_name = @docName,
          status = @status,
          total_pages = @totalPages,
          processed_pages = @processedPages,
          total_nodes = @totalNodes,
          processed_nodes = @processedNodes,
          current_page_id = @currentPageId,
          current_page_name = @currentPageName,
          error = @error,
          checkpoint_json = @checkpointJson,
          updated_at = @updatedAt,
          completed_at = @completedAt
        WHERE job_id = @jobId
      `)
      .run({
        jobId,
        docName: updated.docName ?? null,
        status: updated.status,
        totalPages: updated.totalPages,
        processedPages: updated.processedPages,
        totalNodes: updated.totalNodes,
        processedNodes: updated.processedNodes,
        currentPageId: updated.currentPageId ?? null,
        currentPageName: updated.currentPageName ?? null,
        error: updated.error ?? null,
        checkpointJson: updated.checkpoint ? JSON.stringify(updated.checkpoint) : null,
        updatedAt: updated.updatedAt,
        completedAt: updated.completedAt ?? null,
      });

    return updated;
  }

  private mapJobRow(r: Record<string, unknown>): CrawlJob {
    return {
      jobId: String(r.job_id),
      docId: String(r.doc_id),
      ...(r.doc_name ? { docName: String(r.doc_name) } : {}),
      mode: String(r.mode) as ScanMode,
      status: String(r.status) as JobStatus,
      batchSize: Number(r.batch_size),
      ...(r.page_ids_json ? { pageIds: JSON.parse(String(r.page_ids_json)) as string[] } : {}),
      ...(r.page_names_json ? { pageNames: JSON.parse(String(r.page_names_json)) as string[] } : {}),
      totalPages: Number(r.total_pages),
      processedPages: Number(r.processed_pages),
      totalNodes: Number(r.total_nodes),
      processedNodes: Number(r.processed_nodes),
      currentPageId: r.current_page_id ? String(r.current_page_id) : null,
      currentPageName: r.current_page_name ? String(r.current_page_name) : null,
      error: r.error ? String(r.error) : null,
      checkpoint: r.checkpoint_json
        ? (JSON.parse(String(r.checkpoint_json)) as CrawlCheckpoint)
        : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      completedAt: r.completed_at ? String(r.completed_at) : null,
    };
  }

  // ---- Streaming JSON Snapshot Export ----

  async exportDocumentSnapshotStream(
    docId: string,
    outputPath?: string,
    jobId?: string,
  ): Promise<SnapshotResult> {
    const doc = this.getDocument(docId);
    if (!doc) {
      throw new Error(`Document '${docId}' not found in local storage.`);
    }

    const docSnapDir = join(this.snapshotsDir, sanitizePathSegment(docId));
    mkdirSync(docSnapDir, { recursive: true });
    const snapshotId = generateId("snap");
    const filePath = resolve(outputPath ?? join(docSnapDir, `${snapshotId}.json`));
    mkdirSync(dirname(filePath), { recursive: true });

    const pages = this.getPages(docId);
    const components = this.getAllComponents(docId);
    const componentSets = this.getAllComponentSets(docId);
    const variableCollections = this.getAllVariableCollections(docId);
    const variables = this.getAllVariables(docId);
    const styles = this.getAllStyles(docId);
    const assets = this.listAssets(docId);

    const stream = createWriteStream(filePath, { encoding: "utf8" });

    const writeChunk = (text: string): Promise<void> =>
      new Promise((resolveWrite, rejectWrite) => {
        if (!stream.write(text)) {
          stream.once("drain", resolveWrite);
          stream.once("error", rejectWrite);
        } else {
          resolveWrite();
        }
      });

    let totalWrittenNodes = 0;

    try {
      await writeChunk("{\n");
      await writeChunk(`  "document": ${JSON.stringify(doc, null, 2).replace(/\n/g, "\n  ")},\n`);
      await writeChunk(`  "pages": ${JSON.stringify(pages, null, 2).replace(/\n/g, "\n  ")},\n`);
      await writeChunk(
        `  "designSystem": ${JSON.stringify(
          { components, componentSets, variableCollections, variables, styles },
          null,
          2,
        ).replace(/\n/g, "\n  ")},\n`,
      );
      await writeChunk(`  "assets": ${JSON.stringify(assets, null, 2).replace(/\n/g, "\n  ")},\n`);
      await writeChunk(`  "nodes": [\n`);

      let isFirstNode = true;
      for (const batch of this.streamNodes(docId, 500)) {
        for (const node of batch) {
          const prefix = isFirstNode ? "    " : ",\n    ";
          isFirstNode = false;
          await writeChunk(prefix + JSON.stringify(node));
          totalWrittenNodes += 1;
        }
      }

      await writeChunk("\n  ]\n}\n");
      await new Promise<void>((resolveEnd, rejectEnd) => {
        stream.end(() => resolveEnd());
        stream.on("error", rejectEnd);
      });
    } catch (err) {
      stream.destroy();
      throw err;
    }

    const bytesSize = statSync(filePath).size;
    const createdAt = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO snapshots (snapshot_id, doc_id, job_id, file_path, node_count, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(snapshotId, docId, jobId ?? null, filePath, totalWrittenNodes, createdAt);

    return {
      snapshotId,
      docId,
      filePath,
      nodeCount: totalWrittenNodes,
      bytesSize,
      createdAt,
    };
  }
}
