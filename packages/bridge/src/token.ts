import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";

// Node builtins only: the plugin build imports this module to embed the token.

export function resolveTokenFile(): string {
  return process.env.FIGSPEC_TOKEN_FILE || join(os.homedir(), ".figspec", "bridge-token");
}

function readToken(file: string): string | null {
  try {
    return readFileSync(file, "utf8").trim() || null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Resolve the bridge token, creating a private per-user token file on first use. */
export function resolveBridgeToken(explicit?: string): string {
  const configured = explicit || process.env.FIGSPEC_BRIDGE_TOKEN;
  if (configured) return configured;

  const file = resolveTokenFile();
  const existing = readToken(file);
  if (existing) return existing;

  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  try {
    // link() is atomic and never overwrites, so concurrent sessions agree on one token.
    linkSync(tmp, file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  } finally {
    rmSync(tmp, { force: true });
  }

  const created = readToken(file);
  if (!created) throw new Error(`Bridge token file is empty: ${file}. Delete it and try again.`);
  return created;
}
