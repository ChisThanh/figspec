export interface FigmaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface FigmaRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type ScanMode = "full" | "incremental" | "selection";

export type JobStatus =
  | "queued"
  | "running"
  | "paused"
  | "completed"
  | "cancelled"
  | "failed";

export interface ExtractedGradientStop {
  position: number;
  color: string;
  rawColor?: FigmaColor;
}

export interface ExtractedPaint {
  type: string;
  visible?: boolean;
  opacity?: number;
  blendMode?: string;
  color?: string;
  rawColor?: FigmaColor;
  gradientStops?: ExtractedGradientStop[];
  gradientTransform?: [[number, number, number], [number, number, number]];
  imageHash?: string | null;
  scaleMode?: string;
  boundVariables?: Record<string, string>;
}

export interface ExtractedStroke {
  paints: ExtractedPaint[];
  weight?: number | "MIXED";
  individualWeights?: {
    top?: number;
    right?: number;
    bottom?: number;
    left?: number;
  };
  align?: string;
  cap?: string;
  join?: string;
  dashPattern?: number[];
}

export interface ExtractedEffect {
  type: string;
  visible?: boolean;
  color?: string;
  rawColor?: FigmaColor;
  offset?: { x: number; y: number };
  radius?: number;
  spread?: number;
  blendMode?: string;
}

export interface ExtractedStyledSegment {
  start: number;
  end: number;
  fontFamily?: string;
  fontStyle?: string;
  fontWeight?: number;
  fontSize?: number;
  lineHeight?: { value?: number; unit: string };
  letterSpacing?: { value: number; unit: string };
  textDecoration?: string;
  textCase?: string;
  color?: string;
}

export interface ExtractedTextProperties {
  characters: string;
  fontFamily?: string | "MIXED";
  fontStyle?: string | "MIXED";
  fontWeight?: number;
  fontSize?: number | "MIXED";
  lineHeight?: { value?: number; unit: string } | "MIXED";
  letterSpacing?: { value: number; unit: string } | "MIXED";
  textAlignHorizontal?: string;
  textAlignVertical?: string;
  textDecoration?: string | "MIXED";
  textCase?: string | "MIXED";
  textAutoResize?: string;
  textStyleId?: string | "MIXED";
  styledSegments?: ExtractedStyledSegment[];
}

export interface ExtractedAutoLayout {
  mode: "NONE" | "HORIZONTAL" | "VERTICAL";
  wrap?: string;
  primaryAxisAlignItems?: string;
  counterAxisAlignItems?: string;
  primaryAxisSizingMode?: string;
  counterAxisSizingMode?: string;
  itemSpacing?: number;
  counterAxisSpacing?: number;
  paddingTop?: number;
  paddingRight?: number;
  paddingBottom?: number;
  paddingLeft?: number;
  layoutAlign?: string;
  layoutGrow?: number;
  layoutPositioning?: string;
  minWidth?: number | null;
  maxWidth?: number | null;
  minHeight?: number | null;
  maxHeight?: number | null;
}

export interface ExtractedConstraints {
  horizontal: string;
  vertical: string;
}

export interface ExtractedExportSetting {
  format: string;
  suffix?: string;
  constraint?: { type: string; value: number };
}

export interface ExtractedComponentPropertyValue {
  type: string;
  value: unknown;
  preferredValues?: unknown[];
}

export interface ExtractedComponentPropertyDefinition {
  type: string;
  defaultValue: unknown;
  variantOptions?: string[];
  preferredValues?: unknown[];
}

export interface ExtractedNodeOverride {
  id: string;
  overriddenFields: string[];
}

export interface ExtractedNodeStyles {
  fillStyleId?: string;
  strokeStyleId?: string;
  textStyleId?: string;
  effectStyleId?: string;
  gridStyleId?: string;
}

export interface ExtractedNode {
  docId: string;
  id: string;
  pageId: string;
  parentId: string | null;
  depth: number;
  orderIndex: number;
  name: string;
  type: string;
  visible: boolean;
  locked?: boolean;
  bbox: FigmaRect;
  absoluteRenderBounds?: FigmaRect | null;
  relativeTransform?: [[number, number, number], [number, number, number]];
  rotation?: number;
  constraints?: ExtractedConstraints;
  layout?: ExtractedAutoLayout;
  opacity?: number;
  blendMode?: string;
  clipsContent?: boolean;
  cornerRadius?: number | "MIXED";
  rectangleCornerRadii?: [number, number, number, number];
  fills?: ExtractedPaint[];
  strokes?: ExtractedStroke;
  effects?: ExtractedEffect[];
  text?: ExtractedTextProperties;
  componentId?: string;
  componentKey?: string;
  componentSetId?: string;
  componentProperties?: Record<string, ExtractedComponentPropertyValue>;
  componentPropertyDefinitions?: Record<string, ExtractedComponentPropertyDefinition>;
  overrides?: ExtractedNodeOverride[];
  variantProperties?: Record<string, string> | null;
  styles?: ExtractedNodeStyles;
  boundVariables?: Record<string, unknown>;
  exportSettings?: ExtractedExportSetting[];
  imageRefs?: string[];
  isMask?: boolean;
  hasChildren: boolean;
  childCount: number;
  contentHash: string;
  limitations?: string[];
}

export interface ExtractedPage {
  docId: string;
  id: string;
  name: string;
  index: number;
  backgroundColor?: string;
  nodeCount: number;
  frameCount: number;
  contentHash: string;
  /** When this page was last fully scanned. Missing for pages stored before this was tracked. */
  scannedAt?: string;
}

export interface ExtractedDocument {
  docId: string;
  name: string;
  fileKey?: string;
  editorType?: string;
  rootId: string;
  schemaVersion: string;
  pageCount: number;
  nodeCount: number;
  crawledAt: string;
  lastScanId?: string;
}

export interface ExtractedComponent {
  docId: string;
  id: string;
  key?: string;
  name: string;
  description?: string;
  pageId: string;
  componentSetId?: string | null;
  remote: boolean;
  documentationLinks?: string[];
  variantProperties?: Record<string, string> | null;
  componentPropertyDefinitions?: Record<string, ExtractedComponentPropertyDefinition>;
  bbox?: FigmaRect;
}

export interface ExtractedComponentSet {
  docId: string;
  id: string;
  key?: string;
  name: string;
  description?: string;
  pageId: string;
  remote: boolean;
  variantGroupProperties?: Record<string, { values: string[] }>;
  componentPropertyDefinitions?: Record<string, ExtractedComponentPropertyDefinition>;
  bbox?: FigmaRect;
}

export interface ExtractedVariableCollection {
  docId: string;
  id: string;
  name: string;
  key?: string;
  defaultModeId: string;
  modes: Array<{ modeId: string; name: string }>;
  remote: boolean;
  hiddenFromPublishing?: boolean;
}

export interface ExtractedVariable {
  docId: string;
  id: string;
  collectionId: string;
  name: string;
  key?: string;
  resolvedType: string;
  valuesByMode: Record<string, unknown>;
  description?: string;
  scopes?: string[];
  hiddenFromPublishing?: boolean;
  remote: boolean;
}

export interface ExtractedStyle {
  docId: string;
  id: string;
  key?: string;
  name: string;
  styleType: "PAINT" | "TEXT" | "EFFECT" | "GRID";
  description?: string;
  remote: boolean;
  value: unknown;
}

export interface ExtractedAsset {
  docId: string;
  assetId: string;
  pageId?: string;
  nodeId?: string;
  kind: "png" | "svg" | "image";
  format: "PNG" | "SVG" | "IMAGE";
  filePath: string;
  sha256: string;
  bytesSize: number;
  width?: number;
  height?: number;
  imageHash?: string;
  /** PNG export scale. Missing for assets stored before this was tracked. */
  scale?: number;
  createdAt: string;
}

export interface TraversalStackEntry {
  nodeId: string;
  pageId: string;
  parentId: string | null;
  depth: number;
  orderIndex: number;
}

export interface CrawlCheckpoint {
  jobId: string;
  docId: string;
  mode: ScanMode;
  batchSize: number;
  pageOrder: string[];
  currentPageIndex: number;
  currentPageId: string | null;
  pendingStack: TraversalStackEntry[];
  visitedCount: number;
  processedNodes: number;
  processedPages: number;
  totalPages: number;
  estimatedTotalNodes: number;
  updatedAt: string;
}

export interface CrawlJob {
  jobId: string;
  docId: string;
  docName?: string;
  mode: ScanMode;
  status: JobStatus;
  batchSize: number;
  pageIds?: string[];
  pageNames?: string[];
  totalPages: number;
  processedPages: number;
  totalNodes: number;
  processedNodes: number;
  currentPageId?: string | null;
  currentPageName?: string | null;
  error?: string | null;
  checkpoint?: CrawlCheckpoint | null;
  createdAt: string;
  updatedAt: string;
  completedAt?: string | null;
}

export interface CrawlBatchPayload {
  jobId: string;
  docId: string;
  batchIndex: number;
  page?: ExtractedPage;
  nodes: ExtractedNode[];
  components?: ExtractedComponent[];
  componentSets?: ExtractedComponentSet[];
  checkpoint?: CrawlCheckpoint;
}

export interface DesignSystemPayload {
  docId: string;
  variableCollections: ExtractedVariableCollection[];
  variables: ExtractedVariable[];
  styles: ExtractedStyle[];
}

export interface BridgeSession {
  sessionId: string;
  docId: string;
  docName: string;
  editorType?: string;
  pluginVersion: string;
  connectedAt: string;
  lastSeenAt: string;
  transport: "ws" | "http";
}

export interface BridgeCommand {
  requestId: string;
  type:
    | "start_scan"
    | "pause_scan"
    | "resume_scan"
    | "cancel_scan"
    | "export_asset"
    | "ping";
  docId?: string;
  jobId?: string;
  payload?: Record<string, unknown>;
  issuedAt: string;
}

export interface BridgeCommandResponse {
  requestId: string;
  responseId: string;
  ok: boolean;
  data?: unknown;
  error?: string;
  respondedAt: string;
}

export interface DesignTokensV2 {
  colors: Array<{
    name: string;
    value: string;
    count: number;
    source: "node" | "style" | "variable";
    styleId?: string;
    variableId?: string;
  }>;
  typography: Array<{
    name: string;
    family?: string;
    weight?: number;
    size?: number;
    lineHeight?: number;
    letterSpacing?: number;
    align?: string;
    count: number;
    styleId?: string;
  }>;
  spacing: Array<{
    value: number;
    count: number;
    variableId?: string;
  }>;
  radius: Array<{
    value: number;
    count: number;
  }>;
  shadows: Array<{
    name: string;
    type: string;
    color?: string;
    x: number;
    y: number;
    blur: number;
    spread: number;
    count: number;
    styleId?: string;
  }>;
  variables: ExtractedVariable[];
  variableCollections: ExtractedVariableCollection[];
  styles: ExtractedStyle[];
}

export interface TreeNodeSummary {
  id: string;
  name: string;
  type: string;
  pageId: string;
  parentId: string | null;
  depth: number;
  bbox: FigmaRect;
  visible: boolean;
  childCount: number;
  children?: TreeNodeSummary[];
}

export interface DesignSystemAnalysis {
  docId: string;
  summary: {
    totalNodes: number;
    totalComponents: number;
    totalComponentSets: number;
    totalStyles: number;
    totalVariables: number;
    totalVariableCollections: number;
    styledNodeRatio: number;
    variableBoundNodeRatio: number;
    autoLayoutFrameRatio: number;
  };
  stylesByType: Record<string, number>;
  variablesByType: Record<string, number>;
  topColors: Array<{ value: string; count: number }>;
  topFonts: Array<{ family: string; size?: number; count: number }>;
  unlinkedColorCount: number;
  recommendations: string[];
}

export interface ComponentUsageReport {
  docId: string;
  totalComponents: number;
  totalInstances: number;
  usedComponents: number;
  unusedComponents: Array<{ id: string; name: string; pageId: string }>;
  usageByComponent: Array<{
    componentId: string;
    name: string;
    pageId: string;
    instanceCount: number;
    pagesUsedIn: string[];
  }>;
}

export interface DuplicateComponentGroup {
  signature: string;
  reason: "identical_content_hash" | "identical_structure_and_name";
  count: number;
  items: Array<{
    id: string;
    name: string;
    type: string;
    pageId: string;
    bbox: FigmaRect;
    contentHash: string;
  }>;
}

export interface PageStructureAnalysis {
  docId: string;
  pageId: string;
  pageName: string;
  totalNodes: number;
  maxDepth: number;
  topLevelFrames: number;
  sections: number;
  textNodes: number;
  imageNodes: number;
  vectorNodes: number;
  instanceNodes: number;
  autoLayoutFrames: number;
  nodeTypeCounts: Record<string, number>;
  depthDistribution: Record<number, number>;
}
