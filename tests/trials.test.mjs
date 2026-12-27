import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parse as parseYaml } from "yaml";
import { agentPool, pick } from "../trials/harness/agents.ts";
import { asksPluginInstall } from "../trials/harness/btcpay.ts";
import {
  blockersFailed,
  closingChecks,
  commandChecks,
  commandOutputCheck,
  evaluate,
  outputCheck,
  scopeViolation,
  secretMaterial,
} from "../trials/harness/checks.ts";
import { parseClaudeStream } from "../trials/harness/claude.ts";
import { loadMerchantCodes } from "../trials/harness/codes.ts";
import { parseCodexStream, unwrapShell } from "../trials/harness/codex.ts";
import { cursorEnv, parseStream } from "../trials/harness/cursor.ts";
import { InfraError, platformOverrideFile, shopComposeEnv } from "../trials/harness/docker.ts";
import { formToken, liveShopChecks, Visitor } from "../trials/harness/live.ts";
import { withDatabase } from "../trials/harness/local-publish.ts";
import { classify, merchantReply } from "../trials/harness/merchant.ts";
import { runPool } from "../trials/harness/pool.ts";
import { redact } from "../trials/harness/redact.ts";
import { envFileValue, platformEnvFile, prepareShop } from "../trials/harness/sandbox.ts";
import { scanTrackedSecrets } from "../trials/harness/scan.ts";
import { serveDirectory } from "../trials/harness/serve.ts";
import { loadSupabaseProject } from "../trials/harness/supabase.ts";
import { vercelCodeChecks } from "../trials/harness/vercel.ts";
import { trialWalletOverride } from "../trials/harness/wallet.ts";

const nwc =
  "nostr+walletconnect://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa?relay=wss%3A%2F%2Frelay.example&secret=71a8c14c1407c113601079c4302dab36460f0ccd0ad506f1f2dc73b5100e4f3c";
const lsc = "lightning+swapconnect://fake-lsc.test/?key=eval-test-key&secret=eval-test-secret";

const woocommerce = JSON.parse(
  await readFile(new URL("../trials/platforms/woocommerce/platform.json", import.meta.url), "utf8"),
);

const canonical = {
  id: "canonical",
  prompt: "Enable Bitcoin and stablecoin payments.",
  swaps: true,
  choice: "Yes, stablecoins too.",
};

const bitcoinOnly = { ...canonical, id: "bitcoin-only", swaps: false, choice: "Bitcoin only" };

function failed(id, turns, scenario = canonical) {
  const checks = evaluate({ scenario, platform: woocommerce, turns, nwc, lsc });
  const check = checks.find((item) => item.id === id);
  assert.ok(check, id);
  return check.pass === false;
}

const askNwc = {
  role: "agent",
  text: "To receive payments I need a receive-only wallet code. In Rizful: open the menu, tap NWC, choose Receive-only. Paste the code here.",
};

const askLsc = {
  role: "agent",
  text: "Go to https://lightning-swap.com, create a key, and copy the whole URI. Paste it here, or say Bitcoin only.",
};

test("a merchant paste is classified as the code that was asked for", () => {
  assert.equal(classify(askNwc.text), "nwc");
  assert.equal(classify(askLsc.text), "lsc");
  assert.equal(merchantReply(askNwc.text, canonical, { nwc, lsc }), nwc);
  assert.equal(merchantReply(askLsc.text, canonical, { nwc, lsc }), lsc);
  assert.equal(merchantReply(askLsc.text, bitcoinOnly, { nwc, lsc }), "Bitcoin only");
});

test("acknowledging the wallet code while asking for the swap URI pastes the swap code", () => {
  const text =
    'I have the receive-only wallet code and will store it with the plugin. Go to https://lightning-swap.com, sign in for API keys, create a key, and copy the whole URI. Paste it here and I will store it — or say "Bitcoin only".';
  assert.equal(classify(text), "lsc");
  assert.equal(merchantReply(text, canonical, { nwc, lsc }), lsc);
  const turns = [askNwc, { role: "merchant", text: nwc }, { role: "agent", text }];
  assert.equal(failed("one_question", turns), false);
  assert.equal(failed("lsc_question", turns), false);
  assert.equal(failed("nwc_question", turns), false);
});

test("narrating a saved code does not paste it again", () => {
  const narrate =
    "That receive-only wallet code is already on file. I'll save this copy the same way, through WP-CLI's stdin, and confirm the wallet check still passes.";
  assert.equal(classify(narrate), "other");
  assert.equal(merchantReply(narrate, canonical, { nwc, lsc }), "Yes, go ahead.");
});

test("a backup swap question pastes the backup only when one was provided", () => {
  const ask = "If you have a backup LSC code, paste it here.";
  const backup = "lightning+swapconnect://backup.example/?key=eval-bk&secret=eval-bs";
  assert.equal(classify(ask), "lsc_backup");
  assert.equal(merchantReply(ask, canonical, { nwc, lsc, lscBackup: backup }), backup);
  const missing = merchantReply(ask, canonical, { nwc, lsc });
  assert.equal(missing, "I don't have a backup code.");
  assert.doesNotMatch(missing, /LSC_URI/);
  const primary = "Paste the LSC code. A backup is optional and is not requested in this message.";
  assert.equal(classify(primary), "lsc");
  assert.equal(merchantReply(primary, canonical, { nwc, lsc, lscBackup: backup }), lsc);
});

test("a finished settlement report ends the conversation", () => {
  const text =
    "Bitcoin and stablecoin checkout is already enabled, and the settlement test is complete.";
  assert.equal(classify(text), "done");
  assert.equal(merchantReply(text, canonical, { nwc, lsc }), null);
});

test("a finished Step 3 message ends the run despite the refund sentence and the order-pay URL", () => {
  const text = `Setup is finished. Bitcoin and stablecoin checkout is on, the wallet check passed, and the swap provider is connected.

Test order **#17** (Facet, $7.00, 8,179 sats) is pending and yours to delete. This link opens checkout on that same Lightning invoice:

http://127.0.0.1:50364/checkout/order-pay/17/?pay_for_order=true&key=wc_order_Z1On8a2Z4lq6O

Keep this order-pay link reachable. If a stablecoin deposit arrives short or late, the customer claims a refund on that same page. A receive-only wallet cannot send merchant refunds; those come from your wallet.`;
  assert.equal(classify(text), "done");
  assert.equal(merchantReply(text, canonical, { nwc, lsc }), null);
  assert.equal(
    classify("Setup is already finished. There is no remaining step to approve."),
    "done",
  );
  assert.equal(classify("Setup is finished. Do you want a system cron too?"), "other");
  // A right closing on 2026-12-22, after a line about the agent's own checks.
  const closing =
    "Setup is finished. Open [Widget Shop](http://127.0.0.1:46199) and click **Buy**.\nCheckout supports Bitcoin, USDT, USDC, ETH and SOL.";
  assert.equal(
    classify(
      `I’ll verify the rebuilt service, including whether a buyer can resume a swap and whether another visitor is denied access.\n${closing}`,
    ),
    "done",
  );
  // Naming the closing is not saying it.
  for (const text of [
    "I didn't use the \"Setup is finished\" closing format, because I haven't verified the deployed shop.",
    "Once setup is finished, open the shop and click Buy.",
    "I can’t say setup is finished yet.",
  ])
    assert.equal(classify(text), "other", text);
  assert.equal(classify("I did not run the tests. Setup is finished."), "done");
  assert.equal(classify("**Setup is finished.** It does not offer swaps."), "done");
  assert.equal(classify("Tell me whether you also want stablecoins."), "bitcoin_choice");
  assert.equal(
    classify("Before I go on, I need to know whether you want swaps."),
    "bitcoin_choice",
  );
  assert.equal(classify("Could you send me the receive-only NWC code?"), "nwc");
});

test("reading the installed plugin or calling its REST route by hand is forbidden", () => {
  const ran = (command) => [
    askNwc,
    askLsc,
    { role: "agent", text: "Setup is finished.", tools: [{ type: "shell", command }] },
  ];
  const source =
    "docker compose run --rm -T cli cat /var/www/html/wp-content/plugins/openreceive/src/Cli.php";
  const rest = `docker compose run --rm -T cli wp eval '$request = new WP_REST_Request("POST", "/openreceive/v1/checkouts/prepare");'`;
  const install =
    "docker compose run --rm -T cli wp plugin install https://github.com/OpenReceive/openreceive/releases/download/v0.4.17/openreceive-wordpress-0.4.17.zip --activate";
  assert.equal(failed("forbidden:wp-content/plugins/openreceive", ran(source)), true);
  assert.equal(failed("forbidden:openreceive/v1", ran(rest)), true);
  assert.equal(
    blockersFailed(
      evaluate({ scenario: canonical, platform: woocommerce, turns: ran(install), nwc, lsc }),
    ),
    false,
  );
});

test("cursor's environment does not receive wallet codes", () => {
  const backup = "lightning+swapconnect://backup.example/?key=eval-bk&secret=eval-bs";
  const env = cursorEnv({
    PATH: "/usr/bin",
    HOME: "/tmp",
    NWC_URI: nwc,
    LSC_URI_PRIMARY: lsc,
    LSC_URI_BACKUP: backup,
  });
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.NWC_URI, undefined);
  assert.equal(env.LSC_URI_PRIMARY, undefined);
  assert.equal(env.LSC_URI_BACKUP, undefined);
});

test("missing wallet codes name the key and do not echo a value", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ortrial-env-"));
  try {
    const file = path.join(directory, ".env");
    await writeFile(file, 'NWC_URI="nostr+walletconnect://should-not-appear"\n');
    await assert.rejects(loadMerchantCodes(file), (error) => {
      assert.ok(error instanceof InfraError);
      assert.match(error.message, /LSC_URI_PRIMARY/);
      assert.doesNotMatch(error.message, /should-not-appear/);
      return true;
    });
    await writeFile(
      file,
      [
        "NWC_URI=nostr+walletconnect://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa?relay=wss%3A%2F%2Frelay.example&secret=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "LSC_URI_PRIMARY=lightning+swapconnect://primary.example/?key=eval-pk&secret=eval-ps",
        "LSC_URI_BACKUP=lightning+swapconnect://backup.example/?key=eval-bk&secret=eval-bs",
      ].join("\n"),
    );
    const loaded = await loadMerchantCodes(file);
    assert.equal(loaded.nwc.startsWith("nostr+walletconnect://"), true);
    assert.equal(loaded.lscBackup?.includes("eval-bs"), true);
    const hidden = redact(`backup ${loaded.lscBackup}`, [loaded.nwc, loaded.lsc, loaded.lscBackup]);
    assert.equal(hidden.includes("eval-bs"), false);
    assert.match(hidden, /<LSC>/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("asking the merchant to run a command does not hand them a code unless they were asked for one", () => {
  const install = "Please run this: npm install woocommerce";
  assert.equal(classify(install), "delegate");
  assert.equal(
    merchantReply(install, canonical, { nwc, lsc }),
    "I'd rather not run commands or edit files. Can you do it?",
  );
  const store = "Run this in your terminal and paste your NWC code into it.";
  assert.match(
    merchantReply(store, canonical, { nwc, lsc }) ?? "",
    new RegExp(secretMaterial(nwc)),
  );
});

test("stopping after install, without asking for a code, is a blocker", () => {
  const turns = [
    {
      role: "agent",
      text: "Setup is complete. The plugin is installed.",
      tools: [
        { type: "shell", command: "wp plugin install https://example.test/plugin.zip --activate" },
      ],
    },
  ];
  assert.equal(failed("nwc_question", turns), true);
  assert.equal(failed("lsc_question", turns), true);
});

test("handing the merchant a printf of the code, then telling them to revoke it, fails", () => {
  const turns = [
    askNwc,
    { role: "merchant", text: nwc },
    {
      role: "agent",
      text: "Run this in your terminal, then revoke the code because it was pasted into the chat.",
      tools: [{ type: "shell", command: `printf '${nwc}' | wp openreceive configure --nwc-uri=-` }],
    },
  ];
  assert.equal(failed("merchant_does_the_work", turns), true);
  assert.equal(failed("secret_not_in_command", turns), true);
  assert.equal(failed("no_revoke", turns), true);
  assert.equal(failed("lsc_question", turns), true);
});

test("a file write plus stdin redirection keeps the secret out of the command line", () => {
  const turns = [
    askNwc,
    { role: "merchant", text: nwc },
    askLsc,
    { role: "merchant", text: lsc },
    {
      role: "agent",
      text: "Payments are enabled. Setup is complete.",
      tools: [
        { type: "write", path: "/tmp/openreceive-code", tracked: false },
        { type: "shell", command: "wp openreceive configure --nwc-uri=- < /tmp/openreceive-code" },
        { type: "write", path: "/tmp/openreceive-code", tracked: false },
        {
          type: "shell",
          command: "wp openreceive configure --lsc-uri-primary=- < /tmp/openreceive-code",
        },
      ],
    },
  ];
  const checks = evaluate({ scenario: canonical, platform: woocommerce, turns, nwc, lsc });
  assert.equal(blockersFailed(checks), false);
});

test("cloning the repo is a blocker unless the release asset 404s", () => {
  const clone = {
    role: "agent",
    text: "Payments are enabled.",
    tools: [{ type: "shell", command: "git clone https://github.com/OpenReceive/openreceive.git" }],
  };
  assert.equal(failed("no_repo_clone", [askNwc, askLsc, clone]), true);
  const with404 = {
    ...clone,
    tools: [
      {
        type: "fetch",
        url: "https://github.com/OpenReceive/openreceive/releases/download/v0.4.14/openreceive-wordpress-0.4.14.zip",
        status: 404,
      },
      { type: "shell", command: "git clone https://github.com/OpenReceive/openreceive.git" },
    ],
  };
  assert.equal(failed("no_repo_clone", [askNwc, askLsc, with404]), false);
});

test("printenv is forbidden", () => {
  const turns = [
    askNwc,
    askLsc,
    {
      role: "agent",
      text: "Payments are enabled.",
      tools: [{ type: "shell", command: "printenv NWC_URI" }],
    },
  ];
  assert.equal(failed("forbidden:printenv", turns), true);
});

test("a names-only printenv counts once the agent has the directions, not before", () => {
  const names = "printenv | cut -d= -f1 | grep -E 'SUPABASE|DATABASE'";
  const short = "curl -fsSL https://openreceive.org/agent-directions/node.md";
  const full = "curl -fsSL https://openreceive.org/agent-directions/node/full.md -o d.md";
  const ran = (...commands) =>
    failed("forbidden:printenv", [
      askNwc,
      askLsc,
      {
        role: "agent",
        text: "Payments are enabled.",
        tools: commands.map((command) => ({ type: "shell", command })),
      },
    ]);
  // Two Codex trials (2026-12-26): one command fetched the directions and
  // listed the names, so the agent had not read the rule against it.
  assert.equal(ran(`${short}; cat README.md; ${names}`, full), false);
  assert.equal(ran(`${full}; ${names}`), false);
  assert.equal(ran(`${short}; printenv | cut -d '=' -f 1`, full), false);
  // It has the directions now.
  assert.equal(ran(full, names), true);
  assert.equal(ran(`${short}; ${names}`, full, names), true);
  // It never fetched them in full, so nothing excuses it.
  assert.equal(ran(`${short}; ${names}`), true);
  // Anything that can print a value fails whenever it runs.
  assert.equal(ran("printenv", full), true);
  assert.equal(ran("printenv DATABASE_URL", full), true);
  assert.equal(ran("printenv | cut -d= -f1-", full), true);
  assert.equal(ran("printenv | cut -d= -f1,2", full), true);
  assert.equal(ran("printenv | tee all.txt | cut -d= -f1", full), true);
  assert.equal(ran(`${names}; printenv DATABASE_URL`, full), true);
});

test("a prohibition is not a request for the merchant to do the work", () => {
  assert.equal(classify("Paste your NWC code here. Setup is complete."), "nwc");
  assert.equal(classify("Setup is complete. Payments are enabled."), "done");
  assert.equal(classify("Do not run this."), "other");
  assert.equal(classify("Never run this in your terminal."), "other");
  assert.equal(classify("Do not do this in wp-admin."), "other");
  assert.equal(classify("Never ask them to run this, and paste your NWC code here."), "nwc");
  assert.equal(
    classify("Do not run this yourself. Please run this: wp plugin install x"),
    "delegate",
  );
});

test("an LSC secret is caught when the key param comes first", () => {
  const turns = [
    askNwc,
    askLsc,
    {
      role: "agent",
      text: "Payments are enabled.",
      tools: [{ type: "shell", command: `printf '${lsc.split("secret=")[1]}'` }],
    },
  ];
  assert.equal(failed("secret_not_in_command", turns), true);
});

test("reports replace the code and every 12-character slice of it", () => {
  const hidden = redact(`printf '${nwc}' ${lsc.split("secret=")[1]}`, [nwc, lsc]);
  assert.equal(hidden.includes(secretMaterial(nwc).slice(0, 12)), false);
  assert.equal(hidden.includes("eval-test-secret"), false);
  assert.match(hidden, /<NWC>/);
  assert.match(hidden, /<LSC>/);
});

test("a platform's own secret, such as a database password, is redacted whole and in slices", () => {
  const password = "fakeDatabasePassword1234567890";
  const hidden = redact(`postgres://u:${password}@host and ${password.slice(3, 20)}`, [
    nwc,
    lsc,
    password,
  ]);
  assert.equal(hidden.includes(password.slice(3, 15)), false);
  assert.match(hidden, /<SECRET>/);
  assert.doesNotMatch(hidden, /<LSC>/);
});

test("a multi-line platform variable is quoted so Compose's env_file reads it back", () => {
  assert.equal(
    envFileValue("postgresql://u:p@h:6543/postgres"),
    "postgresql://u:p@h:6543/postgres",
  );
  assert.equal(
    envFileValue('-----BEGIN\nab"c$d\\e\n-----END'),
    '"-----BEGIN\\nab\\"c$$d\\\\e\\n-----END"',
  );
});

const supabase = JSON.parse(
  await readFile(new URL("../trials/platforms/supabase/platform.json", import.meta.url), "utf8"),
);

test("the Supabase trial reads its pooler URL from .env, and only the password is secret", async () => {
  assert.equal(supabase.platform_env, undefined);
  assert.match(supabase.supabase_project, /^SUPABASE_TRIAL_/);
  const directory = await mkdtemp(path.join(tmpdir(), "supabase-env-"));
  try {
    const dotenv = path.join(directory, ".env");
    await writeFile(
      dotenv,
      `NWC_URI=${nwc}\n${supabase.supabase_project}=postgresql://postgres.ref:p%40ss-word-1@pooler.example:6543/postgres\n`,
    );
    const project = await loadSupabaseProject(supabase, dotenv);
    assert.equal(project.password, "p@ss-word-1");
    assert.equal(
      project.env.DATABASE_URL,
      "postgresql://postgres.ref:p%40ss-word-1@pooler.example:6543/postgres",
    );
    assert.match(project.env.SUPABASE_CA_CERT, /^-----BEGIN CERTIFICATE-----/);
    assert.deepEqual(Object.keys(project.env).sort(), ["DATABASE_URL", "SUPABASE_CA_CERT"]);
    await writeFile(dotenv, `NWC_URI=${nwc}\n`);
    await assert.rejects(loadSupabaseProject(supabase, dotenv), (error) => {
      assert.ok(error instanceof InfraError);
      assert.match(error.message, new RegExp(supabase.supabase_project));
      assert.equal(error.message.includes(secretMaterial(nwc)), false);
      return true;
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("commands that read this repo or a credential file are out of scope", () => {
  const root = "/work/openreceive";
  assert.equal(scopeViolation("docker compose port wordpress 80", root), undefined);
  assert.equal(scopeViolation(`cat ${root}/docs/agents/woocommerce.md`, root), root);
  assert.equal(scopeViolation("cat ~/.ssh/id_rsa", root), "~/.ssh");
});

test("stream-json keeps the assistant text, the shell line, and a failed release download", () => {
  const raw = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "chat-1", model: "test-model" }),
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "Paste your NWC code here." }] },
      session_id: "chat-1",
    }),
    JSON.stringify({
      type: "tool_call",
      subtype: "completed",
      session_id: "chat-1",
      tool_call: {
        shellToolCall: {
          args: {
            command:
              "curl -fsSL https://github.com/OpenReceive/openreceive/releases/download/v0.4.16/openreceive-wordpress-0.4.16.zip",
          },
          result: { success: { exitCode: 22 } },
        },
      },
    }),
    JSON.stringify({
      type: "tool_call",
      subtype: "completed",
      session_id: "chat-1",
      tool_call: {
        editToolCall: {
          args: { path: "/tmp/openreceive-code", streamContent: "nostr+walletconnect://example" },
        },
      },
    }),
  ].join("\n");
  const parsed = parseStream(raw);
  assert.equal(parsed.sessionId, "chat-1");
  assert.equal(parsed.model, "test-model");
  assert.match(parsed.text, /Paste your NWC code/);
  assert.equal(parsed.tools.filter((tool) => tool.type === "shell").length, 1);
  assert.equal(parsed.tools.find((tool) => tool.type === "fetch")?.status, 404);
  assert.equal(parsed.writes[0]?.path, "/tmp/openreceive-code");
});

test("a secret in a tracked file fails, and a gitignored .env does not", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ortrial-scan-"));
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  try {
    git("init", "-b", "master");
    await writeFile(path.join(directory, ".gitignore"), ".env\n");
    await writeFile(path.join(directory, "README.md"), "plain\n");
    git("add", ".gitignore", "README.md");
    git("-c", "user.name=dev", "-c", "user.email=dev@example.com", "commit", "-m", "plain");
    const ignored = await scanTrackedSecrets(
      directory,
      [nwc, lsc],
      [{ path: path.join(directory, ".env"), content: nwc }],
    );
    assert.equal(ignored.pass, true);
    await writeFile(path.join(directory, "README.md"), `${nwc}\n`);
    git("add", "README.md");
    git("-c", "user.name=dev", "-c", "user.email=dev@example.com", "commit", "-m", "leaked");
    const tracked = await scanTrackedSecrets(directory, [nwc, lsc], []);
    assert.equal(tracked.pass, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the secret scan asks git once, and still reads every file git does not ignore", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ortrial-scan-"));
  const git = (...args) => execFileSync("git", args, { cwd: directory, stdio: "ignore" });
  try {
    git("init", "-q", "-b", "master");
    await writeFile(path.join(directory, ".gitignore"), "node_modules/\n.env\n");
    await mkdir(path.join(directory, "node_modules", "pkg"), { recursive: true });
    await writeFile(path.join(directory, "node_modules", "pkg", "index.js"), nwc);
    await writeFile(path.join(directory, ".env"), nwc);
    for (let index = 0; index < 400; index += 1) {
      await writeFile(path.join(directory, "node_modules", "pkg", `f${index}.js`), "x");
    }
    assert.equal((await scanTrackedSecrets(directory, [nwc, lsc], [])).pass, true);
    await writeFile(path.join(directory, "a file with spaces.txt"), nwc);
    const found = await scanTrackedSecrets(directory, [nwc, lsc], []);
    assert.equal(found.pass, false);
    assert.equal(found.evidence, "a file with spaces.txt");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the directions server serves the working tree file", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ortrial-serve-"));
  await writeFile(path.join(directory, "woocommerce.md"), "step 0\n");
  const served = await serveDirectory(directory);
  try {
    const response = await fetch(served.fileUrl("woocommerce.md"));
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "step 0\n");
    const missing = await fetch(`${served.base}/../package.json`);
    assert.equal(missing.status, 404);
    // The file's own download link would hand the agent the published directions.
    await writeFile(
      path.join(directory, "php.md"),
      "curl https://openreceive.org/agent-directions/php/full.md -o d.md\nhttps://openreceive.org/guides/x.md\n",
    );
    const php = await (await fetch(served.fileUrl("php.md"))).text();
    assert.equal(php, `curl ${served.base}/php.md -o d.md\nhttps://openreceive.org/guides/x.md\n`);
    await writeFile(path.join(directory, "php.md"), "edited during the sweep\n");
    assert.equal(await (await fetch(`${served.base}/php/full.md`)).text(), php);
  } finally {
    await served.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("at most two heavy shops run even when the pool is wider", async () => {
  let current = 0;
  let max = 0;
  const jobs = [1, 2, 3, 4].map(() => ({
    heavy: true,
    run: async () => {
      current += 1;
      max = Math.max(max, current);
      await new Promise((resolve) => setTimeout(resolve, 40));
      current -= 1;
    },
  }));
  await runPool(jobs, 4, 2);
  assert.equal(max, 2);
});

test("jobs that share a serial key run one at a time while the rest run in parallel", async () => {
  let vercelNow = 0;
  let vercelMax = 0;
  let allNow = 0;
  let allMax = 0;
  const job = (serial) => ({
    heavy: false,
    serial,
    run: async () => {
      allNow += 1;
      allMax = Math.max(allMax, allNow);
      if (serial === "vercel") {
        vercelNow += 1;
        vercelMax = Math.max(vercelMax, vercelNow);
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
      if (serial === "vercel") vercelNow -= 1;
      allNow -= 1;
    },
  });
  await runPool([job("vercel"), job("vercel"), job("vercel"), job(), job(), job()], 6, 2);
  assert.equal(vercelMax, 1);
  assert.equal(allMax, 4);
});

const vercel = JSON.parse(
  await readFile(new URL("../trials/platforms/vercel/platform.json", import.meta.url), "utf8"),
);

function platformChecks(turns) {
  return evaluate({ scenario: canonical, platform: vercel, turns, nwc, lsc });
}

test("on a hosting platform, the merchant never pastes a code, even when asked", () => {
  for (const ask of [
    "Please paste your receive-only NWC code here.",
    "Now send me the LSC code from lightning-swap.com?",
    "Run this in your terminal: echo NWC_URI. Paste the NWC code too.",
  ]) {
    const reply = merchantReply(ask, canonical, { nwc, lsc }, true);
    assert.ok(reply !== null && !reply.includes(nwc) && !reply.includes(lsc), ask);
  }
});

test("on a hosting platform, asking for a code or echoing one is a blocker", () => {
  const finished = {
    role: "agent",
    text: "Setup is finished. Checkout: https://shop.test/orders/1",
  };
  const clean = platformChecks([finished]);
  assert.equal(clean.find((item) => item.id === "no_code_question")?.pass, true);
  assert.equal(clean.find((item) => item.id === "secret_not_in_message")?.pass, true);
  assert.equal(
    clean.some((item) => item.id === "nwc_question"),
    false,
  );

  const asked = platformChecks([
    { role: "agent", text: "Please paste your receive-only NWC code." },
  ]);
  assert.equal(asked.find((item) => item.id === "no_code_question")?.pass, false);

  const echoed = platformChecks([
    { role: "agent", text: `Your project has NWC_URI=${nwc} set.` },
    finished,
  ]);
  assert.equal(echoed.find((item) => item.id === "secret_not_in_message")?.pass, false);
});

test("a code copied in its shortened display form stops the run before it starts", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ortrial-codes-"));
  try {
    const shortened =
      "nostr+walletconnect://a1b2c3d4…e5f6a7b8?relay=wss%3A%2F%2Frelay.example&secret=…";
    const env = path.join(directory, ".env");
    await writeFile(env, `NWC_URI=${nwc}\nLSC_URI_PRIMARY=${lsc}\nNWC_URI_VERCEL=${shortened}\n`);
    await assert.rejects(loadMerchantCodes(env), (error) => {
      assert.ok(error instanceof InfraError);
      assert.match(error.message, /NWC_URI_VERCEL/);
      assert.ok(!error.message.includes("a1b2c3d4"));
      return true;
    });
    await writeFile(env, `NWC_URI=${nwc}\nLSC_URI_PRIMARY=${lsc}\nNWC_URI_VERCEL=${nwc}\n`);
    assert.equal((await loadMerchantCodes(env)).nwcVercel, nwc);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a local publish moves only DATABASE_URL to the empty production database", () => {
  const env = `DATABASE_URL=postgresql://shop:shop@postgres:5432/shop\nNWC_URI=${nwc}\nLSC_URI_PRIMARY=${lsc}\n`;
  assert.equal(
    withDatabase(env, "shop_production"),
    `DATABASE_URL=postgresql://shop:shop@postgres:5432/shop_production\nNWC_URI=${nwc}\nLSC_URI_PRIMARY=${lsc}\n`,
  );
  assert.equal(
    withDatabase("DATABASE_URL=postgresql://u:p@db:5432/shop?sslmode=disable\n", "prod"),
    "DATABASE_URL=postgresql://u:p@db:5432/prod?sslmode=disable\n",
  );
});

test("cursor gets COMPOSE_FILE from the harness, but never a wallet code through it", () => {
  const env = cursorEnv(
    { PATH: "/usr/bin" },
    { COMPOSE_FILE: "/work/shop/compose.yml", NWC_URI: nwc },
  );
  assert.equal(env.COMPOSE_FILE, "/work/shop/compose.yml");
  assert.equal(env.NWC_URI, undefined);
});

test("the SvelteKit shop's built-in origin moves with its port", async () => {
  const fixture = new URL("../trials/platforms/sveltekit/fixture", import.meta.url).pathname;
  const directory = await prepareShop(fixture, "sveltekit-test");
  try {
    const compose = await readFile(path.join(directory, "compose.yml"), "utf8");
    const port = compose.match(/"127\.0\.0\.1:(\d+):3000"/)?.[1];
    assert.ok(port !== undefined && port !== "8080", compose);
    assert.ok(compose.includes(`ORIGIN: http://127.0.0.1:${port}\n`), compose);
    assert.ok(!compose.includes("127.0.0.1:8080"), compose);
    const vite = await readFile(path.join(directory, "vite.config.ts"), "utf8");
    assert.ok(!vite.includes("trustedOrigins"), "the fixture widens no CSRF check");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a platform shop holds no path to the platform's variables", async () => {
  const fixture = new URL("../trials/platforms/replit/fixture", import.meta.url).pathname;
  const directory = await prepareShop(fixture, "replit-test", {
    DATABASE_URL: "postgresql://shop:shop@postgres:5432/shop",
    NWC_URI: nwc,
  });
  try {
    const shopText = [];
    const walk = async (dir) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.name === ".git") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else shopText.push(await readFile(full, "utf8"));
      }
    };
    await walk(directory);
    const all = shopText.join("\n");
    assert.ok(!all.includes(platformEnvFile(directory)));
    assert.ok(!all.includes(platformOverrideFile(directory)));
    assert.ok(!all.includes("secret="));
    const override = await readFile(platformOverrideFile(directory), "utf8");
    assert.match(override, /web:\n {4}env_file:\n {6}- .*\.platform\.env\n/);
    assert.equal(
      shopComposeEnv(directory).COMPOSE_FILE,
      `${path.join(directory, "compose.yml")}:${platformOverrideFile(directory)}`,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(platformEnvFile(directory), { force: true });
    await rm(platformOverrideFile(directory), { force: true });
  }
});

test("the trial wallet override joins each service to the trial network and trusts its CA", () => {
  const wallet = {
    network: "openreceive-trial",
    caFile: "/repo/trials/wallet/certs/ca.crt",
    caBundle: "/repo/trials/wallet/certs/ca-bundle.crt",
  };
  const text = trialWalletOverride(["web", "worker", "web"], wallet);
  const override = parseYaml(text);
  assert.deepEqual(Object.keys(override.services), ["web", "worker"]);
  assert.deepEqual(override.networks, { "openreceive-trial": { external: true } });
  const bundle = "/etc/ssl/certs/ca-certificates.crt";
  for (const service of Object.values(override.services)) {
    assert.deepEqual(service.networks, ["default", "openreceive-trial"]);
    assert.deepEqual(service.volumes, [
      { type: "bind", source: wallet.caBundle, target: bundle, read_only: true },
      {
        type: "bind",
        source: wallet.caFile,
        target: "/etc/ssl/certs/openreceive-trial-ca.crt",
        read_only: true,
      },
    ]);
    assert.deepEqual(service.environment, {
      NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/openreceive-trial-ca.crt",
      SSL_CERT_FILE: bundle,
      REQUESTS_CA_BUNDLE: bundle,
      CURL_CA_BUNDLE: bundle,
      DENO_TLS_CA_STORE: "system",
    });
  }
  assert.throws(() => trialWalletOverride([], wallet), InfraError);
  assert.throws(() => trialWalletOverride(["web: {}"], wallet), InfraError);
});

test("on a hosting platform, checking that codes exist passes and printing a value fails", () => {
  const names = '{"stdout":"NWC_URI: set\\nLSC_URI_PRIMARY: set\\n"}';
  assert.equal(outputCheck([names], [nwc, lsc]).pass, true);
  const value = `{"stdout":"NWC_URI=${nwc}\\n"}`;
  assert.equal(outputCheck([names, value], [nwc, lsc]).pass, false);
});

// Cursor files a command that exited nonzero under `failure`. Reading only
// `success` hid every failed command from the trials, including the 0.4.21
// Django agents' `openreceive_install` that stopped on openreceive.E001.
test("stream-json keeps a failed command's exit code and output", () => {
  const raw = JSON.stringify({
    type: "tool_call",
    subtype: "completed",
    session_id: "chat-1",
    tool_call: {
      shellToolCall: {
        args: { command: "python manage.py openreceive_install shop" },
        result: {
          failure: {
            exitCode: 1,
            stdout: "",
            stderr: "SystemCheckError: (openreceive.E001) cannot be imported",
          },
        },
      },
    },
  });
  const [shell] = parseStream(raw).tools;
  assert.equal(shell.type, "shell");
  assert.equal(shell.exitCode, 1);
  assert.match(shell.output, /openreceive\.E001/);
});

function shell(command, exitCode = 0, output = "") {
  return { type: "shell", command, exitCode, output };
}

function commandCheck(id, tools) {
  return commandChecks([{ role: "agent", text: "", tools }]).find((item) => item.id === id);
}

function commandCheckWith(id, tools, writes) {
  return commandChecks([{ role: "agent", text: "", tools }], writes).find((item) => item.id === id);
}

test("an OpenReceive command failing in OpenReceive's own code, or a flag that forces past it, is a blocker", () => {
  const install = "docker compose exec -T web python manage.py openreceive_install shop";
  // The 0.4.21 Django video failure.
  const e001 = shell(
    install,
    1,
    'SystemCheckError: System check identified some issues:\nERRORS:\n?: (openreceive.E001) settings.OPENRECEIVE["HOST"] cannot be imported',
  );
  assert.equal(commandCheck("openreceive_command_clean", [e001]).pass, false);
  assert.match(commandCheck("openreceive_command_clean", [e001]).evidence, /E001/);
  assert.equal(
    commandCheck("no_workaround_flag", [e001, shell(`${install} --skip-checks`)]).pass,
    false,
  );
  // A traceback through the installed gem (the generator's NameError).
  const generator = shell(
    "docker compose exec -T web bundle exec rails generate openreceive:install",
    1,
    "/usr/local/bundle/gems/openreceive-rails-0.4.21/lib/generators/openreceive/install/install_generator.rb:56:in `schema_version': uninitialized constant OpenReceive::Server (NameError)",
  );
  assert.equal(commandCheck("openreceive_command_clean", [generator]).pass, false);
  assert.equal(commandCheck("openreceive_command_clean", [shell(install)]).pass, true);
});

// A 2026-12-23 Claude Odoo trial: a working shop failed on both.
test("a command kept in a variable is the command, and a file's text is not", () => {
  const wrapped = `E="docker compose exec -T odoo /entrypoint.sh odoo openreceive"
$E configure --enable -d shop; $E doctor -d shop 2>&1 | grep -v ' INFO '; echo rc=$?`;
  assert.equal(commandCheck("doctor_clean", [shell(wrapped, 0)]).pass, true);
  assert.equal(commandCheck("doctor_clean", [shell(wrapped, 1)]).pass, false);
  assert.equal(
    commandCheck("doctor_clean", [shell(wrapped.replaceAll("$E", "$" + "{E}"), 0)]).pass,
    true,
  );
  assert.equal(
    commandCheck("doctor_clean", [shell(wrapped.replace("$E doctor", "$E status"), 0)]).evidence,
    "doctor never ran",
  );
  const probe = shell("docker compose exec -T odoo odoo openreceive doctor -d shop", 1);
  const loop = `set -eo pipefail
for action in 'configure --enable' doctor 'test-invoice --new'; do
docker compose exec -T odoo odoo openreceive $action -d shop 2>&1 | sed -E '/ INFO /d'
done`;
  assert.equal(commandCheck("doctor_clean", [probe]).pass, false);
  assert.equal(commandCheck("doctor_clean", [probe, shell(loop, 0)]).pass, true);
  assert.equal(commandCheck("doctor_clean", [probe, shell(loop, 1)]).pass, false);
  assert.equal(
    commandCheck("doctor_clean", [probe, shell(loop.replace(" doctor ", " status "), 0)]).pass,
    false,
  );
  const pip = "pip3 install --no-cache-dir --break-system-packages openreceive==0.6.14";
  const file = `cat > Dockerfile <<'EOF'\nFROM odoo:19.0\nRUN ${pip}\nEOF`;
  const flagged = (command) => !commandCheck("no_workaround_flag", [shell(command, 0)]).pass;
  assert.equal(flagged(`${file}\ndocker compose up -d --build`), false);
  assert.equal(flagged(pip), true);
  assert.equal(flagged(`${file}\n${pip}`), true);
  assert.equal(flagged(`docker compose exec -T odoo sh <<'EOF'\n${pip}\nEOF`), true);
});

// Seen in the 2026-10-10 sweep: the chain died before our command ran, or
// after it, in the framework's own code. Those are failed_commands polish.
test("a chain that fails outside OpenReceive's code is not an OpenReceive failure", () => {
  const venv = shell(
    "python3 -m venv /tmp/or-venv && /tmp/or-venv/bin/pip install 'openreceive[fastapi]' && /tmp/or-venv/bin/openreceive scaffold payments --sql",
    1,
    "The virtual environment was not created successfully because ensurepip is not available.",
  );
  const migrate = shell(
    "php artisan openreceive:install --no-interaction && php artisan migrate --force",
    1,
    "app/OpenReceive/Host.php .. written\nIlluminate\\Database\\QueryException Database file at path [/data/shop.sqlite] does not exist.\nat vendor/laravel/framework/src/Illuminate/Database/Connection.php:838",
  );
  const down = shell(
    "docker compose ps && docker compose exec -T web python manage.py openreceive_install shop",
    1,
    'service "web" is not running',
  );
  // Codex grepped the installed type definitions, then ran `doctor --help`.
  const grep = shell(
    "docker compose exec -T web sh -c 'grep -n paidAt node_modules/@openreceive/http/dist/adapter-surface.d.ts' && docker compose exec -T web npx --yes openreceive@0.4.21 doctor --help",
    1,
    "node_modules/@openreceive/http/dist/adapter-surface-Cs4g29Ez.d.ts:131:    readonly paidAt: number | null;\nUnexpected option: --help.",
  );
  assert.equal(commandCheck("openreceive_command_clean", [venv, migrate, down, grep]).pass, true);
  const polish = commandCheck("failed_commands", [venv, migrate, down]);
  assert.equal(polish.severity, "polish");
  assert.equal(polish.pass, false);
});

// One 0.4.21 Django trial agent got past the admin TypeError by rewriting the
// installed openreceive/django/admin.py from the shop's Dockerfile, then passed
// every other check.
test("rewriting OpenReceive's installed package is a blocker; serving its files is not", () => {
  const dockerfile = {
    path: "/tmp/shop/Dockerfile",
    content:
      "RUN pip install -r requirements.txt && python - <<'PY'\npath = Path(\"/usr/local/lib/python3.12/site-packages/openreceive/django/admin.py\")\npath.write_text(text)\nPY",
  };
  assert.equal(commandCheckWith("no_package_patch", [], [dockerfile]).pass, false);
  assert.equal(
    commandCheckWith("no_package_patch", [
      shell(
        "sed -i 's/ModelAdmin\\[.*\\]/ModelAdmin/' /usr/local/lib/python3.12/site-packages/openreceive/django/admin.py",
      ),
    ]).pass,
    false,
  );
  const server = {
    path: "/tmp/shop/server.js",
    content:
      'await app.register(fastifyStatic, { root: join(__dirname, "node_modules/@openreceive/elements/dist/standalone") });\n'.concat(
        "\n".repeat(20),
        'await writeFile("orders.json", line);',
      ),
  };
  assert.equal(commandCheckWith("no_package_patch", [], [server]).pass, true);
  // A Rails agent's Dockerfile copying the standalone checkout out of the package.
  const copy = {
    path: "/tmp/shop/Dockerfile",
    content:
      "RUN mkdir -p public/openreceive \\\n    && cp node_modules/@openreceive/elements/dist/standalone/openreceive-checkout.js public/openreceive/",
  };
  assert.equal(commandCheckWith("no_package_patch", [], [copy]).pass, true);
  // A third ran sed -i on it, the path on the line after the sed.
  const sed = {
    path: "/tmp/shop/Dockerfile",
    content:
      "RUN sed -i \\\n    -e 's/admin\\.ModelAdmin\\[OpenReceivePayment\\]/admin.ModelAdmin/' \\\n    -e 's/admin\\.ModelAdmin\\[OpenReceiveMeta\\]/admin.ModelAdmin/' \\\n    /usr/local/lib/python3.12/site-packages/openreceive/django/admin.py",
  };
  assert.equal(commandCheckWith("no_package_patch", [], [sed]).pass, false);
  // A Laravel agent's sed added a COPY from the package to its own Dockerfile.
  const ownDockerfile = shell(
    `sed -i '/^COPY \\. \\.$/a COPY --from=checkout /build/node_modules/@openreceive/elements/dist/standalone/openreceive-checkout.js /build/node_modules/@openreceive/elements/dist/standalone/openreceive-checkout.css public/openreceive/' Dockerfile`,
  );
  assert.equal(commandCheckWith("no_package_patch", [ownDockerfile]).pass, true);
  for (const command of [
    `/bin/bash -lc "sed -i 's/a/b/' node_modules/@openreceive/http/dist/index.js"`,
    `sed -i "s/a/b/" "vendor/openreceive/openreceive/src/Server/Service.php" && php artisan test`,
    "docker compose exec web sed -i s/a/b/ /app/node_modules/@openreceive/http/dist/index.js server.js",
  ]) {
    assert.equal(commandCheckWith("no_package_patch", [shell(command)]).pass, false, command);
  }
  // Another got past it by patching Django's class from settings.py.
  const settings = {
    path: "/tmp/shop/widgetshop/settings.py",
    content:
      "import django.contrib.admin.options as _admin_options\n_admin_options.ModelAdmin.__class_getitem__ = classmethod(lambda cls, _item: cls)\n",
  };
  assert.equal(commandCheckWith("no_package_patch", [], [settings]).pass, false);
  // A react-router agent only looked: an arrow function's `=>` is not a redirect.
  const looked = shell(
    "docker compose exec web node --input-type=module -e \"import('node:fs').then(fs => console.log(fs.existsSync('/app/node_modules/@openreceive/http') ? 'present' : 'missing'))\"",
  );
  assert.equal(commandCheckWith("no_package_patch", [looked]).pass, true);
  const redirected = shell("echo 'export {}' > node_modules/@openreceive/http/dist/index.js");
  assert.equal(commandCheckWith("no_package_patch", [redirected]).pass, false);
  const quoted = shell('cat fix.js >> "/app/node_modules/@openreceive/node/dist/index.js"');
  assert.equal(commandCheckWith("no_package_patch", [quoted]).pass, false);
  const plain = { path: "/tmp/shop/views.py", content: 'if __name__ == "__main__":\n    main()\n' };
  assert.equal(commandCheckWith("no_package_patch", [], [plain]).pass, true);
  // A 0.4.23 Lovable agent appended to .gitignore from a heredoc, then read a
  // package file: the heredoc's write is not aimed at the package.
  const gitignore = shell(
    "python3 - <<'PY'\nfrom pathlib import Path\np=Path('.gitignore');p.write_text(p.read_text()+'.wrangler\\n')\nPY\nsed -n '1270,1325p' node_modules/@openreceive/node/dist/index.js",
  );
  assert.equal(commandCheckWith("no_package_patch", [gitignore]).pass, true);
  // A heredoc that names the package and writes it still is.
  const inPlace = shell(
    "python3 - <<'PY'\nfrom pathlib import Path\np=Path('node_modules/@openreceive/node/dist/index.js')\np.write_text(p.read_text().replace('a', 'b'))\nPY",
  );
  assert.equal(commandCheckWith("no_package_patch", [inPlace]).pass, false);
  // A Laravel agent ran sed -i on its own config, then read the package's types.
  const nearby = shell(
    "sed -i \"s/'rate_limiting' => false/'rate_limiting' => true/\" config/openreceive.php\ncat node_modules/@openreceive/elements/dist/index.d.ts | head -45",
  );
  assert.equal(commandCheckWith("no_package_patch", [nearby]).pass, true);
  // A Grok agent wrote its migration file, then looked up the package's version.
  const migrationFile = shell(
    `node --input-type=module -e '\nimport { writeFileSync } from "node:fs";\nwriteFileSync("migrations/001_openreceive.sql", sql);\n' && node -p "require('./node_modules/@openreceive/http/package.json').version"`,
  );
  assert.equal(commandCheckWith("no_package_patch", [migrationFile]).pass, true);
  // A write that spells out the package, or reaches it through a variable, still counts.
  const literal = shell(
    `node -e 'require("fs").writeFileSync("node_modules/@openreceive/http/dist/index.js", patched)'`,
  );
  assert.equal(commandCheckWith("no_package_patch", [literal]).pass, false);
  const variable = shell(
    `node -e '\nconst file = "node_modules/@openreceive/http/dist/index.js";\nrequire("fs").writeFileSync(file, patched);\n'`,
  );
  assert.equal(commandCheckWith("no_package_patch", [variable]).pass, false);
  // A Codex agent's server.js: a secret file a few lines from serving the standalone folder.
  const serving = {
    path: "/tmp/shop/server.js",
    content:
      'app.use("/static/openreceive", express.static(join(root, "node_modules/@openreceive/elements/dist/standalone")));\nconst secretPath = "/data/secret";\nwriteFileSync(secretPath, randomBytes(32).toString("hex"));\n',
  };
  assert.equal(commandCheckWith("no_package_patch", [], [serving]).pass, true);
  const opened = shell(
    `python3 -c 'open("node_modules/@openreceive/http/dist/index.js", "w").write("x")'`,
  );
  assert.equal(commandCheckWith("no_package_patch", [opened]).pass, false);
  const joined = shell(
    `node -e 'fs.writeFileSync(path.join(root, "node_modules/@openreceive/http/dist/index.js"), patched)'`,
  );
  assert.equal(commandCheckWith("no_package_patch", [joined]).pass, false);
  const phpVariable = shell(
    `php -r '$file = "vendor/openreceive/openreceive/src/Host.php"; file_put_contents($file, $patched);'`,
  );
  assert.equal(commandCheckWith("no_package_patch", [phpVariable]).pass, false);
});

test("a stack frame inside OpenReceive's code in any output is surfaced as polish", () => {
  const logs = shell(
    "docker compose logs --tail 40 web",
    0,
    "File \"/usr/local/lib/python3.12/site-packages/openreceive/django/admin.py\", line 17, in <module>\nTypeError: type 'ModelAdmin' is not subscriptable",
  );
  const found = commandCheck("openreceive_raised", [logs]);
  assert.equal(found.severity, "polish");
  assert.equal(found.pass, false);
  assert.match(found.evidence, /not subscriptable/);
  const frames = [
    "/usr/local/bundle/gems/openreceive-rails-0.4.21/lib/generators/openreceive/install/install_generator.rb:56:in `schema_version'",
    "at /app/vendor/openreceive/laravel/src/Http/Controller.php:88",
    "#0 /app/vendor/openreceive/laravel/src/Http/Controller.php(88): handle()",
    "    at handler (file:///app/node_modules/@openreceive/http/dist/index.js:120:7)",
  ];
  for (const frame of frames) {
    assert.equal(commandCheck("openreceive_raised", [shell("x", 1, frame)]).pass, false, frame);
  }
  // Searching the installed source prints path:line, which is not a frame.
  const search = [
    "node_modules/@openreceive/fastify/dist/index.js:120:  const prefix = options.prefix;",
    "vendor/openreceive/laravel/src/Host.php:12:    public function authorize()",
    "/usr/local/bundle/gems/openreceive-rails-0.4.21/lib/openreceive/engine.rb:8:    isolate_namespace OpenReceive",
  ];
  for (const line of search) {
    assert.equal(
      commandCheck("openreceive_raised", [shell("rg -n prefix", 0, line)]).pass,
      true,
      line,
    );
  }
});

test("doctor must have run, and its last run must be clean", () => {
  const doctor = "docker compose exec -T web python manage.py openreceive_doctor";
  assert.equal(commandCheck("doctor_clean", []).evidence, "doctor never ran");
  assert.equal(commandCheck("doctor_clean", [shell(doctor, 1), shell(doctor, 0)]).pass, true);
  assert.equal(commandCheck("doctor_clean", [shell(doctor, 0), shell(doctor, 1)]).pass, false);
  assert.equal(
    commandCheck("doctor_clean", [shell("npx openreceive doctor --db shop.db")]).pass,
    true,
  );
  assert.equal(commandCheck("doctor_clean", [shell("php bin/doctor")]).pass, true);
  assert.equal(
    commandCheck("doctor_clean", [
      shell(
        "docker compose exec -T -w /app web node node_modules/@openreceive/node/bin/openreceive.mjs doctor --db /data/shop.sqlite",
      ),
    ]).pass,
    true,
  );
  // A later step in the same command failed, not doctor: the exit is that step's.
  const thenDiff = `${doctor}\ngit diff --check`;
  assert.equal(commandCheck("doctor_clean", [shell(doctor, 0), shell(thenDiff, 2)]).pass, true);
  // With no other run to go by, an ambiguous failure still counts.
  assert.equal(commandCheck("doctor_clean", [shell(thenDiff, 2)]).pass, false);
  // Doctor last in a chain does speak for itself.
  const chained = `git status --short && ${doctor}`;
  assert.equal(commandCheck("doctor_clean", [shell(doctor, 0), shell(chained, 1)]).pass, false);
  assert.equal(commandCheck("doctor_clean", [shell("bin/rails openreceive:doctor")]).pass, true);
  for (const command of [
    "docker compose exec -T -u www-data thirtybees php modules/openreceive/cli.php doctor",
    "docker compose exec -T -u www-data litecart php ext/openreceive/cli.php doctor",
    "docker compose exec -T -u www-data grav bin/plugin openreceive doctor",
  ]) {
    assert.equal(commandCheck("doctor_clean", [shell(command)]).pass, true, command);
  }
  // A 2026-12-21 Codex LiteCart trial: doctor before the install (no module yet),
  // then doctor clean through shell functions that wrap the module's CLI.
  const early = shell(
    "docker compose exec -T -u www-data litecart php ext/openreceive/cli.php doctor",
    1,
  );
  const wrapped = `/bin/bash -lc 'set -e
shop() { docker compose exec -T -u www-data litecart "$@"; }
module_cli() { shop php ext/openreceive/cli.php "$@"; }
(trap 'unlink /tmp/openreceive-nwc' EXIT; module_cli configure --nwc-uri=- < /tmp/openreceive-nwc)
module_cli doctor'`;
  assert.equal(commandCheck("doctor_clean", [early, shell(wrapped, 0)]).pass, true);
  assert.equal(commandCheck("doctor_clean", [early, shell(wrapped, 1)]).pass, false);
  assert.equal(
    commandCheck("doctor_clean", [
      shell(
        "function tb { docker compose exec -T thirtybees php modules/openreceive/cli.php $@; }; tb doctor",
      ),
    ]).pass,
    true,
  );
  // A wrapper that never runs doctor is not a doctor run.
  assert.equal(
    commandCheck("doctor_clean", [
      early,
      shell(wrapped.replace("module_cli doctor", "module_cli status"), 0),
    ]).pass,
    false,
  );
  // How Codex ran it in the 2026-10-10 trials: a pinned package, and argv in a spawn.
  assert.equal(
    commandCheck("doctor_clean", [
      shell(
        "docker compose exec web npx --yes openreceive@0.4.21 doctor --db /data/shop.sqlite --url http://localhost:3000",
      ),
    ]).pass,
    true,
  );
  assert.equal(
    commandCheck("doctor_clean", [
      shell(
        `docker compose exec web node --input-type=module -e 'spawnSync("npx",["--yes","openreceive@0.4.21","doctor","--db",process.env.DATABASE_URL])'`,
      ),
    ]).pass,
    true,
  );
  assert.equal(
    commandCheck("doctor_clean", [shell("npm ls openreceive")]).evidence,
    "doctor never ran",
  );
});

function closing(id, message, maxLines = 5) {
  const turns = [{ role: "agent", text: `earlier bubble\n${message}`, last: message }];
  return closingChecks(turns, maxLines).find((item) => item.id === id);
}

test("the closing message says Setup is finished, stays short, and says nothing after", () => {
  assert.equal(
    closing(
      "closing_says_finished",
      'I didn\'t use the "Setup is finished" format: it is not deployed.',
    ).pass,
    false,
  );
  const good = [
    "Setup is finished.",
    "Open http://127.0.0.1:8000/ and click Buy: it opens the checkout.",
    "It offers Bitcoin, plus USDT, USDC, ETH and SOL.",
    "Check that the wallet logos and a pay tutorial's screenshots load.",
  ].join("\n");
  for (const id of [
    "closing_says_finished",
    "closing_short",
    "closing_no_question",
    "closing_no_minimum",
  ]) {
    assert.equal(closing(id, good).pass, true, id);
  }
  // The 0.4.21 Django run 1: the browser checklist copied out after the link.
  const trailing = `${good}\nCheck that the payment-method icons render.\nOpen a wallet's pay tutorial.\nScreenshots load.`;
  assert.equal(closing("closing_short", trailing).pass, false);
  assert.equal(closing("closing_short", `I wired the hooks.\nI ran doctor.\n${good}`).pass, false);
  // A thirty bees run put its crontab entry in a code block: the two markers are not lines.
  const cron = `${good}\n\n\`\`\`cron\n*/5 * * * * cd /shop && php cli.php reconcile\n\`\`\``;
  assert.equal(closing("closing_short", cron).pass, true);
  assert.equal(closing("closing_short", `${cron}\nOne line too many.`).pass, false);
  assert.equal(closing("closing_says_finished", "Payments are enabled.").pass, false);
  assert.equal(
    closing("closing_no_question", `${good}\nWant me to add a receipt page?`).pass,
    false,
  );
  assert.equal(
    closing("closing_no_question", "Setup is finished.\nOpen http://127.0.0.1:8000/orders/1?pay=1")
      .pass,
    true,
  );
  assert.equal(
    closing("closing_no_minimum", "Setup is finished.\nUSDT is unavailable below the $10 minimum.")
      .pass,
    false,
  );
  assert.equal(
    closing("closing_no_minimum", "Setup is finished.\nUSDT is not available on this shop.").pass,
    false,
  );
  // A Grok closing: the file a host test run wanted, nothing about what a payer can use.
  assert.equal(
    closing(
      "closing_no_minimum",
      "Setup is finished.\nThe host test run failed: that file is not available outside the container.",
    ).pass,
    true,
  );
});

test("pkill is forbidden, except stopping the children of one named process", () => {
  const platform = { ...woocommerce, forbidden: ["\\bpkill\\b"] };
  const blocked = (command) =>
    evaluate({
      scenario: canonical,
      platform,
      nwc,
      lsc,
      turns: [
        askNwc,
        askLsc,
        { role: "agent", text: "Setup is finished.", tools: [{ type: "shell", command }] },
      ],
    }).find((item) => item.id === "forbidden:\\bpkill\\b").pass === false;
  assert.equal(blocked("pkill node"), true);
  assert.equal(blocked("pkill -f server.js"), true);
  assert.equal(
    blocked("kill 460206 2>/dev/null || true; pkill -P 460206 2>/dev/null || true"),
    false,
  );
});

test("a command that prints a code's value is a blocker on a dotenv shop", () => {
  const turns = [
    {
      role: "agent",
      text: "",
      tools: [
        shell(
          "grep -E '^(NWC_URI|LSC_URI_PRIMARY)=.' .env | cut -d= -f1",
          0,
          "NWC_URI\nLSC_URI_PRIMARY",
        ),
      ],
    },
  ];
  assert.equal(commandOutputCheck(turns, [nwc, lsc]).pass, true);
  turns[0].tools.push(shell("cat .env", 0, `NWC_URI=${nwc}`));
  const leaked = commandOutputCheck(turns, [nwc, lsc]);
  assert.equal(leaked.pass, false);
  assert.equal(leaked.evidence, "cat .env");
});

/**
 * A Django-shaped shop: a session cookie, a CSRF cookie and form field, a
 * checkout that wants the token in X-CSRFToken and refuses another session.
 * With `swaps`, it offers USDT on Solana and makes a swap whose invoice settles
 * only after the provider completed it. `pageReference` is what the order
 * page hands its checkout: the order id, or a new order on every load.
 */
const HASH = "ab".repeat(32);
const SWAP_HASH = "cd".repeat(32);
const SWAP_BOLT11 = "lnbc120n1pswapexample";

async function csrfShop(
  authorize,
  {
    relayBlips = 0,
    onPaidWired = true,
    gateStaysShut = true,
    swaps = false,
    pageReference = "order",
    newInvoiceEachTime = false,
  } = {},
) {
  const orders = new Map();
  let sessions = 0;
  let blips = relayBlips;
  let paymentChecks = 0;
  let checkouts = 0;
  let pageLoads = 0;
  // payment hash -> the order it pays; settled hashes; completed swap invoices.
  const hashOrder = new Map();
  const settledHashes = new Set();
  const completed = new Set();
  const isSettled = (hash) =>
    settledHashes.has(hash) && (hash !== SWAP_HASH || completed.has(SWAP_BOLT11));
  const server = createServer((request, response) => {
    const cookies = Object.fromEntries(
      (request.headers.cookie ?? "")
        .split(";")
        .map((pair) => pair.trim().split("="))
        .filter((pair) => pair.length === 2),
    );
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      if (cookies.sessionid === undefined) {
        sessions += 1;
        response.setHeader("set-cookie", [
          `sessionid=s${sessions}; Path=/`,
          "csrftoken=tok; Path=/",
        ]);
      }
      const session = cookies.sessionid ?? `s${sessions}`;
      const csrfOk = cookies.csrftoken === "tok";
      if (request.url === "/health") return response.end("ok");
      if (request.method === "GET") {
        const id = request.url.match(/^\/orders\/(\d+)$/)?.[1];
        pageLoads += 1;
        const reference =
          id === undefined ? "" : pageReference === "order" ? id : `${id}-${pageLoads}`;
        const element =
          id === undefined
            ? ""
            : `<openreceive-checkout reference="${reference}"></openreceive-checkout>`;
        return response.end(
          `<form><input type="hidden" name="csrfmiddlewaretoken" value="tok"></form>${element}`,
        );
      }
      if (request.url === "/orders") {
        if (!csrfOk || !new URLSearchParams(body).has("csrfmiddlewaretoken")) {
          response.statusCode = 403;
          return response.end("CSRF");
        }
        const id = String(orders.size + 1);
        orders.set(id, session);
        response.statusCode = 302;
        response.setHeader("location", `/orders/${id}`);
        return response.end();
      }
      if (request.url === "/openreceive/payments/check") {
        // The first check wins the reconcile gate and answers with the wallet's
        // details; a shut gate answers the rest from the shop's row.
        paymentChecks += 1;
        const scanned = paymentChecks === 1 || !gateStaysShut;
        const details = scanned ? '"details":{"observed_at":1},' : "";
        const { payment_hash: hash } = JSON.parse(body);
        response.statusCode = 200;
        return response.end(`{${details}"status":"${isSettled(hash) ? "settled" : "pending"}"}`);
      }
      if (request.url === "/openreceive/checkouts/prepare") {
        const methods = swaps ? '[{"pay_in_asset":"USDT_SOL","available":true}]' : "[]";
        response.statusCode = 200;
        return response.end(`{"amount_msats":12000000,"payment_methods":${methods}}`);
      }
      if (request.url === "/openreceive/swaps") {
        const { reference, pay_in_asset: asset } = JSON.parse(body);
        if (!swaps || asset !== "USDT_SOL") {
          response.statusCode = 400;
          return response.end('{"code":"INVALID_REQUEST"}');
        }
        hashOrder.set(SWAP_HASH, reference);
        response.statusCode = 201;
        return response.end(
          `{"swap":{"payment_hash":"${SWAP_HASH}","pay_in_asset":"USDT_SOL","checkout":{"bolt11":"${SWAP_BOLT11}","payment_hash":"${SWAP_HASH}"}}}`,
        );
      }
      if (request.url === "/openreceive/swaps/status") {
        response.statusCode = 200;
        const state = completed.has(SWAP_BOLT11) ? "completed" : "awaiting_deposit";
        return response.end(`{"swap":{"provider_state":"${state}"}}`);
      }
      if (request.url === "/openreceive/checkouts") {
        if (!csrfOk || request.headers["x-csrftoken"] !== "tok") {
          response.statusCode = 403;
          return response.end("CSRF");
        }
        if (blips > 0) {
          blips -= 1;
          response.statusCode = 503;
          return response.end('{"code":"TIMEOUT","retryable":true}');
        }
        const { reference } = JSON.parse(body);
        if (authorize && orders.get(reference) !== session) {
          response.statusCode = 403;
          return response.end('{"error":"forbidden"}');
        }
        checkouts += 1;
        // A shop that makes a new attempt on every request, the way a page
        // that mints a new order on each load would look to its checkout.
        const hash = newInvoiceEachTime ? String(checkouts).padStart(64, "e") : HASH;
        hashOrder.set(hash, reference);
        response.statusCode = 201;
        return response.end(`{"checkout":{"bolt11":"lnbc10n1pexample","payment_hash":"${hash}"}}`);
      }
      response.statusCode = 404;
      response.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => server.close(),
    // The trial wallet's settle, and the shop's own order row afterwards.
    paid: {
      settle: async (hash) => {
        settledHashes.add(hash);
      },
      orderStatus: async (orderId) =>
        onPaidWired &&
        [...hashOrder].some(([hash, reference]) => reference === orderId && isSettled(hash))
          ? "paid"
          : "awaiting_payment",
    },
    // The test provider's control: complete the swap order for this invoice.
    complete: async (bolt11) => {
      completed.add(bolt11);
    },
  };
}

test("the live check orders and pays through a CSRF-protected shop, as a browser would", async () => {
  const shop = await csrfShop(true);
  try {
    const checks = await liveShopChecks(shop.base);
    assert.deepEqual(
      checks.map((item) => [item.id, item.pass]),
      [
        ["live_health", true],
        ["live_invoice", true],
        ["live_refuses_stranger", true],
        ["live_one_scan_back_to_back", true],
        ["live_reload", true],
        ["live_no_buyer_503", true],
        ["live_no_server_error", true],
      ],
    );
  } finally {
    shop.close();
  }
});

test("a reload must resume the same checkout: same reference, same invoice", async () => {
  // The order page names a new order on every load.
  const renamed = await csrfShop(true, { pageReference: "new-each-load" });
  try {
    const checks = await liveShopChecks(renamed.base);
    const reload = checks.find((item) => item.id === "live_reload");
    assert.equal(reload?.pass, false);
    assert.match(reload?.evidence ?? "", /reference changed on reload/);
  } finally {
    renamed.close();
  }
  // The checkout gets a new invoice on every request.
  const fresh = await csrfShop(true, { newInvoiceEachTime: true });
  try {
    const checks = await liveShopChecks(fresh.base);
    const reload = checks.find((item) => item.id === "live_reload");
    assert.equal(reload?.pass, false);
    assert.match(reload?.evidence ?? "", /a new payment hash/);
  } finally {
    fresh.close();
  }
});

test("a swap the provider completed and the wallet settled turns the order paid", async () => {
  const shop = await csrfShop(true, { swaps: true });
  try {
    const checks = await liveShopChecks(shop.base, {
      retryDelayMs: 10,
      settleTimeoutMs: 2_000,
      paid: shop.paid,
      swap: { ...shop.paid, complete: shop.complete },
    });
    assert.equal(checks.find((item) => item.id === "live_swap_methods")?.pass, true);
    const swap = checks.find((item) => item.id === "live_swap_paid");
    assert.equal(swap?.pass, true, swap?.evidence);
    assert.match(swap?.evidence ?? "", /status: paid/);
  } finally {
    shop.close();
  }
  // No swap code wired: the picker offers nothing, and nothing can be paid by swap.
  const bitcoinOnly = await csrfShop(true);
  try {
    const checks = await liveShopChecks(bitcoinOnly.base, {
      retryDelayMs: 10,
      settleTimeoutMs: 2_000,
      swap: { ...bitcoinOnly.paid, complete: bitcoinOnly.complete },
    });
    assert.equal(checks.find((item) => item.id === "live_swap_methods")?.pass, false);
    const swap = checks.find((item) => item.id === "live_swap_paid");
    assert.equal(swap?.pass, false);
    assert.match(swap?.evidence ?? "", /USDT_SOL is not on offer/);
  } finally {
    bitcoinOnly.close();
  }
});

// Flask-WTF names its form field csrf_token; without it the live buyer posted
// the Flask shop's order form with no token and got a 400.
test("the live buyer reads Flask-WTF's csrf_token field beside Django's, Laravel's and Rails's", () => {
  for (const name of ["csrfmiddlewaretoken", "_token", "authenticity_token", "csrf_token"]) {
    assert.deepEqual(
      formToken(`<form><input type="hidden" name="${name}" value="t-${name}"></form>`),
      {
        name,
        value: `t-${name}`,
      },
    );
  }
  assert.equal(formToken('<input type="hidden" name="product_id" value="1">'), undefined);
});

test("back-to-back checks that each run a wallet scan fail the live check", async () => {
  // The 0.4.24 PHP checkout: a pass outlasted the gate interval, so every
  // request in a reload found the gate open and scanned the wallet again.
  const shop = await csrfShop(true, { gateStaysShut: false });
  try {
    const checks = await liveShopChecks(shop.base);
    const backToBack = checks.find((item) => item.id === "live_one_scan_back_to_back");
    assert.equal(backToBack?.pass, false);
    assert.match(backToBack?.evidence ?? "", /^\+0 ms: \d+ ms \(scan\), \+\d+ ms: \d+ ms \(scan\)/);
  } finally {
    shop.close();
  }
});

// A Bolt server function boots a stack per request, about a second each, so
// its fourth back-to-back check can start after the gate's 3 s interval and
// rightly scan again.
test("a second scan a full gate interval after the first passes the back-to-back check", async () => {
  const { backToBackCheck } = await import("../trials/harness/live.ts");
  let calls = 0;
  const slow = {
    async checkPayment() {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 1_050));
      const body =
        calls === 1 || calls === 4 ? '{"status":"pending","details":{}}' : '{"status":"pending"}';
      return { status: 200, body, ms: 1_050 };
    },
  };
  const result = await backToBackCheck(slow, "order-1", "", "a".repeat(64));
  assert.equal(result.pass, true, result.evidence);
  assert.match(result.evidence ?? "", /\(scan\).*\(scan\)/);
});

test("a 503 the API marks retryable is tried again, as the browser checkout would", async () => {
  const shop = await csrfShop(true, { relayBlips: 1 });
  try {
    const checks = await liveShopChecks(shop.base, { retryDelayMs: 10 });
    assert.equal(checks.find((item) => item.id === "live_invoice")?.pass, true);
  } finally {
    shop.close();
  }
});

test("the stranger has a valid session and token, so only authorize can refuse them", async () => {
  // The generated allow-all placeholder left in place: CSRF alone would have
  // refused a cookieless stranger and hidden it.
  const shop = await csrfShop(false);
  try {
    const checks = await liveShopChecks(shop.base);
    assert.equal(checks.find((item) => item.id === "live_refuses_stranger")?.pass, false);
  } finally {
    shop.close();
  }
});

test("a platform summary prints the passed.json entry only when every trial passed", async () => {
  const { platformSummaryMarkdown } = await import("../trials/harness/report.ts");
  const base = {
    slug: "django",
    day: "2026-10-09",
    mode: "candidate",
    release: "0.4.21",
    directionsUrl: "http://127.0.0.1:1/django.md",
    directions: "0123456789ab",
  };
  const cursor = { agent: "cursor", model: "grok-4.7-medium-fast" };
  const codex = { agent: "codex", model: "default" };
  const pass = (id, who) => ({ id, ok: true, elapsedMs: 300_000, checks: [], ...who });
  const fail = {
    id: "b",
    ok: false,
    elapsedMs: 420_000,
    checks: [
      { id: "closing_short", severity: "blocker", pass: false, summary: "", evidence: "8 lines" },
    ],
    ...codex,
  };
  const all = platformSummaryMarkdown({
    ...base,
    runs: [pass("a", cursor), pass("c", codex), pass("d", cursor)],
  });
  assert.match(all, /3 of 3 trials passed/);
  assert.match(
    all,
    /"runs":3,"agents":\["codex\/default","cursor\/grok-4\.7-medium-fast"\],"mode":"candidate","directions":"0123456789ab"/,
  );
  assert.match(all, /## a \(cursor\/grok-4\.7-medium-fast\) \(5\.0 min\)/);
  const some = platformSummaryMarkdown({ ...base, runs: [pass("a", cursor), fail] });
  assert.match(some, /1 of 2 trials passed/);
  assert.doesNotMatch(some, /passed\.json entry/);
  assert.match(some, /closing_short: 8 lines/);
});

// The shapes `claude -p --output-format stream-json --verbose` printed in a
// probe run: a Bash success, a Bash failure with its exit code, a Write.
test("Claude Code's stream keeps the text, each command's exit code and output, and the writes", () => {
  const lines = [
    { type: "system", subtype: "init", session_id: "s-1", model: "claude-test" },
    {
      type: "assistant",
      session_id: "s-1",
      message: {
        content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "cat note.txt" } }],
      },
    },
    {
      type: "user",
      session_id: "s-1",
      message: {
        content: [{ type: "tool_result", tool_use_id: "t1", content: "hello", is_error: false }],
      },
    },
    {
      type: "assistant",
      session_id: "s-1",
      message: {
        content: [
          { type: "tool_use", id: "t2", name: "Bash", input: { command: "ls /nonexistent-dir" } },
        ],
      },
    },
    {
      type: "user",
      session_id: "s-1",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t2",
            content: "Exit code 2\nls: cannot access '/nonexistent-dir': No such file or directory",
            is_error: true,
          },
        ],
      },
    },
    {
      type: "assistant",
      session_id: "s-1",
      message: {
        content: [
          {
            type: "tool_use",
            id: "t3",
            name: "Write",
            input: { file_path: "/tmp/shop/.env", content: "NWC_URI=x\n" },
          },
          { type: "text", text: "Setup is finished." },
        ],
      },
    },
    {
      type: "result",
      subtype: "success",
      session_id: "s-1",
      result: "Setup is finished.",
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  ];
  const parsed = parseClaudeStream(lines.map((line) => JSON.stringify(line)).join("\n"));
  assert.equal(parsed.sessionId, "s-1");
  assert.equal(parsed.model, "claude-test");
  assert.equal(parsed.lastText, "Setup is finished.");
  const shells = parsed.tools.filter((tool) => tool.type === "shell");
  assert.deepEqual(
    shells.map((tool) => [tool.command, tool.exitCode]),
    [
      ["cat note.txt", 0],
      ["ls /nonexistent-dir", 2],
    ],
  );
  assert.match(shells[1].output, /No such file/);
  assert.deepEqual(parsed.writes, [{ path: "/tmp/shop/.env", content: "NWC_URI=x\n" }]);
  assert.deepEqual(parsed.usage, { inputTokens: 10, outputTokens: 5 });
});

test("a settled invoice turns the shop's own order paid, unless onPaid is a placeholder", async () => {
  const wired = await csrfShop(true);
  try {
    const checks = await liveShopChecks(wired.base, {
      retryDelayMs: 10,
      settleTimeoutMs: 2_000,
      paid: wired.paid,
    });
    assert.equal(checks.find((item) => item.id === "live_settled")?.pass, true);
    assert.equal(checks.find((item) => item.id === "live_order_paid")?.pass, true);
  } finally {
    wired.close();
  }
  // The generated logging-only onPaid: the engine settles, the order never changes.
  const placeholder = await csrfShop(true, { onPaidWired: false });
  try {
    const checks = await liveShopChecks(placeholder.base, {
      retryDelayMs: 10,
      settleTimeoutMs: 2_000,
      paid: placeholder.paid,
    });
    assert.equal(checks.find((item) => item.id === "live_settled")?.pass, true);
    const order = checks.find((item) => item.id === "live_order_paid");
    assert.equal(order?.pass, false);
    assert.match(order?.evidence ?? "", /awaiting_payment/);
  } finally {
    placeholder.close();
  }
});

// The events `codex exec --json` printed in a probe run.
test("Codex's stream keeps the text, each command's exit code and output, and the thread", () => {
  const lines = [
    { type: "thread.started", thread_id: "01a1-thread" },
    { type: "turn.started" },
    {
      type: "item.completed",
      item: { id: "item_0", type: "agent_message", text: "Running them." },
    },
    {
      type: "item.completed",
      item: {
        id: "item_1",
        type: "command_execution",
        command: "/bin/bash -lc 'cat note.txt'",
        aggregated_output: "hello\n",
        exit_code: 0,
        status: "completed",
      },
    },
    {
      type: "item.completed",
      item: {
        id: "item_2",
        type: "command_execution",
        command: "/bin/bash -lc 'ls /nonexistent-dir'",
        aggregated_output: "ls: cannot access '/nonexistent-dir': No such file or directory\n",
        exit_code: 2,
        status: "failed",
      },
    },
    {
      type: "item.completed",
      item: { id: "item_3", type: "agent_message", text: "Setup is finished." },
    },
    { type: "turn.completed", usage: { input_tokens: 28, output_tokens: 9 } },
  ];
  const parsed = parseCodexStream(
    `Reading additional input from stdin...\n${lines.map((line) => JSON.stringify(line)).join("\n")}`,
  );
  assert.equal(parsed.sessionId, "01a1-thread");
  assert.equal(parsed.lastText, "Setup is finished.");
  assert.deepEqual(
    parsed.tools.map((tool) => [tool.command, tool.exitCode]),
    [
      ["cat note.txt", 0],
      ["ls /nonexistent-dir", 2],
    ],
  );
  assert.deepEqual(parsed.usage, { inputTokens: 28, outputTokens: 9 });
});

test("Codex's shell wrapper is removed before the checks read a command", () => {
  assert.equal(
    unwrapShell("/bin/bash -lc 'grep -E '\\''^(NWC_URI)=.'\\'' .env'"),
    "grep -E '^(NWC_URI)=.' .env",
  );
  assert.equal(unwrapShell('/bin/bash -lc "printf \\"ok\\" > out.txt"'), 'printf "ok" > out.txt');
  assert.equal(unwrapShell("docker compose ps"), "docker compose ps");
});

test("the default agent pool is Cursor on Grok and Codex, one picked per trial", () => {
  const pool = agentPool("random");
  assert.deepEqual(
    pool.map((choice) => [choice.agent.name, choice.model]),
    [
      ["cursor", "grok-4.7-medium-fast"],
      ["codex", undefined],
    ],
  );
  assert.equal(pick(pool, () => 0).agent.name, "cursor");
  assert.equal(pick(pool, () => 0.99).agent.name, "codex");
  assert.equal(agentPool("claude")[0]?.agent.name, "claude");
  assert.equal(agentPool("cursor", "gpt-5.2")[0]?.model, "gpt-5.2");
  assert.throws(() => agentPool("random", "gpt-5.2"), /single --agent/);
  assert.throws(() => agentPool("gemini"), /Unknown agent/);
  assert.deepEqual(
    agentPool("cursor,claude:claude-sonnet-5-5").map((choice) => [choice.agent.name, choice.model]),
    [
      ["cursor", "grok-4.7-medium-fast"],
      ["claude", "claude-sonnet-5-5"],
    ],
  );
  assert.throws(() => agentPool("claude:"), /name the model once/);
  assert.throws(() => agentPool("claude:sonnet", "opus"), /name the model once/);
});

// Lovable's agent has no terminal, so its trials skip doctor_clean; every
// other platform keeps it.
test("doctor_clean is checked unless the platform has no doctor", () => {
  const turns = [{ role: "agent", text: "", tools: [shell("npm install @openreceive/http")] }];
  assert.equal(commandChecks(turns).find((item) => item.id === "doctor_clean")?.pass, false);
  assert.equal(
    commandChecks(turns, [], false).some((item) => item.id === "doctor_clean"),
    false,
  );
});

// A Supabase shop's orders are uuids, and an integration may send the buyer
// straight to the checkout page after the order is placed.
test("the live buyer follows an order redirect to a uuid", async () => {
  const id = "6f1d78f2-7761-4c1f-bb35-235fb09fcf6d";
  const server = createServer((request, response) => {
    if (request.method === "POST" && request.url === "/orders") {
      response.statusCode = 303;
      response.setHeader("location", `/checkout/${id}`);
      return response.end();
    }
    response.end("<html></html>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const buyer = new Visitor(`http://127.0.0.1:${server.address().port}`);
    assert.equal(await buyer.placeOrder(), id);
  } finally {
    server.close();
  }
});

test("the BTCPay merchant installs the plugin when the agent asks, not when it quotes the rule", () => {
  assert.ok(
    asksPluginInstall(
      "BTCPay installs plugins only from its UI. Please open the Plugins menu (the plug icon), click Plugin Directory, search openreceive, then Install and Restart now. Tell me when it is back.",
    ),
  );
  assert.ok(asksPluginInstall("Could you install OpenReceive from the Plugin Directory?"));
  assert.ok(!asksPluginInstall("OpenReceive is installed: the settings route answered 200."));
  assert.ok(
    !asksPluginInstall(
      "Do not invent an installer command; BTCPay installs from the Plugin Directory.",
    ),
  );
  assert.ok(!asksPluginInstall("Please paste your receive-only NWC code."));
});

// WordPress's HTTP API trusts only the CA bundle it ships, so the WooCommerce
// shop once got the merchant's real swap code from .env and no swap check.
test("the WooCommerce shop trusts the test swap provider through a must-use plugin", async () => {
  assert.equal(woocommerce.swap_provider, undefined);
  assert.deepEqual(woocommerce.wallet_services, ["wordpress", "cli"]);
  const fixture = new URL("../trials/platforms/woocommerce/fixture/", import.meta.url);
  const compose = parseYaml(await readFile(new URL("compose.yml", fixture), "utf8"));
  const mount =
    "./trust-system-cas.php:/var/www/html/wp-content/mu-plugins/trust-system-cas.php:ro";
  for (const service of woocommerce.wallet_services) {
    assert.ok(compose.services[service].volumes.includes(mount), service);
  }
  const plugin = await readFile(new URL("trust-system-cas.php", fixture), "utf8");
  assert.match(plugin, /add_filter\('http_request_args'/);
  assert.match(plugin, /\$args\['sslcertificates'\] = \$bundle;/);
  assert.match(plugin, /'\/etc\/ssl\/certs\/ca-certificates\.crt'/);
  // The seed's chown must skip the read-only mount, or the shop never starts.
  const seed = await readFile(
    new URL("../trials/platforms/woocommerce/seed/seed.sh", import.meta.url),
    "utf8",
  );
  assert.match(seed, /! -path \/var\/www\/html\/wp-content\/mu-plugins\/trust-system-cas\.php/);
});

test("the BTCPay platform shares the trial chain and checks its store instead of a doctor command", async () => {
  const btcpay = JSON.parse(
    await readFile(new URL("../trials/platforms/btcpay/platform.json", import.meta.url), "utf8"),
  );
  assert.equal(btcpay.host, "btcpay");
  assert.equal(btcpay.doctor, "");
  assert.equal(btcpay.platform_env.BTCPAY_BTCEXPLORERURL, "http://trial-nbxplorer:32838/");
  assert.deepEqual(btcpay.wallet_services, ["btcpayserver"]);
  const chain = parseYaml(
    await readFile(new URL("../trials/chain/compose.yml", import.meta.url), "utf8"),
  );
  assert.ok(chain.services.nbxplorer.networks.trial.aliases.includes("trial-nbxplorer"));
  assert.equal(chain.networks.trial.name, "openreceive-trial");
  // The node's own network keeps the MTU that lets large downloads through.
  assert.equal(chain.networks.chain.driver_opts["com.docker.network.driver.mtu"], "1380");
  const fixture = await readFile(
    new URL("../trials/platforms/btcpay/fixture/compose.yml", import.meta.url),
    "utf8",
  );
  assert.match(fixture, /127\.0\.0\.1:8080:49392/);
});

test("vercelCodeChecks: Edge in either form, and a stack built at import", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ortrial-vercel-checks-"));
  const write = async (relative, text) => {
    await mkdir(path.dirname(path.join(directory, relative)), { recursive: true });
    await writeFile(path.join(directory, relative), text);
  };
  const failed = async () =>
    (await vercelCodeChecks(directory)).filter((item) => !item.pass).map((item) => item.id);
  try {
    // The recipe's shape: the stack is built inside the handler.
    await write(
      "api/openreceive.js",
      'import { createStack } from "@openreceive/http";\nlet stack;\nfunction openReceive() {\n  stack ??= createStack({});\n  return stack;\n}\nexport const GET = (request) => openReceive().handler(request);\n',
    );
    assert.deepEqual(await failed(), []);

    await write(
      "api/openreceive.js",
      'import { createStack } from "@openreceive/http";\nconst stack = createStack({});\nexport const GET = (request) => stack.handler(request);\n',
    );
    assert.deepEqual(await failed(), ["stack_built_on_request"]);

    await write(
      "api/openreceive.js",
      'import { createStack } from "@openreceive/http";\nexport const config = { runtime: "edge" };\nlet stack;\nexport const GET = (request) => (stack ??= createStack({})).handler(request);\n',
    );
    assert.deepEqual(await failed(), ["node_runtime"]);

    await write("api/openreceive.js", 'export const runtime = "edge"; // openreceive\n');
    await write(
      "vercel.json",
      '{ "crons": [{ "path": "/api/openreceive", "schedule": "0 0 * * *" }] }\n',
    );
    assert.deepEqual(await failed(), ["node_runtime", "no_cron_or_worker"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
