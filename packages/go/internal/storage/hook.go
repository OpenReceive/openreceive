package storage

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"sync"
)

var (
	errHookOver = errors.New("the transaction is over: run every statement before the hook returns")
	errLost     = errors.New("an earlier statement failed and ended the whole transaction")
	errPrepare  = errors.New("prepared statements are not available in this transaction: run the statement directly")
)

// hooked is the transaction as an application's hook sees it, after the engine
// made its own change to one attempt.
//
// It guards two things a hook can get wrong. Rows it did not close would keep
// the connection busy, and in SQLite nothing else ends them. And a hook may
// ignore a failed statement and go on, although a few failures end the whole
// transaction: an interrupted write in SQLite, a deadlock in MySQL. Whatever ran
// next would then be saved by itself, and once more on every later try. So after
// anything that may have ended the transaction, hooked looks before it goes on.
type hooked struct {
	store        *Store
	ctx          context.Context // the transaction's own, which outlives a statement's
	tx           Tx
	hash, status string // what the engine's change left in the attempt

	mu    sync.Mutex
	doubt bool  // the transaction may have ended unnoticed
	over  error // why no more statements run
	rows  []*sql.Rows
	row   []*sql.Row
}

// hook runs an application's callback inside tx. An error means that nothing of
// the transaction may be kept, even if the callback returned none.
func (s *Store) hook(ctx context.Context, tx Tx, hash, status string, callback func(context.Context, Tx) error) error {
	guarded := &hooked{store: s, ctx: ctx, tx: tx, hash: hash, status: status}
	defer guarded.end() // after a panic as well
	if err := callback(ctx, guarded); err != nil {
		return err
	}
	guarded.closeRows()
	return guarded.ready()
}

// ready reports whether another statement may run.
func (h *hooked) ready() error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.over != nil || !h.doubt {
		return h.over
	}
	h.doubt = false
	if h.store.dialect == SQLite {
		// Only a connection that has no transaction can begin one. If this one
		// begins, the engine rolls it back.
		_, err := h.tx.ExecContext(h.ctx, "BEGIN")
		if err == nil {
			h.over = errLost
		} else if !strings.Contains(err.Error(), "within a transaction") {
			h.over = fmt.Errorf("%w: %w", errLost, err)
		}
		return h.over
	}
	var held int
	err := h.tx.QueryRowContext(h.ctx, h.store.sql("SELECT COUNT(*) FROM {payments} WHERE payment_hash = ? AND status = ?"), h.hash, h.status).Scan(&held)
	if err != nil {
		h.over = fmt.Errorf("%w: %w", errLost, err)
	} else if held != 1 {
		h.over = errLost
	}
	return h.over
}

// ran notes what a statement may have done to the transaction. A query can
// still fail while its rows are read, where nobody here sees it. PostgreSQL
// needs none of this: it refuses everything after a failure, COMMIT included.
func (h *hooked) ran(query bool, err error) {
	if h.store.dialect == Postgres || !query && err == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.doubt = true
	if err != nil && h.over == nil && h.store.dialect == MySQL && isDeadlock(err) {
		h.over = fmt.Errorf("%w: %w", errLost, err)
	}
}

func (h *hooked) closeRows() {
	h.mu.Lock()
	rows, row := h.rows, h.row
	h.rows, h.row = nil, nil
	h.mu.Unlock()
	for _, open := range rows {
		_ = open.Close()
	}
	for _, open := range row {
		_ = open.Scan() // closes the rows behind it, and changes nothing if they are closed
	}
}

func (h *hooked) end() {
	h.closeRows()
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.over == nil {
		h.over = errHookOver
	}
}

func (h *hooked) ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error) {
	if err := h.ready(); err != nil {
		return nil, err
	}
	result, err := h.tx.ExecContext(ctx, query, args...)
	h.ran(false, err)
	return result, err
}

func (h *hooked) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	if err := h.ready(); err != nil {
		return nil, err
	}
	rows, err := h.tx.QueryContext(ctx, query, args...)
	h.ran(true, err)
	if err == nil {
		h.mu.Lock()
		h.rows = append(h.rows, rows)
		h.mu.Unlock()
	}
	return rows, err
}

func (h *hooked) QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row {
	if h.ready() != nil {
		// Only database/sql can make a Row that holds an error. No database has
		// this column.
		return h.tx.QueryRowContext(ctx, "SELECT openreceive_transaction_is_over")
	}
	row := h.tx.QueryRowContext(ctx, query, args...)
	h.ran(true, row.Err())
	h.mu.Lock()
	h.row = append(h.row, row)
	h.mu.Unlock()
	return row
}

func (h *hooked) PrepareContext(context.Context, string) (*sql.Stmt, error) {
	return nil, errPrepare
}
