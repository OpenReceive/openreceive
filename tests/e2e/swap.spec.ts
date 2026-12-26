import {
  addButtonToCart,
  type CheckoutFramework,
  expectPaidReceipt,
  expectWizardCurrencies,
  hasFrameworkTabs,
  type MintedAttempt,
  mintAttempt,
  openShop,
  selectFrameworkTab,
  settleTestkitInvoice,
  startCheckout,
  stepTestkitSwap,
} from "./helpers.ts";
import { expect, type Page, test } from "./page-checks.ts";

// Desktop viewport on purpose: a demo that loads its own sheet after the
// checkout styles can hide the >=640px network-selector panel, so running the
// swap flow at desktop width regression-tests that CSS ordering.
test.use({ viewport: { width: 1280, height: 900 } });

/** The testkit swap provider's fixed Tron facts (see packages/js/testkit). */
const USDT_TRON_DEPOSIT_ADDRESS = "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb";
/** The deposit instruction names an amount the provider quoted; assert the shape, not the number. */
const USDT_DEPOSIT_INSTRUCTION = /Pay [\d.]+ USDT to this address/;
/** A checksum-valid Tron mainnet address that is NOT the deposit address. */
const VALID_TRON_REFUND_ADDRESS = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";

/**
 * Walk shop → order → wizard → USDT → Tron network → Continue, and return the
 * swap attempt minted through POST /openreceive/swaps.
 */
async function startUsdtTronSwap(
  page: Page,
  framework: CheckoutFramework = "react",
): Promise<MintedAttempt> {
  await openShop(page);
  await addButtonToCart(page);
  await startCheckout(page);
  // The tab strip appears with the checkout stage; only node-express has one.
  test.skip(
    framework !== "react" && !(await hasFrameworkTabs(page)),
    "this host has no wrapper tabs",
  );
  await selectFrameworkTab(page, framework);
  await expectWizardCurrencies(page);

  await page.getByRole("button", { name: /USDT/ }).click();
  await expect(page.getByRole("heading", { name: /Choose USDT network/ })).toBeVisible();
  const attempt = await mintAttempt(page, "/openreceive/swaps", async () => {
    // Scoped to the network step. The USDT TILE now names the networks that coin
    // can arrive on ("Tron · Solana · Ethereum"), so an unscoped "Tron" match
    // finds the tile itself and closes the step instead of answering it.
    await page
      .getByRole("group", { name: /Choose USDT network/ })
      .getByRole("button", { name: "Tron" })
      .first()
      .click();
    await page.getByRole("button", { name: "Continue" }).first().click();
  });
  expect(attempt.depositAddress).toBe(USDT_TRON_DEPOSIT_ADDRESS);
  expect(attempt.providerOrderId).toBeDefined();
  return attempt;
}

/**
 * The swap panel's title for the step on screen. The screen-reader announcer
 * repeats the same words, so a bare getByText finds two elements.
 */
async function expectSwapStep(page: Page, title: string) {
  await expect(
    page.locator('[data-openreceive-step^="swap-"]').filter({ hasText: title }),
  ).toBeVisible();
}

test("USDT on Tron: deposit expiry keeps monitoring until wallet settlement", async ({ page }) => {
  await page.clock.install();
  const attempt = await startUsdtTronSwap(page);
  const selector = { provider_order_id: attempt.providerOrderId as string };

  // Deposit panel: amount instruction, address, and the provider countdown.
  await expect(page.getByText(USDT_DEPOSIT_INSTRUCTION)).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Address", exact: true })).toHaveValue(
    USDT_TRON_DEPOSIT_ADDRESS,
  );
  await expect(page.getByText("Waiting for your payment")).toBeVisible();
  await expect(page.getByText(/^\d{1,2}:\d{2}$/)).toBeVisible();

  // Advance the provider: awaiting_deposit → confirming → completed. The page
  // learns each step from its own status polling.
  await stepTestkitSwap(page, selector, "confirming");
  await expectSwapStep(page, "Confirming payment");
  // The browser instruction clock closes at ten minutes. The server wallet
  // remains authoritative; its testkit payout below is made before invoice expiry.
  await page.clock.setSystemTime(new Date(Date.now() + 26 * 60 * 1000));
  await expect(page.getByRole("textbox", { name: "Address", exact: true })).toHaveCount(0);
  await stepTestkitSwap(page, selector, "completed");
  await expectSwapStep(page, "Finalizing checkout");

  // The provider "paid" the shadow Lightning invoice: settle it in the wallet.
  await settleTestkitInvoice(page, attempt.paymentHash);
  await expectPaidReceipt(page);
});

test("USDT on Tron refund path: refund_required → validated address → confirmed refund", async ({
  page,
}) => {
  await page.clock.install();
  const attempt = await startUsdtTronSwap(page);
  const selector = { provider_order_id: attempt.providerOrderId as string };
  await expect(page.getByText(USDT_DEPOSIT_INSTRUCTION)).toBeVisible();

  await page.clock.setSystemTime(new Date(Date.now() + 16 * 60 * 1000));
  await expectSwapStep(page, "Payment window closed");
  await expect(page.getByRole("textbox", { name: "Address", exact: true })).toHaveCount(0);
  await stepTestkitSwap(page, selector, "refund_required");
  await expectSwapStep(page, "Refund needed");

  // Submit a checksum-valid Tron address; the first submit stages it for review.
  const addressInput = page.getByPlaceholder("Tron refund address");
  await addressInput.fill(VALID_TRON_REFUND_ADDRESS);
  await page.getByRole("button", { name: "Review refund address" }).click();
  await expect(page.getByText(`Confirm refund to ${VALID_TRON_REFUND_ADDRESS}.`)).toBeVisible();

  // Confirming sends the refund request to the provider; the testkit provider
  // flips the order to refund_pending, which the next status poll renders.
  await page.getByRole("button", { name: "Confirm refund" }).click();
  await expectSwapStep(page, "Refund pending");
  await expect(page.getByText("Your refund request has been sent.")).toBeVisible();

  // The provider really received the confirmed, validated address.
  const state = await page.request.get("/__testkit/state");
  const body = (await state.json()) as {
    swap: {
      refund_calls: {
        provider_order_id?: string;
        providerOrderId?: string;
        refundAddress: string;
      }[];
    };
  };
  expect(body.swap.refund_calls).toContainEqual(
    expect.objectContaining({ refundAddress: VALID_TRON_REFUND_ADDRESS }),
  );
});

// The way back to a refund: the shop keeps the swap's payment hash from the
// checkout's state reports and hands it back as `resumePaymentHash` /
// `resume-payment-hash`, so a reload opens on the deposit instead of the method
// grid. React's `onState` gets the state itself; the element wrappers and the
// plain-HTML client get a DOM event with the state at `detail.state`, which the
// demos once misread as the state and so never kept the hash.
for (const framework of ["react", "vue"] as const) {
  test(`${framework}: a reload reopens the order's swap without a click`, async ({ page }) => {
    const attempt = await startUsdtTronSwap(page, framework);
    await expect(page.getByText(USDT_DEPOSIT_INSTRUCTION)).toBeVisible();

    await page.reload();
    await expect(page.getByText(USDT_DEPOSIT_INSTRUCTION)).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Address", exact: true })).toHaveValue(
      attempt.depositAddress as string,
    );
  });
}
