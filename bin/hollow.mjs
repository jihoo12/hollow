#!/usr/bin/env node
// From npm the package ships compiled JavaScript in dist/ (Node will not run .ts under node_modules);
// in a checkout there is no dist/ and the TypeScript sources run directly.
import { existsSync } from "node:fs";

const dist = new URL("../dist/main.js", import.meta.url);
await import(existsSync(dist) ? dist.href : new URL("../src/main.ts", import.meta.url).href);
