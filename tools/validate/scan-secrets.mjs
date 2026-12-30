#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { root } from "../shared/root.mjs";
import { walkFiles } from "../shared/walk-files.mjs";

const ignoredDirs = new Set([
  ".git",
  "node_modules",
  "private",
  "building",
  "dist",
  "coverage",
  ".release",
  ".openreceive",
  "logs",
  "tmp",
  // Composer and uv output for the PHP and Python engines; rebuilt from lockfiles.
  "vendor",
  // Strauss output: the Magento package's prefixed copy of vendor/.
  "vendor-prefixed",
  ".venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
]);
const ignoredFiles = new Set([".env", ".DS_Store"]);
// Published example secrets quoted verbatim from specs/vectors. The allowlist
// names the exact known strings — never whole files — so a REAL secret pasted
// into a spec or vector file still fails the scan.
const KNOWN_EXAMPLE_SECRETS = new Set([
  // NIP-47's published example connection string (docs/reference/nip-47.txt).
  "71a8c14c1407c113601079c4302dab36460f0ccd0ad506f1f2dc73b5100e4f3c",
  // Shared parse vectors use obviously-patterned placeholder secrets.
  "b".repeat(64),
  "d".repeat(64),
  // The same, in the vector for a code written without the slashes.
  "9".repeat(64),
]);

// Both codes connect with or without the slashes after the scheme
// (`nostr+walletconnect:<pubkey>?…` parses in every engine), so both
// spellings are a secret.
const secretPatterns = [
  {
    name: "NWC URI with 64 hex secret",
    pattern: /nostr\+walletconnect:(?:\/\/)?[^\s"'`]+[?&]secret=[0-9a-fA-F]{64}/g,
  },
  {
    name: "NWC_URI assignment with 64 hex secret",
    pattern: /NWC_URI\s*=\s*nostr\+walletconnect:(?:\/\/)?[^\s"'`]+[?&]secret=[0-9a-fA-F]{64}/g,
  },
  {
    // A swap provider code wherever it stands: in JSON, a test, a pasted log
    // line. Tests write such codes with short made-up words; a provider's own
    // key and secret are far longer, so the bar is 20 characters here.
    name: "LSC URI with real-looking credential",
    pattern: /lightning\+swapconnect:(?:\/\/)?[^\s"'`]+[?&](?:key|secret)=[A-Za-z0-9_./+=:-]{20,}/g,
  },
  {
    name: "LSC_URI assignment with real-looking credential",
    pattern:
      /LSC_URI_(?:PRIMARY|BACKUP)\s*=\s*lightning\+swapconnect:(?:\/\/)?[^\s"'`]+[?&](?:key|secret)=[A-Za-z0-9_./+=:-]{16,}/g,
  },
  {
    name: "FixedFloat secret assignment",
    pattern: /(?:OPENRECEIVE_SWAP_)?FIXED_FLOAT_SECRET\s*=\s*["']?[A-Za-z0-9_./+=:-]{16,}/g,
  },
  {
    name: "provider_token value",
    pattern: /provider_token["']?\s*[:=]\s*["'][A-Za-z0-9_./+=:-]{16,}["']/g,
  },
  {
    name: "X-API-SIGN value",
    pattern: /X-API-SIGN["']?\s*[:=]\s*["'][0-9a-fA-F]{32,}["']/g,
  },
];

/**
 * The names of the secret patterns a text holds. Exported for the test.
 * Every occurrence is checked: an allowlisted example secret earlier in the
 * file must not shadow a real secret later in the same file.
 */
export function secretFindings(text) {
  const names = [];
  for (const check of secretPatterns) {
    for (const match of text.matchAll(check.pattern)) {
      const hexSecret = match[0].match(/(?:secret=|["'])([0-9a-fA-F]{32,64})/);
      if (hexSecret !== null && KNOWN_EXAMPLE_SECRETS.has(hexSecret[1].toLowerCase())) continue;
      names.push(check.name);
      break;
    }
  }
  return names;
}

function walk(dir) {
  return walkFiles(dir, {
    ignoreDirs: ignoredDirs,
    filter: (_entry, fullPath) => {
      const relPath = path.relative(root, fullPath);
      if (ignoredFiles.has(relPath)) return false;
      if (relPath.startsWith(".env.")) return false;
      return true;
    },
  });
}

function trackedFiles() {
  try {
    const output = execFileSync("git", ["ls-files", "-z"], {
      cwd: root,
      encoding: "utf8",
    });

    return output
      .split("\0")
      .filter(Boolean)
      .map((file) => path.join(root, file));
  } catch {
    return [];
  }
}

function isEnvFile(relativePath) {
  if (relativePath === ".env.example") return false;
  // A trial fixture is a stand-in user app; Laravel ships its stock template.
  if (/^trials\/platforms\/[^/]+\/fixture\/\.env\.example$/.test(relativePath)) return false;
  // Symfony commits .env with defaults (no codes, no real secret) and its
  // runtime refuses to boot without one; machine values go in .env.local.
  if (relativePath === "examples/symfony-starter/.env") return false;
  const fileName = path.basename(relativePath);
  return (
    fileName === ".env" ||
    fileName.startsWith(".env.") ||
    fileName.endsWith(".env") ||
    fileName.includes(".env.")
  );
}

/**
 * Files git does not track yet and does not ignore: what the next `git add`
 * could pick up. Undefined outside a git checkout (an unpacked archive).
 */
function untrackedFiles() {
  try {
    const output = execFileSync("git", ["ls-files", "-z", "--others", "--exclude-standard"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
    return output
      .split("\0")
      .filter(Boolean)
      .filter((file) => !ignoredFiles.has(file) && !file.startsWith(".env."))
      .filter((file) => !file.split("/").some((part) => ignoredDirs.has(part)))
      .map((file) => path.join(root, file));
  } catch {
    return undefined;
  }
}

function filesToScan() {
  const files = new Map();

  // A file git ignores cannot be committed, and a local checkout holds many
  // (scratch notes, a test wallet hub's own code, build output). Only without
  // git is the whole folder walked.
  for (const file of untrackedFiles() ?? walk(root)) {
    files.set(path.relative(root, file), file);
  }

  for (const file of trackedFiles()) {
    files.set(path.relative(root, file), file);
  }

  return [...files.values()];
}

// An absolute path into a home folder publishes a contributor's account name on
// GitHub. Tracked files only: gitignored local notes may keep absolute paths.
const HOME_FOLDER_PATH = /(?<![\w.-])(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[\w.-]+/;

function scan() {
  const findings = [];

  for (const file of trackedFiles()) {
    const relativePath = path.relative(root, file);
    if (!existsSync(file)) continue;
    if (isEnvFile(relativePath)) {
      findings.push(`${relativePath}: tracked env file is forbidden`);
    }
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const homePath = text.match(HOME_FOLDER_PATH);
    if (homePath !== null) {
      findings.push(`${relativePath}: home folder path ${homePath[0]} (use a repo-relative path)`);
    }
  }

  for (const file of filesToScan()) {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }

    for (const name of secretFindings(text)) {
      findings.push(`${path.relative(root, file)}: ${name}`);
    }
  }

  if (findings.length > 0) {
    console.error("Potential secrets found:");
    for (const finding of findings) console.error(`- ${finding}`);
    process.exit(1);
  }

  console.log("Secret scan passed.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) scan();
