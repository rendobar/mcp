/** Supported Node range, same as package.json engines (set by posthog-node and @posthog/mcp). */
export const NODE_RANGE = "^20.20.0 || >=22.22.0";

export function isSupportedNode(version: string): boolean {
  const [major = 0, minor = 0] = version.split(".").map((n) => parseInt(n, 10));
  if (major === 20) return minor >= 20;
  if (major === 22) return minor >= 22;
  return major >= 23;
}
