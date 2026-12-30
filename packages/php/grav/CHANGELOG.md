# v0.6.21
## 12/30/2026

1. [](#new)
    * A visitor who comes back to an unpaid order gets the payment they had started: the same invoice, or the same swap with its deposit address
    * A visitor owed a refund on an earlier swap of an unpaid order sees its refund screen above the checkout
1. [](#improved)
    * An invoice that failed or expired says so and offers a new one

# v0.6.20
## 12/30/2026

1. [](#bugfix)
    * Security: a page behind Login's access rules sells and opens nothing to a visitor who may not read it. The plugin's own routes answered before Login checked the page
    * Security: two paywalls or downloads for the same thing at different prices no longer open with the cheaper payment. The later one is not sold, and Doctor says which
    * A swap provider code that is not one is refused when it is saved. Saved as typed, it stopped every checkout
    * A tag may be priced in any supported currency, whatever the site's own is
    * `GET /rates?currencies=EUR,USD` answers for those currencies

# v0.6.19
## 12/28/2026

1. [](#improved)
    * No changes to the plugin's own code. Released with the complete 0.6.19 package family

# v0.6.18
## 12/28/2026

1. [](#improved)
    * No changes to the plugin's own code. Released with the complete 0.6.18 package family

# v0.6.17
## 12/28/2026

1. [](#improved)
    * No changes to the plugin's own code. Released with the complete 0.6.17 package family

# v0.6.16
## 12/27/2026

1. [](#improved)
    * No changes to the plugin's own code. Released with the complete 0.6.16 package family

# v0.6.15
## 12/26/2026

1. [](#bugfix)
    * The bundled WebSocket library (phrity/websocket) is now 4.1.1. An advisory covers the server part of 4.1.0; the plugin uses only the client part

# v0.6.14
## 12/20/2026

1. [](#new)
    * First release: pay buttons, paid downloads and paywalls, paid over Bitcoin Lightning into your own wallet
