import { paymentsSchemaSql } from "@openreceive/http";
import pg from "pg";

export function createPool(connectionString) {
  return new pg.Pool({ connectionString });
}

// The shop's orders table and OpenReceive's payment tables, created when the
// server starts. Every statement is idempotent. A real app runs these through
// its own migrations.
export async function createSchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      visitor TEXT NOT NULL,
      product_name TEXT NOT NULL,
      amount TEXT NOT NULL,
      currency TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'awaiting_payment',
      swap_payment_hash TEXT,
      paid_at BIGINT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  await pool.query(paymentsSchemaSql("postgres"));
}
