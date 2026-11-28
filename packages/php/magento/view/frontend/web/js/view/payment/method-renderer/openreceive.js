/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
// The customer places the order first; the payment happens on the order's
// pay page, which the browser opens right after.
define([
    'Magento_Checkout/js/view/payment/default'
], function (Component) {
    'use strict';

    return Component.extend({
        defaults: {
            template: 'OpenReceive_Payment/payment/openreceive'
        },

        redirectAfterPlaceOrder: false,

        getInstructions: function () {
            return window.checkoutConfig.payment.openreceive.instructions;
        },

        afterPlaceOrder: function () {
            window.location.replace(window.checkoutConfig.payment.openreceive.payUrl);
        }
    });
});
