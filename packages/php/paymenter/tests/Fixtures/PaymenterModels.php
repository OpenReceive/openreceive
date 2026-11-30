<?php

declare(strict_types=1);

// Stand-ins for the two Paymenter models the extension reads a price from:
// the same tables and columns, as plain Eloquent models. Paymenter computes an
// invoice's `remaining`; here it is a column.

namespace App\Models;

use Illuminate\Database\Eloquent\Model;

if (!class_exists(Currency::class, false)) {
    final class Currency extends Model
    {
        protected $table = 'currencies';

        public $timestamps = false;

        protected $guarded = [];
    }
}

if (!class_exists(Invoice::class, false)) {
    final class Invoice extends Model
    {
        public const STATUS_PENDING = 'pending';

        protected $table = 'invoices';

        public $timestamps = false;

        protected $guarded = [];
    }
}
