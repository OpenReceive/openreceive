/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
define([
    'uiComponent',
    'Magento_Checkout/js/model/payment/renderer-list'
], function (Component, rendererList) {
    'use strict';

    rendererList.push({
        type: 'openreceive',
        component: 'OpenReceive_Payment/js/view/payment/method-renderer/openreceive'
    });

    return Component.extend({});
});
