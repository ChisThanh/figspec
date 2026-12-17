// @figspec/core — shared extraction, protocol, and analysis types for
// the Figma plugin, Bridge, Storage, and MCP server.

export { figmaColorToCss, solidPaintToCss, solidPaintsToCss } from "./color.js";

// v2 full-document crawler, bridge protocol, design system & analysis exports
export * from "./v2/types.js";
export { fnv1aHex, stableStringify, computeContentHash, generateId } from "./v2/hash.js";
export {
  buildTreeFromNodes,
  buildDesignTokensV2,
  analyzeDesignSystem,
  analyzeComponentUsage,
  findDuplicateComponents,
  analyzePageStructure,
} from "./v2/analysis.js";
