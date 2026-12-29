import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, copyFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { resolveAgentDir } from "../src/paths.ts";

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const uninstall = args.includes("--uninstall");
const agentDir = resolveAgentDir(args, process.env, os.homedir());
const target = path.join(agentDir, "extensions", "pi-fusion");

if (uninstall) {
  rmSync(target, { recursive: true, force: true });
  process.stdout.write(`Removed ${target}\n`);
  process.exit(0);
}

function copyTree(from, to) {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if ([".git", "node_modules", "test-results"].includes(entry.name)) continue;
    const sourcePath = path.join(from, entry.name);
    const targetPath = path.join(to, entry.name);
    const stat = lstatSync(sourcePath);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) copyTree(sourcePath, targetPath);
    else if (stat.isFile()) copyFileSync(sourcePath, targetPath);
  }
}

rmSync(target, { recursive: true, force: true });
copyTree(source, target);
process.stdout.write(`${path.join(target, "index.ts")}\n`);
