package storage

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"hash/fnv"
	mathrand "math/rand/v2"
	"strconv"
	"strings"
	"time"
)

const (
	// busyTimeout is how long a SQLite statement waits for another writer,
	// whatever busy timeout the host's driver was opened with.
	busyTimeout = 10 * time.Second
	// commitTimeout bounds the end of a transaction, which a cancelled caller
	// must not cut short.
	commitTimeout = 15 * time.Second
	// advisoryLockSeed separates these locks from a host's own. Every
	// OpenReceive engine uses the same one.
	advisoryLockSeed = "8210223"
)

// commitError means COMMIT itself failed, so the transaction may or may not
// have happened.
type commitError struct{ cause error }

func (e *commitError) Error() string {
	return "the transaction could not be committed: " + e.cause.Error()
}
func (e *commitError) Unwrap() error { return e.cause }

// handle hides Commit, Rollback, Close and Raw from the code it is given to.
type handle struct{ Tx }

// locked runs change in one transaction that holds the reference's lock. An
// error or a panic from change rolls it back, and so does a cancelled ctx. A
// transaction the database itself gave up to end a deadlock runs again, so
// change must not keep what it learned in an earlier run.
func (s *Store) locked(ctx context.Context, reference string, change func(Tx) error) error {
	if s.dialect == SQLite {
		return s.immediate(ctx, change)
	}
	return s.retry(ctx, func() error { return s.transaction(ctx, reference, change) })
}

func (s *Store) transaction(ctx context.Context, reference string, change func(Tx) error) error {
	options := &sql.TxOptions{}
	if s.dialect == Postgres {
		// The rows are read after the lock was granted, and must be those of that
		// moment.
		options.Isolation = sql.LevelReadCommitted
	}
	tx, err := s.db.BeginTx(ctx, options)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }() // does nothing after a commit
	if s.dialect == Postgres {
		var granted int
		err = tx.QueryRowContext(ctx, "SELECT 1 FROM pg_advisory_xact_lock(hashtextextended($1, "+advisoryLockSeed+"))", reference).Scan(&granted)
	} else {
		// A row lock works through any proxy or pool, where GET_LOCK needs one
		// session. It has to be the first statement: the first read fixes what
		// the rest of the transaction sees.
		bucket := fnv.New32a()
		_, _ = bucket.Write([]byte(reference))
		_, err = tx.ExecContext(ctx, s.sql("INSERT INTO {meta} ({key}, value, rev) VALUES (?, '', 0) ON DUPLICATE KEY UPDATE rev = rev"),
			"commit_lock:"+strconv.FormatUint(uint64(bucket.Sum32()%1024), 10))
	}
	if err != nil {
		return err
	}
	if err := change(handle{tx}); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return &commitError{err}
	}
	return nil
}

// immediate runs a SQLite transaction that takes the write lock at once. It
// sends the statements itself, so it does not depend on how the host's driver
// begins a transaction, and it works in a pool of one connection.
func (s *Store) immediate(ctx context.Context, change func(Tx) error) error {
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return err
	}
	usable := false
	defer func() {
		if !usable { // nobody else may get a connection in an unknown state
			_ = conn.Raw(func(any) error { return driver.ErrBadConn })
		}
		_ = conn.Close()
	}()
	if err := s.retry(ctx, func() error { _, err := conn.ExecContext(ctx, "BEGIN IMMEDIATE"); return err }); err != nil {
		usable = isBusy(err)
		return err
	}
	open := true
	defer func() {
		if open {
			ending, cancel := context.WithTimeout(context.WithoutCancel(ctx), commitTimeout)
			defer cancel()
			_, err := conn.ExecContext(ending, "ROLLBACK")
			usable = err == nil
		}
	}()
	if err := change(handle{conn}); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	ending, cancel := context.WithTimeout(context.WithoutCancel(ctx), commitTimeout)
	defer cancel()
	if err := s.retry(ending, func() error { _, err := conn.ExecContext(ending, "COMMIT"); return err }); err != nil {
		return &commitError{err}
	}
	open, usable = false, true
	return nil
}

// retry repeats an operation the database refused only because of other work at
// the same moment: a SQLite lock, or a deadlock the server broke by rolling this
// transaction back. Nothing of such an operation was kept.
func (s *Store) retry(ctx context.Context, operation func() error) error {
	pause := 2 * time.Millisecond
	for deadline := time.Now().Add(busyTimeout); ; pause = min(2*pause, 100*time.Millisecond) {
		err := operation()
		if err == nil || !s.refusedForNow(err) || time.Now().After(deadline) {
			return err
		}
		timer := time.NewTimer(pause/2 + mathrand.N(pause))
		select {
		case <-ctx.Done():
			timer.Stop()
			return errors.Join(ctx.Err(), err)
		case <-timer.C:
		}
	}
}

func (s *Store) refusedForNow(err error) bool {
	if s.dialect == SQLite {
		return isBusy(err)
	}
	var unsure *commitError
	return !errors.As(err, &unsure) && isDeadlock(err)
}

// isDeadlock recognizes a transaction that PostgreSQL or MySQL rolled back to
// let another one finish, from any driver.
func isDeadlock(err error) bool {
	var coded interface{ SQLState() string }
	if errors.As(err, &coded) {
		state := coded.SQLState()
		return state == "40P01" || state == "40001"
	}
	text := err.Error()
	return strings.Contains(text, "Error 1213") || strings.Contains(text, "SQLSTATE 40P01") || strings.Contains(text, "SQLSTATE 40001")
}

// isBusy recognizes SQLITE_BUSY and SQLITE_LOCKED from any driver.
func isBusy(err error) bool {
	var coded interface{ Code() int }
	if errors.As(err, &coded) {
		primary := coded.Code() & 0xff
		return primary == 5 || primary == 6
	}
	text := err.Error()
	return strings.Contains(text, "database is locked") || strings.Contains(text, "database table is locked")
}
