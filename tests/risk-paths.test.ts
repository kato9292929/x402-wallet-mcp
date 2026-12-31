import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** scripts/risk-paths.sh, run in a small repository with this repository's risk-paths. */
const root = resolve(import.meta.dirname, "..");
let dir: string;
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
const listed = () => execFileSync("bash", ["scripts/risk-paths.sh", "main"], { cwd: dir, encoding: "utf8" }).split("\n").filter(Boolean).map((l) => l.split("\t")[0]);
const put = (file: string, text: string) => {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "risk-paths-"));
  mkdirSync(join(dir, "scripts"));
  for (const f of ["risk-paths", "scripts/risk-paths.sh"]) copyFileSync(join(root, f), join(dir, f));
  put("src/remote/payments.ts", "export const a = 1;\n".repeat(20));
  put("src/x402/deep/file.ts", "x\n");
  put("README.md", "x\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "work");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("risk-paths", () => {
  it("lists a file moved out of a listed place, committed or not", () => {
    renameSync(join(dir, "src/remote/payments.ts"), join(dir, "src/remote/other.ts"));
    git("add", "-A");
    expect(listed()).toEqual(["src/remote/payments.ts"]);
    git("commit", "-q", "-m", "move");
    expect(listed()).toEqual(["src/remote/payments.ts"]);
  });

  it("lists a change to risk-paths itself", () => {
    appendFileSync(join(dir, "risk-paths"), "# x\n");
    git("commit", "-q", "-a", "-m", "edit");
    expect(listed()).toEqual(["risk-paths"]);
  });

  it("lists new and nested files, and nothing for other files", () => {
    appendFileSync(join(dir, "README.md"), "y\n");
    git("commit", "-q", "-a", "-m", "readme");
    expect(listed()).toEqual([]);
    appendFileSync(join(dir, "src/x402/deep/file.ts"), "y\n");
    put("app/new/route.js", "x\n");
    expect(listed()).toEqual(["app/new/route.js", "src/x402/deep/file.ts"]);
  });

  it("names only places that exist here", () => {
    const globs = readFileSync(join(root, "risk-paths"), "utf8").split("\n").filter((l) => l && !l.startsWith("#"));
    expect(globs.filter((g) => !existsSync(join(root, g.replace(/\/\*\*$/, ""))))).toEqual([]);
  });
});
