import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { isSupportedNode, NODE_RANGE } from "../../src/node-version.js";

// Must match package.json engines, which follows posthog-node and @posthog/mcp:
// ^20.20.0 || >=22.22.0.
describe("isSupportedNode", () => {
  it.each(["20.20.0", "20.21.3", "22.22.0", "22.30.1", "23.0.0", "24.1.0", "26.0.0"])(
    "accepts %s",
    (v) => expect(isSupportedNode(v)).toBe(true),
  );

  it.each(["18.20.0", "20.10.0", "20.19.9", "21.7.3", "22.0.0", "22.21.9"])(
    "rejects %s",
    (v) => expect(isSupportedNode(v)).toBe(false),
  );
});

it("NODE_RANGE matches package.json engines.node", () => {
  const pkg: unknown = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  expect(pkg).toMatchObject({ engines: { node: NODE_RANGE } });
});
