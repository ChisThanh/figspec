import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

describe("figspec MCP-only CLI", () => {
  const tsxBin = join(process.cwd(), "node_modules/.bin/tsx");
  const cliEntry = join(process.cwd(), "packages/cli/src/cli.ts");

  it("shows only the MCP command", async () => {
    const help = await execFileAsync(tsxBin, [cliEntry, "--help"]);
    expect(help.stdout).toContain("figspec mcp");
    expect(help.stdout).not.toContain("figspec connect");
    expect(help.stdout).not.toContain("figspec --url");
    expect(help.stdout).not.toContain("FIGMA_TOKEN");
  });

  it("prints the version", async () => {
    const version = await execFileAsync(tsxBin, [cliEntry, "--version"]);
    expect(version.stdout.trim()).toBe("0.2.0");
  });

  it("rejects removed REST and bridge commands", async () => {
    await expect(execFileAsync(tsxBin, [cliEntry, "--url", "https://figma.com"])).rejects.toThrow(
      /Unknown command '--url'/,
    );
    await expect(execFileAsync(tsxBin, [cliEntry, "status"])).rejects.toThrow(
      /Unknown command 'status'/,
    );
  });
});
