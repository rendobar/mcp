import { uploadTools } from "./uploads.js";
import { outputTools } from "./outputs.js";
import type { AnyToolDef } from "./util.js";

// The tools that need this machine's disk. Every other tool is the hosted
// server's, proxied as-is (see remote.ts), so there is one definition of each.
export const LOCAL_TOOLS: readonly AnyToolDef[] = [...uploadTools(), ...outputTools()];
