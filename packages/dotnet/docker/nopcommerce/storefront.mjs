// The browser half of docker/e2e-nopcommerce.sh: a real nopCommerce store driven through
// its own pages. Runs in Playwright's image on the host network, next to the store and the
// OpenReceive testkit wallet. Prints ORDER_ID=<id> once the order shows paid. PHASE=upload
// uploads the release ZIP (PLUGIN_ZIP) through the admin, in place of the plugin folder copy.
//
// The NWC code is read from the testkit (TESTKIT_URL/uri), typed into the admin page and
// never printed. The invoice is settled in the testkit (POST TESTKIT_URL/settle/<hash>).
import { readFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const NOP = process.env.NOP_URL;
const TESTKIT = process.env.TESTKIT_URL;
const INSTALL_CONNECTION = process.env.INSTALL_CONNECTION;
const ADMIN_EMAIL = "admin@openreceive.test";
const ADMIN_PASSWORD = "Openreceive-admin-1";
const SYSTEM_NAME = "Payments.OpenReceive";

const log = (message) => console.log(`[storefront] ${message}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(label, seconds, check) {
  const deadline = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (error) {
      last = error;
    }
    await sleep(2000);
  }
  throw new Error(`timed out waiting for ${label}${last ? `: ${last.message}` : ""}`);
}

async function ok(path, init) {
  const response = await fetch(`${NOP}${path}`, { redirect: "manual", ...init });
  return response.status;
}

function tokenIn(html) {
  const match =
    html.match(/name="__RequestVerificationToken"[^>]*value="([^"]+)"/) ??
    html.match(/value="([^"]+)"[^>]*name="__RequestVerificationToken"/);
  if (!match) throw new Error("no antiforgery token on the page");
  return match[1];
}

async function installStore(context) {
  if ((await ok("/install")) !== 200) {
    log("store already installed");
    return;
  }
  log("installing nopCommerce with sample data on SQL Server (a few minutes)");
  const page = await context.newPage();
  await page.goto(`${NOP}/install`);
  const token = tokenIn(await page.content());
  const response = await page.request.post(`${NOP}/install`, {
    form: {
      __RequestVerificationToken: token,
      AdminEmail: ADMIN_EMAIL,
      AdminPassword: ADMIN_PASSWORD,
      ConfirmPassword: ADMIN_PASSWORD,
      DataProvider: "1",
      ConnectionStringRaw: "true",
      ConnectionString: INSTALL_CONNECTION,
      CreateDatabaseIfNotExists: "true",
      InstallSampleData: "true",
      Country: "US-en-US",
      SubscribeNewsletters: "false",
      UseCustomCollation: "false",
    },
    timeout: 15 * 60 * 1000,
    maxRedirects: 0,
  });
  log(`install answered ${response.status()}`);
  if (/validation-summary-errors|SetupFailed/i.test(await response.text()))
    throw new Error("the install page reported an error");
  await page.close();
  // What the install page's script does next: restart the application. Every plugin in
  // Plugins/ (this one included) is installed on that start; the container's restart
  // policy brings the process back.
  await fetch(`${NOP}/install/restartapplication`).catch(() => {});
  await waitFor(
    "the installed store",
    600,
    async () => (await ok("/")) === 200 && (await ok("/install")) !== 200,
  );
}

async function adminLogin(page) {
  await page.goto(`${NOP}/login?returnUrl=%2Fadmin`);
  await page.fill("#Email", ADMIN_EMAIL);
  await page.fill("#Password", ADMIN_PASSWORD);
  await page.click("button.login-button");
  await page.waitForURL(/\/admin/i, { timeout: 60_000 });
}

async function postAdminForm(page, listPath, fields) {
  await page.goto(`${NOP}${listPath}`);
  const token = tokenIn(await page.content());
  return page.request.post(`${NOP}${listPath}`, {
    form: { __RequestVerificationToken: token, ...fields },
  });
}

async function installPlugin(page) {
  const configure = await page.request.get(`${NOP}/Admin/PaymentOpenReceive/Configure`, {
    maxRedirects: 0,
  });
  if (configure.status() === 200) {
    log("plugin already installed");
    return;
  }
  log("installing the plugin from Configuration → Local plugins");
  await postAdminForm(page, "/Admin/Plugin/List", { [`install-plugin-link-${SYSTEM_NAME}`]: "" });
  // "Restart application to apply changes": the page it answers calls the restart action;
  // nopCommerce stops, the container restarts it, and the plugin installs on that start.
  await postAdminForm(page, "/Admin/Plugin/List", { "plugin-apply-changes": "" });
  await page.request.get(`${NOP}/Admin/Common/RestartApplication`).catch(() => {});
  await waitFor(
    "the store to stop for the restart",
    60,
    async () => (await ok("/").catch(() => 0)) !== 200,
  );
  await waitFor("the store after the plugin install", 300, async () => (await ok("/")) === 200);
  await adminLogin(page);
  const after = await page.request.get(`${NOP}/Admin/PaymentOpenReceive/Configure`, {
    maxRedirects: 0,
  });
  if (after.status() !== 200)
    throw new Error(`the plugin's Configure page answered ${after.status()} after the install`);
  log("plugin installed");
}

async function activatePaymentMethod(page) {
  await page.goto(`${NOP}/Admin/Payment/Methods`);
  const token = tokenIn(await page.content());
  const response = await page.request.post(`${NOP}/Admin/Payment/MethodUpdate`, {
    form: {
      __RequestVerificationToken: token,
      SystemName: SYSTEM_NAME,
      FriendlyName: "Bitcoin Lightning (OpenReceive)",
      IsActive: "true",
      DisplayOrder: "0",
    },
  });
  log(`payment method activated (${response.status()})`);
}

async function saveWalletCode(page) {
  const code = (await (await fetch(`${TESTKIT}/uri`)).text()).trim();
  if (!code.startsWith("nostr+walletconnect://"))
    throw new Error("the testkit did not hand out an NWC code");
  await page.goto(`${NOP}/Admin/PaymentOpenReceive/Configure`);
  await page.fill("#NwcUri", code);
  await page.click("button[name=save]");
  await page.waitForLoadState("load");
  const saved = await page.getAttribute(".openreceive-saved", "data-saved");
  const status = await page.textContent("#openreceive-status").catch(() => "");
  if (saved !== "true") throw new Error(`the NWC code was not saved; status:\n${status}`);
  if ((await page.content()).includes(code))
    throw new Error("the saved code was rendered back into the page");
  log(`wallet code saved; doctor:\n${status}`);
  if (!/wallet preflight: ok/.test(status ?? ""))
    throw new Error("the doctor did not report the wallet preflight ok");
}

async function placeGuestOrder(page) {
  log("guest: adding a product to the cart");
  await page.goto(`${NOP}/fahrenheit-451-by-ray-bradbury`);
  await page.click("button.add-to-cart-button");
  await page.waitForSelector(".bar-notification.success", { timeout: 30_000 });
  await page.goto(`${NOP}/cart`);
  const terms = page.locator("#termsofservice");
  if (await terms.count()) await terms.check();
  await page.click("#checkout");
  await page.waitForURL(/login\/checkoutasguest|onepagecheckout|checkout/i);
  if (/checkoutasguest/i.test(page.url())) {
    await page.click("button.checkout-as-guest-button");
  }
  await page.waitForURL(/onepagecheckout/i, { timeout: 30_000 });

  log("guest: billing address");
  const fill = async (selector, value) => {
    const field = page.locator(selector);
    if (await field.count()) await field.fill(value);
  };
  await fill("#BillingNewAddress_FirstName", "Checkout");
  await fill("#BillingNewAddress_LastName", "Test");
  await fill("#BillingNewAddress_Email", "info@openreceive.org");
  await fill("#BillingNewAddress_Company", "OpenReceive");
  await page.selectOption("#BillingNewAddress_CountryId", { label: "United States of America" });
  await sleep(1500);
  const state = page.locator("#BillingNewAddress_StateProvinceId");
  if (await state.count()) await state.selectOption({ index: 1 }).catch(() => {});
  await fill("#BillingNewAddress_City", "New York");
  await fill("#BillingNewAddress_Address1", "1 Test Street");
  await fill("#BillingNewAddress_ZipPostalCode", "10001");
  await fill("#BillingNewAddress_PhoneNumber", "5555550100");
  await page.click("#billing-buttons-container .new-address-next-step-button");

  log("guest: shipping method");
  await page.waitForSelector(
    "#checkout-step-shipping-method:visible, #checkout-step-shipping:visible",
    { timeout: 30_000 },
  );
  if (await page.locator("#checkout-step-shipping:visible").count()) {
    await page.click("#shipping-buttons-container .new-address-next-step-button");
    await page.waitForSelector("#checkout-step-shipping-method:visible", { timeout: 30_000 });
  }
  await page.click("#shipping-method-buttons-container .shipping-method-next-step-button");

  log("guest: payment method");
  await page.waitForSelector("#checkout-step-payment-method:visible", { timeout: 30_000 });
  const method = page.locator(`input[name=paymentmethod][value="${SYSTEM_NAME}"]`);
  if ((await method.count()) === 0)
    throw new Error("Bitcoin Lightning (OpenReceive) is not offered at checkout");
  await method.check();
  await page.click("#payment-method-buttons-container .payment-method-next-step-button");

  log("guest: confirm");
  await page.waitForSelector("#checkout-step-confirm-order:visible", { timeout: 30_000 });
  await page.click("#confirm-order-buttons-container .confirm-order-next-step-button");
  await page.waitForURL(/\/openreceive-pay\//, { timeout: 60_000 });
  log(`redirected to the pay page ${new URL(page.url()).pathname}`);
  // The checkout opens on its payment methods; the payer picks Bitcoin (Lightning).
  const lightning = page.getByText("Pay via Lightning");
  await lightning
    .waitFor({ timeout: 30_000 })
    .then(() => lightning.click())
    .catch(() => {});
}

/** The invoice the pay page's checkout mints through POST /openreceive/checkouts. */
async function waitForMint(page) {
  const created = await page.waitForResponse(
    (response) =>
      response.url().endsWith("/openreceive/checkouts") && response.request().method() === "POST",
    { timeout: 120_000 },
  );
  if (created.status() !== 201)
    throw new Error(
      `POST /openreceive/checkouts answered ${created.status()}: ${await created.text()}`,
    );
  const hash = (await created.json()).checkout?.payment_hash;
  if (!/^[0-9a-f]{64}$/.test(hash ?? "")) throw new Error("no payment hash in the create response");
  return { hash, orderId: await page.getAttribute("openreceive-checkout", "reference") };
}

async function settleInTestkit(hash) {
  const settle = await fetch(`${TESTKIT}/settle/${hash}`, { method: "POST" });
  if (!settle.ok) throw new Error(`the testkit refused to settle ${hash}: ${settle.status}`);
}

/** The pay page's HTML without running its script, so nothing on it settles the payment. */
async function payPageShowsPaid(payUrl) {
  return (await (await fetch(payUrl)).text()).includes('data-openreceive-order-paid="true"');
}

/** System → Schedule tasks → "Run now" on the plugin's task. */
async function runReconcileTask(page) {
  await page.goto(`${NOP}/Admin/ScheduleTask/List`);
  const token = tokenIn(await page.content());
  const list = await page.request.post(`${NOP}/Admin/ScheduleTask/List`, {
    form: { __RequestVerificationToken: token, Start: "0", Length: "100", Draw: "1" },
  });
  const body = await list.json();
  const rows = body.Data ?? body.data ?? [];
  const task = rows.find((row) => (row.Name ?? row.name ?? "").startsWith("OpenReceive"));
  if (!task) throw new Error("the plugin's scheduled task is not in System → Schedule tasks");
  await page.goto(`${NOP}/Admin/ScheduleTask/RunNow/${task.Id ?? task.id}`);
}

/**
 * Configuration → Local plugins → "Upload plugin or theme" with the release ZIP (PLUGIN_ZIP,
 * mounted into this container): nopCommerce unzips it into Plugins/Uploaded and moves it into
 * Plugins/ on its next start, which the e2e script then triggers.
 */
async function uploadPluginZip(page) {
  const file = process.env.PLUGIN_ZIP;
  log(`uploading ${path.basename(file)} in Configuration → Local plugins`);
  await page.goto(`${NOP}/Admin/Plugin/List`);
  const token = tokenIn(await page.content());
  const response = await page.request.post(`${NOP}/Admin/Plugin/UploadPluginsAndThemes`, {
    multipart: {
      __RequestVerificationToken: token,
      archivefile: {
        name: path.basename(file),
        mimeType: "application/zip",
        buffer: readFileSync(file),
      },
    },
  });
  if (response.status() !== 200) throw new Error(`the upload answered ${response.status()}`);
  const html = await response.text();
  // nopCommerce reports the outcome as a bar notification on the page the upload redirects
  // to: "1 plugins and 0 themes have been uploaded", or the reason it refused the archive.
  const uploaded = html.match(/(\d+) plugins and \d+ themes have been uploaded/);
  if (uploaded?.[1] !== "1") {
    const notes = [...html.matchAll(/var message = [^;]*?"([^"]+)"/g)].map((match) => match[1]);
    throw new Error(`nopCommerce did not take the ZIP: ${notes.join(" | ") || "no notification"}`);
  }
  log(`upload accepted: ${uploaded[0]}`);
}

const browser = await chromium.launch();
try {
  const admin = await browser.newContext();
  await installStore(admin);
  // PHASE=store stops here: the e2e script then drops the plugin into the running store,
  // the way a merchant adds it to an existing one.
  if (process.env.PHASE === "store") process.exit(0);
  const page = await admin.newPage();
  await adminLogin(page);
  // PHASE=upload: the merchant uploads the release ZIP instead; the e2e script restarts.
  if (process.env.PHASE === "upload") {
    await uploadPluginZip(page);
    process.exit(0);
  }
  await installPlugin(page);
  await activatePaymentMethod(page);
  await saveWalletCode(page);

  // 1. The customer stays on the pay page: the checkout's own status check settles it.
  const guest = await browser.newContext();
  const shop = await guest.newPage();
  shop.on("console", (message) => {
    if (message.type() === "error") log(`browser console: ${message.text()}`);
  });
  const minted = waitForMint(shop);
  await placeGuestOrder(shop);
  const { orderId, hash } = await minted;
  log(`invoice minted for order ${orderId}: payment ${hash}`);
  await settleInTestkit(hash);
  log("settled in the testkit wallet; waiting for the pay page to show the order paid");
  await shop.waitForSelector("[data-openreceive-order-paid=true]", { timeout: 120_000 });
  log(`order ${orderId} shows paid on its pay page`);
  console.log(`ORDER_ID=${orderId}`);
  await guest.close();

  // 2. The customer leaves before the payment settles: the scheduled task finishes it.
  const leaver = await browser.newContext();
  const away = await leaver.newPage();
  const mintedAway = waitForMint(away);
  await placeGuestOrder(away);
  const left = await mintedAway;
  const payUrl = away.url();
  await leaver.close();
  log(`order ${left.orderId}: pay page closed unpaid; settling ${left.hash} in the testkit`);
  await settleInTestkit(left.hash);
  if (await payPageShowsPaid(payUrl))
    throw new Error("the order showed paid before any reconcile pass");
  const deadline = Date.now() + 120_000;
  while (!(await payPageShowsPaid(payUrl))) {
    if (Date.now() > deadline)
      throw new Error(`order ${left.orderId} was not marked paid by the scheduled task`);
    // The durable gate spaces wallet scans at least 3 seconds apart.
    await sleep(4000);
    await runReconcileTask(page);
  }
  log(`order ${left.orderId} marked paid by the scheduled task`);
  console.log(`BACKSTOP_ORDER_ID=${left.orderId}`);
  await admin.close();
} finally {
  await browser.close();
}
