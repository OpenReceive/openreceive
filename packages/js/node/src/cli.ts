import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import {
  formatInvalidNwcMessage,
  NwcUriParseError,
  OPENRECEIVE_NWC_CODE_HELP_URL,
  parseNwcUri,
} from "@openreceive/core";
import { createNwcReceiveClient } from "./alby-nwc.ts";
import { LSC_ENV_NAMES, readLscConnectionsFromEnvironment } from "./lsc-uri.ts";
import { normalizeNwcWalletError } from "./nwc/errors.ts";
import { runScaffoldPayments, SCAFFOLD_PAYMENTS_HELP } from "./scaffold/index.ts";
import { scanBuild } from "./scan-build.ts";
import { redactSecrets } from "./service/logging.ts";

export interface CliIo {
  write(message: string): void;
}

/** The doctor probe methods a wallet client must answer. */
export interface DoctorWalletClient {
  preflight(): Promise<{
    readonly methods: readonly string[];
    readonly spendCapabilityAdvertised: boolean;
    readonly warnings: readonly string[];
  }>;
  listTransactions(request: { readonly limit: number }): Promise<unknown>;
  close(): Promise<void>;
}

export interface CliOptions {
  readonly argv: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly stdout?: CliIo;
  readonly stderr?: CliIo;
  readonly stdin?: NodeJS.ReadableStream;
  readonly isTTY?: boolean;
  readonly prompt?: (question: string) => Promise<string>;
  /**
   * Testing seam for `doctor`: builds the wallet client the relay probe uses.
   * Defaults to the real NWC client.
   */
  readonly walletClientFactory?: (options: {
    connectionString: string;
    allowSpendCapableWallet: boolean;
    spendCapabilityWarning: (message: string) => void;
  }) => DoctorWalletClient;
}

const HELP = `
Usage: openreceive <command> [options]

Commands:
  doctor              Validate server configuration: Node, NWC_URI, swap
                      providers, and a receive-only wallet probe over the relay.
                      Reads the env files Next.js reads, first one wins:
                      .env.development.local, .env.local, .env.development,
                      .env (the production files when NODE_ENV=production),
                      for variables the environment does not set. --db and
                      --url extend the checks; exits 1 on problems.
  debug-report        Print the same diagnostics as a redacted support report
                      (alias of doctor; always exits 0).
  scaffold payments   Emit the openreceive_payments + openreceive_meta migration and wiring guide for your ORM.
  skills install      Copy bundled agent skills into .agents/skills.
                      --dir <path> selects another directory (e.g. .claude/skills).

Options:
  -h, --help           Show this help.

Doctor options:
  --db <target>             Also check the payment tables exist: a SQLite file
                            path, or a postgres:// / mysql:// URL (the matching
                            driver is loaded from this project's node_modules).
  --url <base-url>          Also check the OpenReceive routes answer on a
                            running app, e.g. --url http://localhost:3000.
  --prefix <path>           Route prefix for --url (default /openreceive).
  --table-name <name>       Payments table for --db (default openreceive_payments).
  --meta-table-name <name>  Reconcile-gate table for --db (default openreceive_meta).
  --offline                 Skip the wallet relay probe.
  --scan-build <dir>        Run alone, after a production build: search <dir>
                            for NWC_URI and LSC_URI_* codes read from the
                            environment and env files. Prints code names and
                            relative paths only; exits 1 on a hit.
`.trim();

export async function runCli(options: CliOptions): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const [command = "help", ...args] = options.argv;
  try {
    if (["help", "--help", "-h"].includes(command)) {
      stdout.write(`${HELP}\n`);
      return 0;
    }
    if (command === "doctor" || command === "debug-report") {
      // Agents check a command's usage before running it; that is not a failure.
      if (args.some((arg) => arg === "--help" || arg === "-h")) {
        stdout.write(`${HELP}\n`);
        return 0;
      }
      const flags = parseDiagnosticsArgv(args);
      if (flags.scanBuild !== undefined) {
        if (command !== "doctor" || flags.db !== undefined || flags.url !== undefined) {
          throw new Error("--scan-build runs alone: `openreceive doctor --scan-build <dir>`.");
        }
        const scan = scanBuild({
          dir: flags.scanBuild,
          cwd,
          env,
          // Both modes: this runs after a production build, often with no NODE_ENV set.
          envFiles: [
            ...new Set([...envFileNames({ NODE_ENV: "production" }), ...envFileNames({})]),
          ],
        });
        stdout.write(`${scan.lines.join("\n")}\n`);
        return scan.ok ? 0 : 1;
      }
      return await runDiagnostics({
        command,
        flags,
        env,
        cwd,
        stdout,
        walletClientFactory: options.walletClientFactory,
      });
    }
    if (command === "skills") {
      if (
        args[0] !== "install" ||
        !(
          args.length === 1 ||
          (args.length === 3 && args[1] === "--dir" && args[2] && !args[2].startsWith("--"))
        )
      ) {
        throw new Error("Usage: openreceive skills install [--dir <path>]");
      }
      const source = realpathSync(fileURLToPath(new URL("../skills/", import.meta.url)));
      let target = path.resolve(cwd, args[2] ?? ".agents/skills");
      const names = ["integrate-openreceive", "debug-openreceive-payment"];
      // Check the bundle before replacing any installed skill.
      for (const name of names) {
        if (!existsSync(path.join(source, name, "SKILL.md"))) {
          throw new Error(`Bundled skill missing: ${name}. Reinstall @openreceive/node.`);
        }
      }
      mkdirSync(target, { recursive: true });
      target = realpathSync(target);
      if (target === source || target.startsWith(`${source}${path.sep}`)) {
        throw new Error("Choose a skills directory outside the installed package's bundle.");
      }
      for (const name of names) {
        const destination = path.join(target, name);
        rmSync(destination, { recursive: true, force: true });
        cpSync(path.join(source, name), destination, { recursive: true });
        stdout.write(`Wrote ${destination}\n`);
      }
      stdout.write("For Claude Code: openreceive skills install --dir .claude/skills\n");
      return 0;
    }
    if (command === "scaffold") {
      const [target = "help", ...scaffoldArgs] = args;
      if (target === "help" || target === "--help" || target === "-h") {
        stdout.write(`${SCAFFOLD_PAYMENTS_HELP}\n`);
        return 0;
      }
      if (target !== "payments") {
        throw new Error(`Unknown scaffold target: ${target}. Only "payments" is supported.`);
      }
      return await runScaffoldPayments({
        argv: scaffoldArgs,
        cwd,
        stdout,
        stderr,
        stdin: options.stdin,
        isTTY: options.isTTY,
        prompt: options.prompt,
      });
    }
    stderr.write(`Unknown OpenReceive command: ${command}\n\n${HELP}\n`);
    return 1;
  } catch (error) {
    stderr.write(`${safeErrorMessage(error)}\n`);
    return 1;
  }
}

interface DiagnosticsFlags {
  readonly db?: string;
  readonly url?: string;
  readonly prefix: string;
  readonly tableName: string;
  readonly metaTableName: string;
  readonly offline: boolean;
  readonly scanBuild?: string;
}

function parseDiagnosticsArgv(args: readonly string[]): DiagnosticsFlags {
  const flags = {
    db: undefined as string | undefined,
    url: undefined as string | undefined,
    prefix: "/openreceive",
    tableName: "openreceive_payments",
    metaTableName: "openreceive_meta",
    offline: false,
    scanBuild: undefined as string | undefined,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const valueFor = (name: string): string => {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${name} needs a value. See \`openreceive --help\`.`);
      }
      index += 1;
      return value;
    };
    if (arg === "--db") flags.db = valueFor("--db");
    else if (arg === "--url") flags.url = valueFor("--url");
    else if (arg === "--prefix") flags.prefix = valueFor("--prefix");
    else if (arg === "--table-name") flags.tableName = valueFor("--table-name");
    else if (arg === "--meta-table-name") flags.metaTableName = valueFor("--meta-table-name");
    else if (arg === "--offline") flags.offline = true;
    else if (arg === "--scan-build") flags.scanBuild = valueFor("--scan-build");
    else throw new Error(`Unexpected option: ${arg}. See \`openreceive --help\`.`);
  }
  if (!flags.prefix.startsWith("/")) flags.prefix = `/${flags.prefix}`;
  return flags;
}

const WALLET_PROBE_TIMEOUT_MS = 10_000;
const HTTP_PROBE_TIMEOUT_MS = 5_000;
// Mirrors the service's override parsing ("Use 1/true/yes to enable.").
const SPEND_OVERRIDE_TRUE = new Set(["1", "true", "yes"]);

interface CheckResult {
  readonly ok: boolean;
  readonly lines: readonly string[];
}

async function runDiagnostics(input: {
  readonly command: "doctor" | "debug-report";
  readonly flags: DiagnosticsFlags;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly stdout: CliIo;
  readonly walletClientFactory?: CliOptions["walletClientFactory"];
}): Promise<number> {
  const { flags } = input;
  const { env, files, checked } = withEnvFiles(input.env, input.cwd);
  const nwc = env.NWC_URI?.trim();
  let nwcError: unknown;
  try {
    if (nwc) parseNwcUri(nwc);
  } catch (error) {
    nwcError =
      error instanceof NwcUriParseError
        ? new Error(formatInvalidNwcMessage({ reason: error.description }))
        : error;
  }
  let lscConnections = 0;
  let lscError: unknown;
  try {
    lscConnections = readLscConnectionsFromEnvironment(env).length;
  } catch (error) {
    lscError = error;
  }

  const lines = [
    `OpenReceive ${input.command}`,
    agentSkillsLine(input.cwd, env.HOME ?? env.USERPROFILE),
    `node: ${process.version}`,
    `cwd: ${input.cwd}`,
    `env files: ${files.length > 0 ? files.join(", ") : `none used (checked ${checked.join(", ")})`}`,
    "storage: payment-attempt rows live in the host database (no separate store)",
    `NWC_URI: ${nwcError === undefined ? (nwc ? "present-redacted" : "missing") : safeErrorMessage(nwcError)}`,
    `LSC_URI codes: ${lscError === undefined ? `${lscConnections} (format checked; the swap provider is not contacted)` : safeErrorMessage(lscError)}`,
  ];
  let failed = nwcError !== undefined || !nwc || lscError !== undefined;

  if (nwc && nwcError === undefined && !flags.offline) {
    const wallet = await probeWallet({
      nwc,
      env,
      walletClientFactory: input.walletClientFactory,
    });
    failed = failed || !wallet.ok;
    lines.push(...wallet.lines);
  } else if (flags.offline) {
    lines.push("wallet: probe skipped (--offline)");
  } else {
    lines.push("wallet: probe skipped (no parseable NWC_URI to probe)");
  }

  if (flags.db === undefined) {
    lines.push(
      "database: skipped — pass --db <sqlite file | postgres:// | mysql:// URL> to check the payment tables exist",
    );
  } else {
    const database = await checkDatabaseMigrated({
      ...flags,
      db: flags.db,
      cwd: input.cwd,
      supabaseCa: env.SUPABASE_CA_CERT,
    });
    failed = failed || !database.ok;
    lines.push(...database.lines);
  }

  if (flags.url === undefined) {
    lines.push(
      "routes: skipped — pass --url http://localhost:3000 to check the OpenReceive routes answer",
    );
  } else {
    const routes = await checkRoutesMounted({ url: flags.url, prefix: flags.prefix });
    failed = failed || !routes.ok;
    lines.push(...routes.lines);
  }

  input.stdout.write(`${lines.join("\n")}\n`);
  // doctor is a health gate (non-zero on problems); debug-report is a support
  // artifact — a missing NWC_URI is exactly what it exists to show, so it
  // always exits 0.
  if (input.command === "debug-report") return 0;
  return failed ? 1 : 0;
}

/**
 * Next's env files in Next's order: the first file that sets a variable wins.
 * v0 writes a project's variables to .env.development.local.
 */
function envFileNames(env: NodeJS.ProcessEnv): string[] {
  const mode = env.NODE_ENV === "production" ? "production" : "development";
  return [`.env.${mode}.local`, ".env.local", `.env.${mode}`, ".env"];
}
const DOCTOR_ENV_NAMES = new Set<string>([
  "NWC_URI",
  ...LSC_ENV_NAMES,
  "OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC",
  "SUPABASE_CA_CERT",
]);

/**
 * Where an agent already finds the integrate-openreceive skill: a copy in the
 * project's skills folders, or the Claude Code plugin enabled in project or
 * user settings. Doctor suggests an install only when it finds none.
 */
function agentSkillsLine(cwd: string, home: string | undefined): string {
  for (const dir of [".agents/skills", ".claude/skills"]) {
    if (existsSync(path.join(cwd, dir, "integrate-openreceive", "SKILL.md"))) {
      return `Agent skills: installed (${dir}/integrate-openreceive)`;
    }
  }
  const settings: [label: string, file: string][] = [
    [".claude/settings.local.json", path.join(cwd, ".claude", "settings.local.json")],
    [".claude/settings.json", path.join(cwd, ".claude", "settings.json")],
  ];
  if (home) settings.push(["~/.claude/settings.json", path.join(home, ".claude", "settings.json")]);
  for (const [label, file] of settings) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (parsed?.enabledPlugins?.["openreceive@openreceive"] === true) {
        return `Agent skills: installed (${label} enables the openreceive plugin)`;
      }
    } catch {
      // Missing or not JSON: Claude Code would not load the plugin from it either.
    }
  }
  return `Agent skills: optional, not part of setup — later, \`npx openreceive skills install\` gives your agent OpenReceive's skills`;
}

/**
 * Fill doctor's variables from the project's env files, the way the app's own
 * loader does: the environment wins, then the files in Next's order. Without
 * this, an agent has to get the codes into a shell first, and sourcing the file
 * splits each URI at its `&` and prints the pieces. Only file names are
 * reported, never values.
 */
function withEnvFiles(
  env: NodeJS.ProcessEnv,
  cwd: string,
): { env: NodeJS.ProcessEnv; files: string[]; checked: string[] } {
  const merged = { ...env };
  const files: string[] = [];
  const checked = envFileNames(env);
  for (const name of checked) {
    const file = path.join(cwd, name);
    if (!existsSync(file)) continue;
    let used = false;
    for (const [key, value] of Object.entries(parseEnv(readFileSync(file, "utf8")))) {
      if (!DOCTOR_ENV_NAMES.has(key) || merged[key] !== undefined) continue;
      merged[key] = value;
      used = true;
    }
    if (used) files.push(name);
  }
  return { env: merged, files, checked };
}

const WALLET_SILENT_MESSAGE = `the wallet published its details but did not answer a signed request within ${WALLET_PROBE_TIMEOUT_MS / 1000}s. The secret in NWC_URI may be wrong, or the wallet may be offline. Copy the code from your wallet again and rerun.`;

/** The line for a wallet that refused this code; undefined for any other failure. */
function walletRefusalLine(error: unknown): string | undefined {
  if (normalizeNwcWalletError(error).code !== "UNAUTHORIZED") return undefined;
  return `wallet: the wallet refused this code (UNAUTHORIZED). The secret in NWC_URI is wrong, or the connection was removed from the wallet. Get a fresh receive-only code: ${OPENRECEIVE_NWC_CODE_HELP_URL}`;
}

/**
 * Connect to the wallet relay and prove the code is receive-only, exactly as
 * boot preflight would — so `doctor` catches a spend-capable or unreachable
 * wallet before the first payer does.
 */
async function probeWallet(input: {
  readonly nwc: string;
  readonly env: NodeJS.ProcessEnv;
  readonly walletClientFactory?: CliOptions["walletClientFactory"];
}): Promise<CheckResult> {
  const allowSpendCapableWallet = SPEND_OVERRIDE_TRUE.has(
    input.env.OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC?.trim().toLowerCase() ?? "",
  );
  const overrideWarnings: string[] = [];
  const factory =
    input.walletClientFactory ??
    ((options: {
      connectionString: string;
      allowSpendCapableWallet: boolean;
      spendCapabilityWarning: (message: string) => void;
    }): DoctorWalletClient => createNwcReceiveClient(options));
  const client = factory({
    connectionString: input.nwc,
    allowSpendCapableWallet,
    spendCapabilityWarning: (message) => overrideWarnings.push(message),
  });
  let timer: NodeJS.Timeout | undefined;
  const inTime = <T>(work: Promise<T>, message: string): Promise<T> =>
    Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), WALLET_PROBE_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
  try {
    const summary = await inTime(
      client.preflight(),
      `no relay answered within ${WALLET_PROBE_TIMEOUT_MS / 1000}s. Check the network and the wss relay in the NWC code, or rerun with --offline.`,
    );
    if (summary.spendCapabilityAdvertised) {
      // Reachable only with the explicit override; without it preflight throws.
      return {
        ok: false,
        lines: [
          `wallet: reachable but SPEND-CAPABLE (override active). A leaked code can drain this wallet — mint a receive-only code: ${OPENRECEIVE_NWC_CODE_HELP_URL}`,
          ...summary.warnings.map((warning) => `wallet: ${warning}`),
        ],
      };
    }
    // Everything read so far is public: a wallet publishes its methods for
    // anyone to read, so a wrong secret gets this far. Only a signed request
    // proves the wallet accepts this code, and reading a history row changes
    // nothing.
    try {
      await inTime(client.listTransactions({ limit: 1 }), WALLET_SILENT_MESSAGE);
    } catch (error) {
      if (normalizeNwcWalletError(error).code === "TIMEOUT") throw new Error(WALLET_SILENT_MESSAGE);
      throw error;
    }
    return {
      ok: true,
      lines: [
        `wallet: reachable, receive-only: none of its methods can send (${summary.methods.join(", ")})`,
        ...summary.warnings.map((warning) => `wallet: ${warning}`),
      ],
    };
  } catch (error) {
    return { ok: false, lines: [walletRefusalLine(error) ?? `wallet: ${safeErrorMessage(error)}`] };
  } finally {
    try {
      await client.close();
    } catch {
      // Closing a half-connected probe client must not mask the probe result.
    }
  }
}

/**
 * Prove the scaffolded migration was actually applied: both tables exist in
 * the database the host will hand to OpenReceive. SQLite uses the built-in
 * driver; postgres/mysql load `pg` / `mysql2` from the host project, which has
 * them if it talks to that database at all.
 */
async function checkDatabaseMigrated(input: {
  readonly db: string;
  readonly supabaseCa: string | undefined;
  readonly cwd: string;
  readonly tableName: string;
  readonly metaTableName: string;
}): Promise<CheckResult> {
  const fix = `run \`npx openreceive scaffold payments --orm <your orm>\` and apply the emitted migration through your normal workflow — https://openreceive.org/guides/storage.md`;
  try {
    const present = await listPresentTables(input);
    const missing = [input.tableName, input.metaTableName].filter(
      (table) => !present.includes(table),
    );
    if (missing.length === 0) {
      return {
        ok: true,
        lines: [`database: ${input.tableName} and ${input.metaTableName} present`],
      };
    }
    return {
      ok: false,
      lines: [`database: ${missing.join(" and ")} missing — the migration has not run; ${fix}`],
    };
  } catch (error) {
    return { ok: false, lines: [`database: ${safeErrorMessage(error)}`] };
  }
}

/**
 * Supabase signs its database certificate with an authority Node does not
 * know, so the Supabase guide has the app pass SUPABASE_CA_CERT to `pg`.
 * Doctor connects the same way. The URL's sslmode would win over `ssl`.
 */
function postgresConnection(
  db: string,
  supabaseCa: string | undefined,
): { readonly connectionString: string; readonly ssl?: { readonly ca: string } } {
  if (!supabaseCa || !URL.canParse(db)) return { connectionString: db };
  const url = new URL(db);
  if (!/\.supabase\.(?:co|com)$/i.test(url.hostname)) return { connectionString: db };
  url.searchParams.delete("sslmode");
  return { connectionString: url.toString(), ssl: { ca: supabaseCa } };
}

async function listPresentTables(input: {
  readonly db: string;
  readonly supabaseCa: string | undefined;
  readonly cwd: string;
  readonly tableName: string;
  readonly metaTableName: string;
}): Promise<string[]> {
  const tables = [input.tableName, input.metaTableName];
  if (/^postgres(ql)?:/.test(input.db)) {
    const pg = await importFromHostProject<{
      Client: new (
        options: object,
      ) => {
        connect(): Promise<void>;
        query(sql: string, values: string[]): Promise<{ rows: Record<string, unknown>[] }>;
        end(): Promise<void>;
      };
    }>("pg", input.cwd);
    const client = new pg.Client({
      ...postgresConnection(input.db, input.supabaseCa),
      connectionTimeoutMillis: HTTP_PROBE_TIMEOUT_MS,
    });
    await client.connect();
    try {
      const result = await client.query(
        "SELECT to_regclass($1) AS a, to_regclass($2) AS b",
        tables,
      );
      const row = result.rows[0] ?? {};
      return tables.filter((_, index) => row[index === 0 ? "a" : "b"] !== null);
    } finally {
      await client.end();
    }
  }
  if (/^mysql:/.test(input.db)) {
    const mysql = await importFromHostProject<{
      createConnection(url: string): Promise<{
        query(sql: string, values: string[]): Promise<[Record<string, unknown>[], unknown]>;
        end(): Promise<void>;
      }>;
    }>("mysql2/promise", input.cwd);
    const connection = await mysql.createConnection(input.db);
    try {
      const [rows] = await connection.query(
        "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name IN (?, ?)",
        tables,
      );
      return rows.map((row) => String(row.name));
    } finally {
      await connection.end();
    }
  }
  const sqlitePath = path.isAbsolute(input.db) ? input.db : path.join(input.cwd, input.db);
  if (!existsSync(sqlitePath)) {
    throw new Error(
      `no SQLite database at ${sqlitePath}. Pass the file your app opens, or a postgres:// / mysql:// URL.`,
    );
  }
  const sqlite = await import("node:sqlite").catch((error: unknown) => {
    // Node 22.5–22.12 ship node:sqlite behind a flag.
    if ((error as { code?: string }).code !== "ERR_UNKNOWN_BUILTIN_MODULE") throw error;
    return undefined;
  });
  if (sqlite === undefined) {
    // An app on such a Node that works uses better-sqlite3, so read the file
    // with the app's own driver rather than failing a check the app passes.
    const BetterSqlite = await importFromHostProject<
      new (
        file: string,
        options: { readonly readonly: boolean; readonly fileMustExist: boolean },
      ) => {
        prepare(sql: string): { all(...values: string[]): unknown[] };
        close(): void;
      }
    >("better-sqlite3", input.cwd).catch(() => {
      throw new Error(
        `Node ${process.version} keeps node:sqlite behind a flag, and this app has no better-sqlite3 to read the file with. Rerun as \`NODE_OPTIONS=--experimental-sqlite npx openreceive doctor …\`, or upgrade to Node 22.13 or newer.`,
      );
    });
    const database = new BetterSqlite(sqlitePath, { readonly: true, fileMustExist: true });
    try {
      const rows = database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?)")
        .all(...tables) as { name: string }[];
      return rows.map((row) => row.name);
    } finally {
      database.close();
    }
  }
  const { DatabaseSync } = sqlite;
  const database = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const rows = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?)")
      .all(...tables) as { name: string }[];
    return rows.map((row) => row.name);
  } finally {
    database.close();
  }
}

/** Import a database driver from the project the CLI runs in, not from ours. */
async function importFromHostProject<T>(specifier: string, cwd: string): Promise<T> {
  let resolved: string;
  try {
    resolved = createRequire(path.join(cwd, "package.json")).resolve(specifier);
  } catch {
    throw new Error(
      `this database needs the ${JSON.stringify(specifier.split("/")[0])} driver, which is not installed here. Install it (\`npm install ${specifier.split("/")[0]}\`) or point --db at the SQLite file directly.`,
    );
  }
  const mod = (await import(pathToFileURL(resolved).href)) as { default?: T } & T;
  return (mod.default ?? mod) as T;
}

/**
 * Prove the OpenReceive router actually answers on the running app: any
 * unknown path under the prefix returns the router's own JSON 404, which no
 * framework fallback produces.
 */
async function checkRoutesMounted(input: {
  readonly url: string;
  readonly prefix: string;
}): Promise<CheckResult> {
  const base = input.url.replace(/\/+$/, "");
  const prefix = input.prefix.replace(/\/+$/, "");
  const probe = `${base}${prefix}/__doctor-probe__`;
  const fix = `mount the router (\`app.use(openreceive)\` — https://openreceive.org/guides/quickstart-node.md), or pass --prefix if it is mounted somewhere other than ${prefix}`;
  let response: Response;
  try {
    response = await fetch(probe, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(HTTP_PROBE_TIMEOUT_MS),
    });
  } catch (error) {
    return {
      ok: false,
      lines: [
        `routes: could not reach ${base} (${safeErrorMessage(error)}) — is the app running at that URL?`,
      ],
    };
  }
  let body: unknown;
  try {
    body = JSON.parse(await response.text());
  } catch {
    body = undefined;
  }
  const message =
    typeof body === "object" && body !== null && "message" in body
      ? String((body as { message: unknown }).message)
      : "";
  if (message.startsWith("No OpenReceive route matched")) {
    const unparsed = await unparsedJsonBody(probe);
    if (unparsed !== undefined) {
      return {
        ok: false,
        lines: [
          `routes: the router answers at ${base}${prefix}, but every POST fails: ${unparsed}`,
        ],
      };
    }
    return { ok: true, lines: [`routes: OpenReceive router answering at ${base}${prefix}`] };
  }
  return {
    ok: false,
    lines: [
      `routes: nothing OpenReceive answered at ${base}${prefix} (HTTP ${response.status}) — ${fix}`,
    ],
  };
}

/**
 * A GET reaches the router even when no JSON body parser runs before it.
 * The Express adapter now reads such a body itself, but an older one, or a
 * middleware that drains the body without setting `req.body`, makes every
 * checkout POST answer 500. POST a JSON body to the same unmatched path: a
 * readable body gets the router's 404 (no route runs, so no wallet scan), an
 * unreadable one the adapter's own 500. Only that 500 fails; any other
 * answer, such as an app's CSRF refusal, says nothing about the parser.
 */
async function unparsedJsonBody(probe: string): Promise<string | undefined> {
  try {
    const response = await fetch(probe, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(HTTP_PROBE_TIMEOUT_MS),
    });
    if (response.status !== 500) return undefined;
    const body = JSON.parse(await response.text()) as { message?: unknown };
    const message = typeof body.message === "string" ? body.message : "";
    return message.includes("no body parser had read") ? message : undefined;
  } catch {
    return undefined;
  }
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof Error) return redactSecrets(error.message);
  if (typeof error === "string") return redactSecrets(error);
  return "OpenReceive command failed.";
}

export {
  finalizeScaffoldOptions,
  parseScaffoldPaymentsArgv,
  renderScaffoldPaymentsFiles,
  runScaffoldPayments,
} from "./scaffold/index.ts";
