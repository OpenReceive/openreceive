// Package storage keeps payment attempts in the host's own database, through
// any database/sql driver for SQLite, PostgreSQL, MySQL or MariaDB.
//
// Every change to a reference's attempts happens in one transaction that first
// takes that reference's lock, so two processes cannot decide about one order at
// the same time. No transaction is open while anything waits for a network.
package storage

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"strings"

	"github.com/OpenReceive/openreceive/packages/go/internal/payments"
	"github.com/OpenReceive/openreceive/packages/go/internal/swap"
)

// What can be wrong with the database or refused by it.
var (
	ErrNotMigrated  = errors.New("the OpenReceive tables do not exist in this database")
	ErrSchemaTooNew = errors.New("the OpenReceive tables belong to a newer release")
	ErrPaid         = errors.New("the reference is already paid")
	ErrHashTaken    = errors.New("the payment hash belongs to another attempt")
)

// LiveError refuses an attempt because the reference already has a live one on
// the same rail.
type LiveError struct{ Winner payments.Record }

func (e *LiveError) Error() string { return "an unpaid attempt is already in progress" }

// Tx runs statements inside a transaction this package owns. It cannot commit
// or roll back.
type Tx interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
	PrepareContext(ctx context.Context, query string) (*sql.Stmt, error)
}

// Store reads and writes the two tables.
type Store struct {
	db      *sql.DB
	dialect Dialect
	now     func() int64
	log     *slog.Logger
	names   *strings.Replacer
	meta    string
	table   string
}

// Open prepares a store. An empty dialect is detected with one or two harmless
// queries. It changes nothing in the database and does not take over db.
func Open(ctx context.Context, db *sql.DB, dialect Dialect, table, meta string, now func() int64, log *slog.Logger) (*Store, error) {
	if table == "" {
		table = DefaultPayments
	}
	if meta == "" {
		meta = DefaultMeta
	}
	if table == meta {
		return nil, errors.New("the two tables need different names")
	}
	if dialect == "" {
		var err error
		if dialect, err = Detect(ctx, db); err != nil {
			return nil, err
		}
	}
	if _, err := Migration(dialect, table, meta); err != nil {
		return nil, err
	}
	key := "key"
	if dialect == MySQL {
		key = "`key`"
	}
	return &Store{
		db: db, dialect: dialect, now: now, log: log, table: table, meta: meta,
		names: strings.NewReplacer("{payments}", table, "{meta}", meta, "{key}", key),
	}, nil
}

// Detect asks the database which dialect it speaks.
func Detect(ctx context.Context, db *sql.DB) (Dialect, error) {
	var version string
	if db.QueryRowContext(ctx, "SELECT sqlite_version()").Scan(&version) == nil {
		return SQLite, nil
	}
	if err := db.QueryRowContext(ctx, "SELECT version()").Scan(&version); err != nil {
		return "", fmt.Errorf("the database could not be read: %w", err)
	}
	switch {
	case strings.HasPrefix(version, "PostgreSQL"):
		return Postgres, nil
	case version != "" && version[0] >= '0' && version[0] <= '9': // 8.4.3, 11.4.2-MariaDB
		return MySQL, nil
	default:
		return "", fmt.Errorf("%.40q is not a database OpenReceive knows; set the dialect to try it anyway", version)
	}
}

// Dialect is the dialect in use.
func (s *Store) Dialect() Dialect { return s.dialect }

// CheckSchema reports whether the tables exist and belong to this generation. A
// missing version marker is fine: a host's own migration may have left it out.
func (s *Store) CheckSchema(ctx context.Context) error {
	for _, table := range []string{s.table, s.meta} {
		query := "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?"
		switch s.dialect {
		case SQLite:
			query = "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND lower(name) = lower(?)"
		case Postgres:
			query = "SELECT COUNT(to_regclass(?))"
		}
		var found int
		if err := s.retry(ctx, func() error { return s.db.QueryRowContext(ctx, s.sql(query), table).Scan(&found) }); err != nil {
			return err
		}
		if found == 0 {
			return fmt.Errorf("%w: %s is missing", ErrNotMigrated, table)
		}
	}
	marker, _, found, err := s.readMeta(ctx, s.db, "schema_version")
	if err != nil || !found {
		return err
	}
	if version, err := strconv.ParseInt(strings.TrimSpace(marker), 10, 64); err == nil && version > SchemaVersion {
		return fmt.Errorf("%w: they are generation %d and this release knows %d", ErrSchemaTooNew, version, SchemaVersion)
	}
	return nil
}

// sql fills in the table names and turns ? into the driver's placeholders.
func (s *Store) sql(query string) string {
	query = s.names.Replace(query)
	if s.dialect != Postgres {
		return query
	}
	var out strings.Builder
	number := 0
	for _, char := range query {
		if char == '?' {
			number++
			out.WriteString("$" + strconv.Itoa(number))
			continue
		}
		out.WriteRune(char)
	}
	return out.String()
}

const recordColumns = "reference, payment_hash, status, status_reason, paid_at, expires_at, created_at, checkout_data, swap_data"

// Attempts lists a reference's attempts, newest first.
func (s *Store) Attempts(ctx context.Context, reference string) ([]payments.Record, error) {
	var records []payments.Record
	err := s.retry(ctx, func() (err error) {
		records, err = s.attempts(ctx, s.db, reference)
		return err
	})
	return records, err
}

func (s *Store) attempts(ctx context.Context, tx queryer, reference string) ([]payments.Record, error) {
	records, err := s.records(ctx, tx, "SELECT "+recordColumns+" FROM {payments} WHERE reference = ? ORDER BY created_at DESC, payment_hash DESC", reference)
	if err != nil {
		return nil, err
	}
	// A table an ORM made can compare text without regard to case. Two orders
	// must never share attempts because of that.
	exact := records[:0]
	for _, record := range records {
		if record.Reference == reference {
			exact = append(exact, record)
		}
	}
	return exact, nil
}

// Attempt finds one attempt by its payment hash, or returns nil.
func (s *Store) Attempt(ctx context.Context, paymentHash string) (*payments.Record, error) {
	var records []payments.Record
	err := s.retry(ctx, func() (err error) {
		records, err = s.records(ctx, s.db, "SELECT "+recordColumns+" FROM {payments} WHERE payment_hash = ?", strings.ToLower(paymentHash))
		return err
	})
	if err != nil || len(records) == 0 {
		return nil, err
	}
	return &records[0], nil
}

type queryer interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

func (s *Store) records(ctx context.Context, tx queryer, query string, args ...any) ([]payments.Record, error) {
	rows, err := tx.QueryContext(ctx, s.sql(query), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var records []payments.Record
	for rows.Next() {
		var record payments.Record
		var reason, recovery sql.NullString
		var paidAt sql.NullInt64
		var checkout string
		if err := rows.Scan(&record.Reference, &record.PaymentHash, &record.Status, &reason, &paidAt,
			&record.ExpiresAt, &record.CreatedAt, &checkout, &recovery); err != nil {
			return nil, err
		}
		record.StatusReason, record.PaidAt = reason.String, paidAt.Int64
		if record.Checkout, err = parseCheckout(checkout, record.PaymentHash); err != nil {
			return nil, err
		}
		if recovery.Valid {
			record.Swap = &swap.Recovery{}
			if json.Unmarshal([]byte(recovery.String), record.Swap) != nil {
				return nil, corrupt("swap_data", record.PaymentHash)
			}
		}
		records = append(records, record)
	}
	return records, rows.Err()
}

func parseCheckout(data, paymentHash string) (payments.Checkout, error) {
	var checkout payments.Checkout
	if json.Unmarshal([]byte(data), &checkout) != nil || checkout.ExpiresAt <= 0 {
		return payments.Checkout{}, corrupt("checkout_data", paymentHash)
	}
	return checkout, nil
}

// corrupt names the row and the column, and never the value: swap_data holds a
// provider's token.
func corrupt(column, paymentHash string) error {
	return fmt.Errorf("the %s of payment attempt %s cannot be read", column, paymentHash)
}

// Pending lists the oldest pending attempts after a cursor, at most a batch.
// last reports that none come after them. A row whose saved invoice cannot be
// read is logged and passed over: it must not stop every other payment from
// being found.
func (s *Store) Pending(ctx context.Context, after *payments.Cursor) (targets []payments.Target, last bool, err error) {
	query, args := "SELECT payment_hash, created_at, checkout_data FROM {payments} WHERE status = 'pending'", []any{}
	if after != nil {
		query += " AND (created_at > ? OR (created_at = ? AND payment_hash > ?))"
		args = append(args, after.CreatedAt, after.CreatedAt, after.PaymentHash)
	}
	query += " ORDER BY created_at ASC, payment_hash ASC LIMIT " + strconv.Itoa(payments.BatchSize)
	err = s.retry(ctx, func() error {
		targets = nil
		rows, err := s.db.QueryContext(ctx, s.sql(query), args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		read := 0
		for rows.Next() {
			var record payments.Record
			var checkout string
			if err := rows.Scan(&record.PaymentHash, &record.CreatedAt, &checkout); err != nil {
				return err
			}
			read++
			if record.Checkout, err = parseCheckout(checkout, record.PaymentHash); err != nil {
				s.log.ErrorContext(ctx, "openreceive: a payment attempt cannot be checked", "error", err)
				continue
			}
			targets = append(targets, record.Target())
		}
		last = read < payments.BatchSize
		return rows.Err()
	})
	return targets, last, err
}

// CountFrom counts the attempts made from an address since a moment.
func (s *Store) CountFrom(ctx context.Context, clientIP string, since int64) (count int, err error) {
	err = s.retry(ctx, func() error {
		return s.db.QueryRowContext(ctx, s.sql("SELECT COUNT(*) FROM {payments} WHERE client_ip = ? AND inserted_at >= ?"), clientIP, since).Scan(&count)
	})
	return count, err
}

// Insert is a new attempt.
type Insert struct {
	Checkout payments.Checkout
	Swap     *swap.Recovery
	ClientIP string
}

func (i Insert) expiresAt() int64 {
	if i.Swap != nil && i.Swap.ProviderOrder.ExpiresAt > 0 {
		return i.Swap.ProviderOrder.ExpiresAt
	}
	return i.Checkout.ExpiresAt
}

// Commit stores a new attempt, after which its invoice may be shown. Under the
// reference's lock it refuses a paid reference with ErrPaid and a second live
// attempt on one rail with a *LiveError, and marks an attempt that is about to
// expire as superseded. issued may refuse the attempt; nothing is stored then.
// A wallet that answers with an invoice it already gave gets ErrHashTaken,
// unless the attempt that has it is this very one.
func (s *Store) Commit(ctx context.Context, insert Insert, issued func(context.Context, Tx, payments.Record) error) (payments.Record, error) {
	reference, hash := insert.Checkout.Reference, strings.ToLower(insert.Checkout.PaymentHash)
	checkout, err := json.Marshal(insert.Checkout)
	if err != nil {
		return payments.Record{}, err
	}
	var recovery, clientIP sql.NullString
	if insert.Swap != nil {
		encoded, err := json.Marshal(insert.Swap)
		if err != nil {
			return payments.Record{}, err
		}
		recovery = sql.NullString{String: string(encoded), Valid: true}
	}
	if insert.ClientIP != "" {
		clientIP = sql.NullString{String: insert.ClientIP, Valid: true}
	}
	var created payments.Record
	err = s.locked(ctx, reference, func(tx Tx) error {
		created = payments.Record{
			Reference: reference, PaymentHash: hash, Status: payments.Pending, ExpiresAt: insert.expiresAt(),
			CreatedAt: insert.Checkout.CreatedAt, Checkout: insert.Checkout, Swap: insert.Swap,
		}
		same, err := s.records(ctx, tx, "SELECT "+recordColumns+" FROM {payments} WHERE payment_hash = ?", hash)
		if err != nil {
			return err
		}
		if len(same) > 0 {
			if same[0].Reference != reference || same[0].Rail() != created.Rail() || same[0].StatusReason == payments.ReasonSuperseded ||
				same[0].Checkout.AmountMsats != insert.Checkout.AmountMsats {
				return ErrHashTaken
			}
			created = same[0]
			return nil
		}
		existing, err := s.attempts(ctx, tx, reference)
		if err != nil {
			return err
		}
		if payments.Paid(existing) != nil {
			return ErrPaid
		}
		now := s.now()
		for _, live := range payments.LiveOn(existing, created.Rail(), now) {
			if live.Reusable(now) {
				return &LiveError{Winner: live}
			}
			// The old invoice can still be paid until it expires, so it stays
			// pending and is only no longer offered.
			if _, err := tx.ExecContext(ctx, s.sql("UPDATE {payments} SET status_reason = ?, updated_at = ? WHERE payment_hash = ? AND status = 'pending'"),
				payments.ReasonSuperseded, now, live.PaymentHash); err != nil {
				return err
			}
		}
		if _, err := tx.ExecContext(ctx, s.sql("INSERT INTO {payments} (reference, payment_hash, status, expires_at, created_at, updated_at, inserted_at, checkout_data, swap_data, client_ip) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)"),
			reference, hash, created.ExpiresAt, created.CreatedAt, now, now, string(checkout), recovery, clientIP); err != nil {
			return err
		}
		if issued == nil {
			return nil
		}
		return s.hook(ctx, tx, hash, payments.Pending, func(ctx context.Context, tx Tx) error { return issued(ctx, tx, created) })
	})
	if err == nil {
		return created, nil
	}
	var unsure *commitError
	if errors.As(err, &unsure) {
		// The answer to COMMIT was lost. The row says whether it happened.
		check, cancel := context.WithTimeout(context.WithoutCancel(ctx), commitTimeout)
		defer cancel()
		if saved, readErr := s.Attempt(check, hash); readErr == nil && saved != nil && saved.Reference == reference {
			return *saved, nil
		}
	}
	return payments.Record{}, err
}

// Outcome is what Settle did.
type Outcome struct {
	// Settled reports that the attempt is settled now, by this call or before it.
	Settled bool
	// First reports that this call settled the attempt that paid the reference,
	// and so ran the fulfillment.
	First  bool
	Record payments.Record
}

// Settle records a payment once. For the first paid attempt of a reference it
// runs fulfill inside the same transaction, and an error from it undoes both. A
// later payment of a sibling attempt is recorded with a reason and fulfills
// nothing. An attempt that is no longer pending is left alone.
func (s *Store) Settle(ctx context.Context, paymentHash string, paidAt int64, fulfill func(context.Context, Tx, payments.Record) error) (Outcome, error) {
	paymentHash = strings.ToLower(paymentHash)
	reference, err := s.referenceOf(ctx, paymentHash)
	if err != nil || reference == "" {
		return Outcome{}, err
	}
	var outcome Outcome
	err = s.locked(ctx, reference, func(tx Tx) error {
		outcome = Outcome{}
		records, err := s.records(ctx, tx, "SELECT "+recordColumns+" FROM {payments} WHERE payment_hash = ?", paymentHash)
		if err != nil {
			return err
		}
		if len(records) == 0 || records[0].Status != payments.Pending {
			outcome.Settled = len(records) > 0 && records[0].Status == payments.Settled
			return nil
		}
		row := &records[0]
		paid, err := s.paid(ctx, tx, reference)
		if err != nil {
			return err
		}
		first := !paid
		row.Status, row.StatusReason, row.PaidAt = payments.Settled, "", paidAt
		if !first {
			row.StatusReason = payments.ReasonDuplicateSettlement
		}
		result, err := tx.ExecContext(ctx, s.sql("UPDATE {payments} SET status = 'settled', status_reason = ?, paid_at = ?, updated_at = ? WHERE payment_hash = ? AND status = 'pending'"),
			sql.NullString{String: row.StatusReason, Valid: !first}, paidAt, s.now(), row.PaymentHash)
		if err != nil {
			return err
		}
		if changed, err := result.RowsAffected(); err != nil || changed != 1 {
			return errors.Join(errors.New("the attempt changed while its settlement was being recorded"), err)
		}
		if first {
			if err := s.hook(ctx, tx, row.PaymentHash, payments.Settled, func(ctx context.Context, tx Tx) error { return fulfill(ctx, tx, *row) }); err != nil {
				return err
			}
		}
		outcome = Outcome{Settled: true, First: first, Record: *row}
		return nil
	})
	if err == nil {
		return outcome, nil
	}
	var unsure *commitError
	if errors.As(err, &unsure) {
		// The answer to COMMIT was lost. The row says whether it happened.
		check, cancel := context.WithTimeout(context.WithoutCancel(ctx), commitTimeout)
		defer cancel()
		if saved, readErr := s.Attempt(check, paymentHash); readErr == nil && saved != nil && saved.Status == payments.Settled {
			return outcome, nil
		}
	}
	return Outcome{}, err
}

// referenceOf finds whose attempt a payment hash is, or returns "".
func (s *Store) referenceOf(ctx context.Context, paymentHash string) (reference string, err error) {
	err = s.retry(ctx, func() error {
		return s.db.QueryRowContext(ctx, s.sql("SELECT reference FROM {payments} WHERE payment_hash = ?"), paymentHash).Scan(&reference)
	})
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return reference, err
}

// paid reports whether one of a reference's attempts is settled. It reads plain
// columns only: a sibling whose saved data is damaged must not keep a payment
// from being recorded.
func (s *Store) paid(ctx context.Context, tx queryer, reference string) (bool, error) {
	rows, err := tx.QueryContext(ctx, s.sql("SELECT reference FROM {payments} WHERE reference = ? AND status = 'settled'"), reference)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	for rows.Next() {
		var found string
		if err := rows.Scan(&found); err != nil {
			return false, err
		}
		if found == reference { // see attempts, about case
			return true, nil
		}
	}
	return false, rows.Err()
}

// Close ends an attempt that was not paid. Only a pending one can be closed, so
// a settled attempt is never overwritten.
func (s *Store) Close(ctx context.Context, paymentHash, status, reason string, observedAt int64) error {
	paymentHash = strings.ToLower(paymentHash)
	reference, err := s.referenceOf(ctx, paymentHash)
	if err != nil || reference == "" {
		return err
	}
	return s.locked(ctx, reference, func(tx Tx) error {
		_, err := tx.ExecContext(ctx, s.sql("UPDATE {payments} SET status = ?, status_reason = ?, updated_at = ? WHERE payment_hash = ? AND status = 'pending'"),
			status, reason, observedAt, paymentHash)
		return err
	})
}
