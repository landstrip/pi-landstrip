// SPDX-License-Identifier: Apache-2.0 OR MIT
// Copyright (c) 2026 Orgwide Contributors

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const [mode] = process.argv.slice(2);
const { VERSION: version, ASSETS: assets, NPM: npm = "npm", GH: gh = "gh" } = process.env;
const repo = "landstrip/pi-landstrip";
const project = repo.split("/")[1];
const tag = `refs/tags/${version}`;
const workflow = "publish-npm.yml";
const dirs = ["."];
const read = (file) => readFileSync(file, "utf8");
const digest = (algorithm, bytes, encoding) => createHash(algorithm).update(bytes).digest(encoding);
const run = (tool, ...args) => execFileSync(tool, args, { encoding: "utf8" }).trim();
const github = (...args) => run(gh, ...args, "-R", repo);

function inspect(dir) {
  const pkg = JSON.parse(read(`${dir}/package.json`));
  const { name, repository } = pkg;
  const expected = project;
  if (name !== expected || pkg.version !== version || pkg.private ||
      repository?.url !== `git+https://github.com/landstrip/${project}.git`) {
    throw new Error(`unexpected package: ${dir}`);
  }
  const file = `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
  const path = `${assets}/${file}`;
  const bytes = readFileSync(path);
  const sum = digest("sha256", bytes, "hex");
  if (read(`${path}.sha256`) !== `${sum}  ${file}\n`) throw new Error(`checksum mismatch: ${file}`);
  const packed = JSON.parse(execFileSync(process.env.TAR || "tar", ["-xOzf", path, "package/package.json"]));
  for (const key of ["name", "version", "repository", "dependencies", "optionalDependencies", "bin", "os", "cpu"]) {
    if (!isDeepStrictEqual(pkg[key], packed[key])) throw new Error(`${file}: unexpected ${key}`);
  }
  return { name, path, file, integrity: "sha512-" + digest("sha512", bytes, "base64") };
}

function published({ name, integrity }) {
  const spec = `${name}@${version}`;
  const result = spawnSync(npm, ["view", spec, "dist", "--json", "--prefer-online", "--fetch-retries=0"],
    { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (/\bE404\b/.test(result.stderr)) return false;
    throw new Error(result.stderr || `npm view failed: ${spec}`);
  }
  const dist = JSON.parse(result.stdout);
  if (dist.integrity !== integrity ||
      dist.attestations?.provenance?.predicateType !== "https://slsa.dev/provenance/v1") {
    throw new Error(`${spec}: registry integrity or provenance mismatch`);
  }
  return true;
}

function verifyTag() {
  run("git", "verify-tag", tag);
  const object = run("git", "rev-parse", tag);
  const head = run("git", "rev-parse", "HEAD");
  if (run("git", "rev-parse", tag + "^{commit}") !== head ||
      run("git", "ls-remote", "--refs", "origin", tag) !== object + "\t" + tag) {
    throw new Error(`${tag}: expected the same signed release locally and on origin`);
  }
  const ref = JSON.parse(run(gh, "api", `repos/${repo}/git/ref/tags/${version}`));
  if (ref.ref !== tag || ref.object.type !== "tag" || ref.object.sha !== object) {
    throw new Error(`${tag}: GitHub tag differs from local tag`);
  }
  const remote = JSON.parse(run(gh, "api", `repos/${repo}/git/tags/${object}`));
  if (!remote.verification.verified || remote.tag !== version || remote.object.type !== "commit" ||
      remote.sha !== object || remote.object.sha !== head ||
      !remote.message.split("\n").includes(`${project}: ${head}`)) {
    throw new Error(`${tag}: GitHub did not verify this revision`);
  }
  verifyFiles(remote.message);
}

function verifyFiles(notes) {
  const signed = notes.split("\n").filter(line => /^[a-f0-9]{64}  /.test(line));
  const actual = files.map(file => sums.get(file) + "  " + file);
  if (!isDeepStrictEqual(signed, actual)) throw new Error("signed asset list mismatch");
}

function inspectRelease() {
  const result = spawnSync(gh, ["release", "view", version, "-R", repo, "--json", "tagName,isDraft,assets"],
    { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (result.status === 1 && result.stderr.trim() === "release not found") return null;
    throw new Error(result.stderr);
  }
  const release = JSON.parse(result.stdout);
  if (release.tagName !== version || typeof release.isDraft !== "boolean") {
    throw new Error("invalid release metadata");
  }
  const listed = release.assets.map(({ name }) => name).sort();
  const missing = new Set(files);
  for (const name of listed) {
    if (!missing.delete(name)) throw new Error(`unexpected release asset: ${name}`);
  }
  if (listed.length) {
    const dir = mkdtempSync(join(tmpdir(), "npm-release-"));
    try {
      github("release", "download", version, "--dir", dir);
      if (!isDeepStrictEqual(listed, readdirSync(dir).sort())) {
        throw new Error("downloaded filenames differ from the release listing");
      }
      for (const name of listed) {
        if (digest("sha256", readFileSync(join(dir, name)), "hex") !== sums.get(name)) {
          throw new Error(`release asset mismatch: ${name}`);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (missing.size && !release.isDraft) throw new Error("incomplete public release");
  return { draft: release.isDraft, missing };
}

function stage() {
  let release = inspectRelease();
  if (!release) {
    const notes = run("git", "for-each-ref", "--format=%(contents:subject)%0a%0a%(contents:body)", tag);
    github("release", "create", version, "--draft", "--verify-tag", "--notes", notes,
      "--title", `${project} ${version}`);
    release = inspectRelease();
    if (!release?.draft) throw new Error("expected a new draft");
  }
  if (release.missing.size) {
    github("release", "upload", version, ...Array.from(release.missing, f => `${assets}/${f}`));
    release = inspectRelease();
    if (!release?.draft || release.missing.size) throw new Error("incomplete draft after upload");
  }
  return release.draft;
}

if (!/^\d+\.\d+\.\d+$/.test(version) || !assets) throw new Error("expected VERSION and ASSETS");
const packages = dirs.map(inspect);
const files = packages.flatMap(({ file }) => [file, file + ".sha256"]).sort();
if (!isDeepStrictEqual(files, readdirSync(assets).sort())) throw new Error("unexpected release files");
const sums = new Map(files.map(file => [file, digest("sha256", readFileSync(`${assets}/${file}`), "hex")]));
if (mode === "publish-check") {
  const release = inspectRelease();
  for (const pkg of packages) {
    if (!published(pkg) && release && !release.draft) {
      throw new Error("public release has unpublished packages");
    }
  }
} else if (mode === "publish") {
  verifyTag();
  const complete = packages.map(published).every(Boolean);
  const draft = stage();
  if (!complete) {
    if (!draft) throw new Error("public release has unpublished packages");
    const url = github("workflow", "run", workflow, "--ref", version, "-f", `version=${version}`);
    const prefix = `https://github.com/${repo}/actions/runs/`;
    if (!url.startsWith(prefix) || !/^\d+$/.test(url.slice(prefix.length))) {
      throw new Error(`expected workflow run URL, got ${url}`);
    }
    github("run", "watch", url.slice(prefix.length), "--exit-status");
    if (!packages.every(published)) throw new Error("npm publication incomplete");
  }
  if (draft) {
    verifyTag();
    const staged = inspectRelease();
    if (!staged?.draft || staged.missing.size) throw new Error("draft changed during publication");
    github("release", "edit", version, "--tag", version, "--draft=false", "--verify-tag");
    if (inspectRelease()?.draft !== false) throw new Error("expected a public release");
  }
} else if (mode === "upload") {
  if (process.env.GITHUB_REPOSITORY !== repo || process.env.GITHUB_REF !== tag ||
      !process.env.ACTIONS_ID_TOKEN_REQUEST_URL || !process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    throw new Error("expected trusted publisher on signed tag");
  }
  verifyFiles(read(process.env.NOTES));
  for (const pkg of packages) {
    if (published(pkg)) continue;
    const result = spawnSync(npm, ["publish", pkg.path, "--access", "public", "--provenance", "--ignore-scripts"],
      { encoding: "utf8" });
    if (result.error) throw result.error;
    if (result.status !== 0 && !(result.stderr.includes("E409") &&
        result.stderr.includes(`Cannot publish over previously staged version "${version}"`))) {
      throw new Error(result.stderr || `npm publish failed: ${pkg.name}`);
    }
    for (let attempt = 0; !published(pkg); attempt++) {
      if (attempt === 59) throw new Error(`${pkg.name}: publication timed out`);
      await delay(10000);
    }
  }
} else {
  throw new Error("expected publish-check, publish or upload");
}
