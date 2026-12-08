// Compile src/*.ts to dist/*.js for the npm package. Node refuses to strip types from files under
// node_modules, so the published package runs JavaScript; a checkout keeps running src/ directly.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const dist = path.join(root, "dist");
fs.rmSync(dist, { recursive: true, force: true });
const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
execFileSync(process.execPath, [tsc, "-p", path.join(root, "tsconfig.build.json")], { stdio: "inherit" });
fs.cpSync(path.join(root, "src", "web"), path.join(dist, "web"), { recursive: true });
console.log("built dist/");
