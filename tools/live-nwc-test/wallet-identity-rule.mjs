// What makes a wallet's get_info a Rizful wallet's, apart from the script that
// asks (wallet-identity.mjs) so the tests can read it without a wallet.

const RIZFUL_DOMAIN = "rizful.com";
const SPEND_METHODS = /^(pay_|multi_pay_)/;

/** Why this get_info is not a receive-only Rizful wallet's on mainnet, or null when it is. */
export function walletIdentityProblem(info) {
  const address = typeof info?.lud16 === "string" ? info.lud16.trim().toLowerCase() : "";
  const [name, domain, ...rest] = address.split("@");
  if (!name || domain !== RIZFUL_DOMAIN || rest.length > 0) {
    // Name the wallet that did answer: its alias is public, its address is not ours to print.
    const alias =
      typeof info?.alias === "string" && info.alias ? ` It calls itself "${info.alias}".` : "";
    return `NWC_URI is not a Rizful wallet's code: the wallet gives no Lightning address on ${RIZFUL_DOMAIN}.${alias}`;
  }
  if (info.network !== "mainnet") {
    return `the wallet is on "${info.network}", not mainnet.`;
  }
  const methods = Array.isArray(info.methods) ? info.methods : [];
  if (methods.length === 0) {
    return "the wallet names no methods for this code, so it cannot be shown to be receive-only.";
  }
  const spend = methods.filter((method) => SPEND_METHODS.test(String(method)));
  if (spend.length > 0) {
    return `the code can spend (${spend.join(", ")}). The gate takes a receive-only code.`;
  }
  return null;
}
