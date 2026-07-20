import { fail } from "node:assert";
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const packagePath = "./packages/cli/package.json";

const variants = [
  "major",
  "minor",
  "patch",
  "premajor",
  "preminor",
  "prepatch",
  "prerelease",
] as const;
type ReleaseType = (typeof variants)[number];

const isVariant = (s: string): s is ReleaseType => (variants as readonly string[]).includes(s);

const run = (cmd: string) => execSync(cmd, { stdio: "inherit" });

const isDirty = () => execSync("git status --porcelain", { encoding: "utf-8" }).trim().length > 0;

const bumpVersion = (current: string, type: ReleaseType): string => {
  const [major, minor, patch] = current.replace(/^v/, "").split(".").map(Number);
  if ([major, minor, patch].some((n) => n === undefined || Number.isNaN(n)))
    throw new Error(`Invalid current version: ${current}`);
  switch (type) {
    case "major":
    case "premajor":
      return `${major! + 1}.0.0`;
    case "minor":
    case "preminor":
      return `${major}.${minor! + 1}.0`;
    case "patch":
    case "prepatch":
    case "prerelease":
      return `${major}.${minor}.${patch! + 1}`;
  }
};

const isValidVersion = (s: string) => /^\d+\.\d+\.\d+$/.test(s);

const target = process.argv[2];
if (!target) fail("Usage: npx tsx scripts/bump-version.ts <patch|minor|major|x.y.z>");

const pkg = JSON.parse(readFileSync(packagePath, "utf-8"));
const current: string = pkg.version;

if (!isValidVersion(current)) throw new Error(`Invalid current version: ${current}`);

if (isDirty()) throw new Error("There are uncommitted changes. Commit them before releasing.");

const desired = isValidVersion(target)
  ? target
  : isVariant(target)
    ? bumpVersion(current, target)
    : fail(`Invalid target: ${target}. Use patch/minor/major or x.y.z`);

console.log(`${current} → ${desired}`);

pkg.version = desired;
writeFileSync(packagePath, JSON.stringify(pkg, null, 2) + "\n");

run(`git add ${packagePath}`);
run(`git commit -m v${desired}`);
run(`git tag v${desired}`);
run("git push");
run("git push --tags");
