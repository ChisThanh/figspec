import {
  computeContentHash,
  figmaColorToCss,
  type CrawlBatchPayload,
  type CrawlCheckpoint,
  type DesignSystemPayload,
  type ExtractedComponent,
  type ExtractedComponentSet,
  type ExtractedDocument,
  type ExtractedNode,
  type ExtractedPage,
  type ScanMode,
  type TraversalStackEntry,
} from "@figspec/core";
import { extractDesignSystemFromPlugin, extractNodeFromPlugin } from "./extractor.js";

export interface PluginRuntimePage {
  id: string;
  name: string;
  children: ReadonlyArray<Record<string, unknown>>;
  backgrounds?: unknown;
  selection?: ReadonlyArray<Record<string, unknown>>;
  loadAsync?: () => Promise<void>;
}

export interface PluginRuntimeAPI {
  fileKey?: string;
  editorType?: string;
  mixed: unknown;
  root: {
    id: string;
    name: string;
    children: ReadonlyArray<PluginRuntimePage>;
    getPluginData?: (key: string) => string;
    setPluginData?: (key: string, value: string) => void;
  };
  currentPage: PluginRuntimePage;
  loadAllPagesAsync?: () => Promise<void>;
  getNodeByIdAsync: (id: string) => Promise<Record<string, unknown> | null>;
  getLocalPaintStylesAsync?: () => Promise<unknown[]>;
  getLocalTextStylesAsync?: () => Promise<unknown[]>;
  getLocalEffectStylesAsync?: () => Promise<unknown[]>;
  getLocalGridStylesAsync?: () => Promise<unknown[]>;
  variables?: {
    getLocalVariableCollectionsAsync?: () => Promise<unknown[]>;
    getLocalVariablesAsync?: () => Promise<unknown[]>;
  };
  clientStorage?: {
    getAsync: (key: string) => Promise<unknown>;
    setAsync: (key: string, value: unknown) => Promise<void>;
    deleteAsync?: (key: string) => Promise<void>;
  };
}

export interface CrawlerCallbacks {
  onDesignSystem?: (payload: DesignSystemPayload) => Promise<void> | void;
  onBatch: (payload: CrawlBatchPayload) => Promise<void> | void;
  onProgress?: (info: {
    jobId: string;
    processedNodes: number;
    processedPages: number;
    totalPages: number;
    currentPageName: string;
  }) => void;
  onComplete?: (doc: ExtractedDocument) => Promise<void> | void;
  onPaused?: (checkpoint: CrawlCheckpoint) => Promise<void> | void;
  onCancelled?: () => Promise<void> | void;
}

export interface CrawlOptions {
  jobId: string;
  mode: ScanMode;
  batchSize?: number;
  pageIds?: string[];
  pageNames?: string[];
  resumeCheckpoint?: CrawlCheckpoint | null;
  yieldEvery?: number;
}

const CHECKPOINT_STORAGE_KEY = "figspec_last_checkpoint";
const DOC_ID_PLUGIN_DATA_KEY = "figspecDocId";

const yieldToEventLoop = () => new Promise<void>((r) => setTimeout(r, 0));

export function resolvePluginDocId(api: PluginRuntimeAPI): string {
  if (api.fileKey) return api.fileKey;
  if (api.root.getPluginData) {
    const existing = api.root.getPluginData(DOC_ID_PLUGIN_DATA_KEY);
    if (existing) return existing;
  }
  const generated = `local_${computeContentHash({ name: api.root.name, rootId: api.root.id })}`;
  if (api.root.setPluginData) {
    try {
      api.root.setPluginData(DOC_ID_PLUGIN_DATA_KEY, generated);
    } catch {
      // read-only document
    }
  }
  return generated;
}

function pageBackgroundColor(page: PluginRuntimePage): string | undefined {
  if (!Array.isArray(page.backgrounds)) return undefined;
  for (const bg of page.backgrounds as Array<Record<string, unknown>>) {
    if (bg.visible === false) continue;
    if (bg.type === "SOLID" && bg.color && typeof bg.color === "object") {
      const c = bg.color as { r: number; g: number; b: number; a?: number };
      return figmaColorToCss({ r: c.r, g: c.g, b: c.b, a: c.a ?? 1 }, typeof bg.opacity === "number" ? bg.opacity : 1);
    }
  }
  return undefined;
}

function estimateSubtreeCount(root: Record<string, unknown>, cap = 5000): number {
  let count = 0;
  const stack: Array<Record<string, unknown>> = [root];
  while (stack.length > 0 && count < cap) {
    const cur = stack.pop()!;
    count += 1;
    const kids = cur.children;
    if (Array.isArray(kids)) {
      for (let i = kids.length - 1; i >= 0; i--) {
        stack.push(kids[i] as Record<string, unknown>);
      }
    }
  }
  return count;
}

export class DocumentCrawler {
  private paused = false;
  private cancelled = false;
  private running = false;
  private pauseResolver?: (checkpoint: CrawlCheckpoint) => void;

  constructor(private readonly api: PluginRuntimeAPI) {}

  get isRunning(): boolean {
    return this.running;
  }

  pause(): void {
    this.paused = true;
  }

  pauseAndWait(): Promise<CrawlCheckpoint> {
    if (!this.running) {
      return Promise.reject(new Error("No active scan to pause."));
    }
    this.paused = true;
    return new Promise<CrawlCheckpoint>((resolve) => {
      this.pauseResolver = resolve;
    });
  }

  cancel(): void {
    this.cancelled = true;
  }

  async loadSavedCheckpoint(): Promise<CrawlCheckpoint | null> {
    if (!this.api.clientStorage) return null;
    try {
      const val = await this.api.clientStorage.getAsync(CHECKPOINT_STORAGE_KEY);
      return (val as CrawlCheckpoint) ?? null;
    } catch {
      return null;
    }
  }

  private async saveCheckpointLocally(cp: CrawlCheckpoint | null): Promise<void> {
    if (!this.api.clientStorage) return;
    try {
      if (cp) {
        await this.api.clientStorage.setAsync(CHECKPOINT_STORAGE_KEY, cp);
      } else if (this.api.clientStorage.deleteAsync) {
        await this.api.clientStorage.deleteAsync(CHECKPOINT_STORAGE_KEY);
      }
    } catch {
      // ignore storage quota errors
    }
  }

  async run(options: CrawlOptions, callbacks: CrawlerCallbacks): Promise<CrawlCheckpoint | null> {
    if (this.running) {
      throw new Error("A crawl is already running in this plugin instance.");
    }

    this.paused = false;
    this.cancelled = false;
    this.running = true;

    const batchSize = Math.max(1, options.batchSize ?? 100);
    const yieldEvery = Math.max(5, options.yieldEvery ?? 25);
    const docId = resolvePluginDocId(this.api);

    try {
      // Ensure dynamic pages can be accessed safely
      if (options.mode === "full" && this.api.loadAllPagesAsync) {
        await this.api.loadAllPagesAsync();
      }

      // Extract local styles & variables first (unless resuming past page 0 with no need, harmless & fast to refresh)
      if (callbacks.onDesignSystem) {
        const ds = await extractDesignSystemFromPlugin(this.api, docId, this.api.mixed);
        await callbacks.onDesignSystem({ docId, ...ds });
      }

      const allPages = [...this.api.root.children];
      const pageMap = new Map<string, { page: PluginRuntimePage; index: number }>();
      allPages.forEach((p, idx) => pageMap.set(p.id, { page: p, index: idx }));

      let pageOrder: string[];
      let currentPageIndex = 0;
      let pendingStack: TraversalStackEntry[] = [];
      let processedNodes = 0;
      let processedPages = 0;
      const visitedIds = new Set<string>();

      if (options.resumeCheckpoint) {
        const cp = options.resumeCheckpoint;
        pageOrder = cp.pageOrder.filter((id) => pageMap.has(id));
        currentPageIndex = Math.min(cp.currentPageIndex, pageOrder.length);
        pendingStack = [...cp.pendingStack];
        processedNodes = cp.processedNodes;
        processedPages = cp.processedPages;
      } else if (options.mode === "selection") {
        pageOrder = [this.api.currentPage.id];
      } else if (options.pageIds?.length || options.pageNames?.length) {
        const idSet = new Set(options.pageIds ?? []);
        const nameSet = new Set((options.pageNames ?? []).map((n) => n.trim().toLowerCase()));
        pageOrder = allPages
          .filter((p) => idSet.has(p.id) || nameSet.has(p.name.trim().toLowerCase()))
          .map((p) => p.id);
      } else if (options.mode === "incremental") {
        // Default incremental when no filter specified: current page
        pageOrder = [this.api.currentPage.id];
      } else {
        pageOrder = allPages.map((p) => p.id);
      }

      const totalPages = pageOrder.length;
      let estimatedTotalNodes = options.resumeCheckpoint?.estimatedTotalNodes ?? 0;
      if (estimatedTotalNodes === 0) {
        for (const pid of pageOrder) {
          const entry = pageMap.get(pid);
          if (!entry) continue;
          if (entry.page.loadAsync) await entry.page.loadAsync();
          for (const child of entry.page.children) {
            estimatedTotalNodes += estimateSubtreeCount(child, 2000);
          }
        }
      }

      let batchIndex = 0;
      let nodeBatch: ExtractedNode[] = [];
      let componentBatch: ExtractedComponent[] = [];
      let componentSetBatch: ExtractedComponentSet[] = [];
      let pageRecordForNextBatch: ExtractedPage | undefined;
      let nodesOnCurrentPage = 0;

      const buildCheckpoint = (pageId: string | null): CrawlCheckpoint => ({
        jobId: options.jobId,
        docId,
        mode: options.mode,
        batchSize,
        pageOrder,
        currentPageIndex,
        currentPageId: pageId,
        pendingStack: [...pendingStack],
        visitedCount: visitedIds.size,
        processedNodes,
        processedPages,
        totalPages,
        estimatedTotalNodes: Math.max(estimatedTotalNodes, processedNodes),
        updatedAt: new Date().toISOString(),
      });

      const flushBatch = async (pageId: string | null, clearPageRecord = false) => {
        if (
          nodeBatch.length === 0 &&
          componentBatch.length === 0 &&
          componentSetBatch.length === 0 &&
          !pageRecordForNextBatch
        ) {
          return;
        }
        if (pageRecordForNextBatch) {
          pageRecordForNextBatch = {
            ...pageRecordForNextBatch,
            nodeCount: nodesOnCurrentPage,
          };
        }
        const cp = buildCheckpoint(pageId);
        await callbacks.onBatch({
          jobId: options.jobId,
          docId,
          batchIndex: batchIndex++,
          ...(pageRecordForNextBatch ? { page: pageRecordForNextBatch } : {}),
          nodes: nodeBatch,
          ...(componentBatch.length ? { components: componentBatch } : {}),
          ...(componentSetBatch.length ? { componentSets: componentSetBatch } : {}),
          checkpoint: cp,
        });
        await this.saveCheckpointLocally(cp);
        nodeBatch = [];
        componentBatch = [];
        componentSetBatch = [];
        if (clearPageRecord) {
          pageRecordForNextBatch = undefined;
          nodesOnCurrentPage = 0;
        }
      };

      while (currentPageIndex < pageOrder.length) {
        const pageId = pageOrder[currentPageIndex]!;
        const entry = pageMap.get(pageId);
        if (!entry) {
          currentPageIndex += 1;
          continue;
        }
        const { page, index: originalPageIndex } = entry;
        if (page.loadAsync) await page.loadAsync();

        // Seed pendingStack if starting this page fresh (not resuming mid-page)
        if (pendingStack.length === 0) {
          const roots =
            options.mode === "selection"
              ? [...(page.selection ?? [])]
              : [...page.children];

          const frameCount = roots.filter((r) => {
            const t = String(r.type ?? "");
            return t === "FRAME" || t === "COMPONENT" || t === "COMPONENT_SET" || t === "SECTION";
          }).length;

          nodesOnCurrentPage = 0;
          pageRecordForNextBatch = {
            docId,
            id: page.id,
            name: page.name,
            index: originalPageIndex,
            backgroundColor: pageBackgroundColor(page),
            nodeCount: 0,
            frameCount,
            contentHash: computeContentHash({
              id: page.id,
              name: page.name,
              topLevelIds: roots.map((r) => String(r.id)),
            }),
          };

          // Push in reverse so pop() visits in forward order
          for (let i = roots.length - 1; i >= 0; i--) {
            pendingStack.push({
              nodeId: String(roots[i]!.id),
              pageId: page.id,
              parentId: null,
              depth: 0,
              orderIndex: i,
            });
          }
        } else if (!pageRecordForNextBatch) {
          pageRecordForNextBatch = {
            docId,
            id: page.id,
            name: page.name,
            index: originalPageIndex,
            backgroundColor: pageBackgroundColor(page),
            nodeCount: nodesOnCurrentPage,
            frameCount: 0,
            contentHash: computeContentHash({ id: page.id, name: page.name }),
          };
        }

        let nodesSinceYield = 0;

        while (pendingStack.length > 0) {
          if (this.cancelled) {
            await this.saveCheckpointLocally(null);
            await callbacks.onCancelled?.();
            return null;
          }

          if (this.paused) {
            await flushBatch(page.id);
            const cp = buildCheckpoint(page.id);
            await this.saveCheckpointLocally(cp);
            await callbacks.onPaused?.(cp);
            this.pauseResolver?.(cp);
            this.pauseResolver = undefined;
            return cp;
          }

          const task = pendingStack.pop()!;
          if (visitedIds.has(task.nodeId)) {
            continue; // Duplicate detection
          }

          const rawNode = await this.api.getNodeByIdAsync(task.nodeId);
          if (!rawNode) continue;

          visitedIds.add(task.nodeId);

          const res = await extractNodeFromPlugin({
            node: rawNode,
            docId,
            pageId: task.pageId,
            parentId: task.parentId,
            depth: task.depth,
            orderIndex: task.orderIndex,
            mixedSymbol: this.api.mixed,
          });

          nodeBatch.push(res.extracted);
          if (res.component) componentBatch.push(res.component);
          if (res.componentSet) componentSetBatch.push(res.componentSet);
          processedNodes += 1;
          nodesOnCurrentPage += 1;

          // Push children in reverse order for iterative DFS
          const children = Array.isArray(rawNode.children)
            ? (rawNode.children as Array<Record<string, unknown>>)
            : [];
          for (let i = children.length - 1; i >= 0; i--) {
            const childId = String(children[i]!.id);
            if (!visitedIds.has(childId)) {
              pendingStack.push({
                nodeId: childId,
                pageId: task.pageId,
                parentId: task.nodeId,
                depth: task.depth + 1,
                orderIndex: i,
              });
            }
          }

          if (nodeBatch.length >= batchSize) {
            await flushBatch(page.id);
            callbacks.onProgress?.({
              jobId: options.jobId,
              processedNodes,
              processedPages,
              totalPages,
              currentPageName: page.name,
            });
          }

          nodesSinceYield += 1;
          if (nodesSinceYield >= yieldEvery) {
            nodesSinceYield = 0;
            await yieldToEventLoop();
          }
        }

        processedPages += 1;
        currentPageIndex += 1;
        await flushBatch(page.id, true);
        callbacks.onProgress?.({
          jobId: options.jobId,
          processedNodes,
          processedPages,
          totalPages,
          currentPageName: page.name,
        });
      }

      await this.saveCheckpointLocally(null);

      const docMeta: ExtractedDocument = {
        docId,
        name: this.api.root.name,
        ...(this.api.fileKey ? { fileKey: this.api.fileKey } : {}),
        ...(this.api.editorType ? { editorType: this.api.editorType } : {}),
        rootId: this.api.root.id,
        schemaVersion: "2.0",
        pageCount: allPages.length,
        nodeCount: processedNodes,
        crawledAt: new Date().toISOString(),
        lastScanId: options.jobId,
      };
      await callbacks.onComplete?.(docMeta);
      return null;
    } finally {
      this.running = false;
    }
  }
}
