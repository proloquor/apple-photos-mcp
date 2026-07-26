/**
 * Runs the hermetic Python checks for the category / location helpers.
 *
 * The maths that decides which photos a `category` or `nearPhotos` filter
 * matches lives in the sidecar, so it has to be exercised as Python — the
 * TypeScript unit tests can only prove the right flags were sent. The checks
 * script stubs the macOS-only imports via test/fixtures/pyfakes, so it needs
 * a python3 interpreter but no osxphotos and no Photos library.
 *
 * Self-skips when no python3 is on PATH, matching the rest of test/.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "fixtures", "category_location_checks.py");

function pythonAvailable(): string | null {
  for (const candidate of ["python3", "python"]) {
    try {
      execFileSync(candidate, ["--version"], { stdio: "pipe" });
      return candidate;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

const python = pythonAvailable();

describe("photos_reader category & location helpers (Python)", () => {
  it("passes every hermetic check", (ctx) => {
    if (!python) {
      // No interpreter here — the sidecar itself couldn't run either.
      ctx.skip();
      return;
    }
    let output: string;
    try {
      output = execFileSync(python, [script], { encoding: "utf8", stdio: "pipe" });
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string };
      throw new Error(
        `Python checks failed:\n${e.stdout ?? ""}\n${e.stderr ?? ""}`.trim()
      );
    }
    expect(output).toContain("ALL PASS");
    expect(output).not.toContain("FAIL");
  });
});
