import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Guard: capture behaviour depends only on page state, never on which client it is. No product source may branch on a
 * client or account name/ID literal (e.g. `if (clientName === "Tallow Me Pretty")`), or match one with includes() or a
 * word regex. Client data lives in saved client setup, not in code. (Client NAMES anywhere in product code are caught
 * by apps/api/src/no-client-specific-logic.test.ts, which scans the extension too.)
 */
const SRC = resolve(__dirname);
const files = (directory: string): string[] => readdirSync(directory).flatMap((name) => {
  const path = join(directory, name);
  if (statSync(path).isDirectory()) return name === "test" ? [] : files(path);
  return /\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name) && !/fixture/i.test(name) ? [path] : [];
});
const IDENTITY = String.raw`(?:client(?:Name|Id|Label)?|account(?:Name|Label|Identity|Id)?|expectedAccount|expectedClient|(?:request|report|client|profile|summary|setup)\.(?:clientName|name|id|clientId|accountLabel))`;
const PATTERNS: Array<[string, RegExp]> = [
  // A literal that is not an ALL_CAPS code ("THIS_CLIENT") — and never a `typeof x === "string"` check.
  ["identity compared with a string literal", new RegExp(String.raw`(?<!typeof\s+[\w.?]*)\b${IDENTITY}\s*(?:===?|!==?)\s*["'\`](?![A-Z0-9_]+["'\`])[^"'\`]+["'\`]|["'\`](?![A-Z0-9_]+["'\`])[^"'\`]+["'\`]\s*(?:===?|!==?)\s*\b${IDENTITY}\b`)],
  ["identity matched against a literal", new RegExp(String.raw`\b${IDENTITY}\??\.(?:includes|startsWith|endsWith)\(\s*["'\`]`)],
  // A regex holding a word (a name), not a structural pattern such as /^[A-Z]{2,3}\s+/.
  ["word regex tested against an identity", new RegExp(String.raw`\/[^/\n]*[a-z]{4,}[^/\n]*\/[gimsuy]*\.test\(\s*(?:key\()?\s*${IDENTITY}\b`)],
];

describe("no client-specific capture logic", () => {
  it("never branches on a particular client's name or ID in extension product code", () => {
    const offenders = files(SRC).flatMap((file) => {
      const lines = readFileSync(file, "utf8").split("\n");
      return lines.flatMap((line, index) => line.trim().startsWith("//") || line.trim().startsWith("*") || line.trim().startsWith("/*") ? [] : PATTERNS.filter(([, pattern]) => pattern.test(line)).map(([reason]) => `${relative(SRC, file)}:${index + 1} ${reason}: ${line.trim().slice(0, 120)}`));
    });
    expect(offenders).toEqual([]);
  });
  it("detects the workaround shapes it forbids", () => {
    const flagged = (line: string) => PATTERNS.some(([, pattern]) => pattern.test(line));
    expect(flagged(`if (clientName === "Tallow Me Pretty") return wait(10_000);`)).toBe(true);
    expect(flagged(`if (request.clientName === "Some Shop") extra = true;`)).toBe(true);
    expect(flagged(`const slow = accountLabel.includes("Shop");`)).toBe(true);
    expect(flagged(`if (/tallow/i.test(request.clientName)) retries = 9;`)).toBe(true);
    expect(flagged(`if (key(value).includes(expectedAccount)) return value;`)).toBe(false);
    expect(flagged(`if (statusFilter.initiallySentOnly) return proof;`)).toBe(false);
    expect(flagged(`return typeof value.accountLabel === "string";`)).toBe(false);
    expect(flagged(`if (account !== "THIS_CLIENT") notify();`)).toBe(false);
    expect(flagged(`if (/^[A-Z]{2,3}\\s+/.test(accountLabel)) strip();`)).toBe(false);
  });
});
