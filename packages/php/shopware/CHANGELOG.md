# 0.6.7

- OpenReceive is not offered at checkout for an order in a currency the price feeds do not quote, and the doctor names such store currencies instead of failing on them.

# 0.6.6

- No changes to the plugin's own code. Released with the complete 0.6.6 package family.

# 0.6.5

- Meets the Shopware Store's code checks: no repository calls inside loops, and the reconcile task runs every five minutes.

# 0.6.4

- First release: Bitcoin Lightning payments into your own wallet with a receive-only NWC code, on Shopware 6.6.5 and later and 6.7. The customer pays on the order's own pay page; the settled payment marks the order transaction paid. A scheduled task settles payments whose customer left the page before the payment arrived.
- Optional USDT, USDC, SOL and ETH payments through a configured swap provider, which settles to your wallet as bitcoin over Lightning.
