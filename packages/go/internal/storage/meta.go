package storage

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strconv"
	"time"

	"github.com/OpenReceive/openreceive/packages/go/internal/payments"
)

const (
	gateKey    = "transaction_scan_gate"
	requeueKey = "absence_closures_requeued"

	casTries = 6

	// The one-time repair looks at the newest attempts of the last 90 days, at
	// most half a batch, so that live attempts keep their share of a scan.
	requeueLookbackSeconds = 90 * 86_400
	requeueLimit           = 100
)

func (s *Store) readMeta(ctx context.Context, tx queryer, key string) (value string, rev int64, found bool, err error) {
	err = s.retry(ctx, func() error {
		return tx.QueryRowContext(ctx, s.sql("SELECT value, rev FROM {meta} WHERE {key} = ?"), key).Scan(&value, &rev)
	})
	if errors.Is(err, sql.ErrNoRows) {
		return "", 0, false, nil
	}
	return value, rev, err == nil, err
}

// insertMeta adds a row unless the key has one, and reports whether it did.
func (s *Store) insertMeta(ctx context.Context, key, value string) (bool, error) {
	query := "INSERT INTO {meta} ({key}, value, rev) VALUES (?, ?, 0) ON CONFLICT ({key}) DO NOTHING"
	if s.dialect == MySQL {
		query = "INSERT IGNORE INTO {meta} ({key}, value, rev) VALUES (?, ?, 0)"
	}
	return s.changedOne(ctx, query, key, value)
}

// swapMeta replaces a value if nobody has since it was read.
func (s *Store) swapMeta(ctx context.Context, key, value string, rev int64) (bool, error) {
	return s.changedOne(ctx, "UPDATE {meta} SET value = ?, rev = ? WHERE {key} = ? AND rev = ?", value, rev+1, key, rev)
}

func (s *Store) changedOne(ctx context.Context, query string, args ...any) (changed bool, err error) {
	err = s.retry(ctx, func() error {
		result, err := s.db.ExecContext(ctx, s.sql(query), args...)
		if err != nil {
			return err
		}
		count, err := result.RowsAffected()
		changed = count == 1
		return err
	})
	return changed, err
}

// ClaimGate takes the scan gate for one pass. ok is false while another pass
// holds it or the wallet was asked too recently.
func (s *Store) ClaimGate(ctx context.Context, now, interval int64) (token string, scheduler payments.Scheduler, ok bool, err error) {
	token = newToken()
	for range casTries {
		value, rev, found, err := s.readMeta(ctx, s.db, gateKey)
		if err != nil {
			return "", payments.Scheduler{}, false, err
		}
		current, err := payments.ParseGate(value)
		if err != nil {
			return "", payments.Scheduler{}, false, err
		}
		gate, free := current.Claim(now, interval, token)
		if !free {
			return "", payments.Scheduler{}, false, nil
		}
		encoded, err := gate.Encode()
		if err != nil {
			return "", payments.Scheduler{}, false, err
		}
		var won bool
		if found {
			won, err = s.swapMeta(ctx, gateKey, encoded, rev)
		} else {
			won, err = s.insertMeta(ctx, gateKey, encoded)
		}
		if err != nil {
			return "", payments.Scheduler{}, false, err
		}
		if won {
			return token, gate.Scheduler, true, nil
		}
	}
	return "", payments.Scheduler{}, false, nil
}

// Checkpoint saves a pass's progress, and with release ends it. held is false
// when the pass's lease is over or another pass has the gate: nothing was saved,
// and the pass may write nothing more.
func (s *Store) Checkpoint(ctx context.Context, token string, scheduler payments.Scheduler, now int64, release bool) (held bool, err error) {
	value, rev, found, err := s.readMeta(ctx, s.db, gateKey)
	if err != nil || !found {
		return false, err
	}
	current, err := payments.ParseGate(value)
	if err != nil {
		return false, err
	}
	next, ok := current.Checkpoint(token, scheduler, now, release)
	if !ok {
		return false, nil
	}
	encoded, err := next.Encode()
	if err != nil {
		return false, err
	}
	return s.swapMeta(ctx, gateKey, encoded, rev)
}

type createClaim struct {
	Token      string `json:"token"`
	LeaseUntil int64  `json:"lease_until"`
}

// ClaimCreate marks that this process is making an invoice for a reference and
// rail, so that others wait for it instead of asking the wallet for one more. It
// saves work and guarantees nothing: Commit decides. An owner that died loses
// the claim when its lease ends. release is nil when another process holds it.
func (s *Store) ClaimCreate(ctx context.Context, reference, rail string, lease time.Duration) (release func(), err error) {
	digest := sha256.Sum256([]byte(reference + "\x00" + rail))
	key := "create_claim:" + hex.EncodeToString(digest[:20])
	now := time.Now()
	encoded, err := json.Marshal(createClaim{Token: newToken(), LeaseUntil: now.Add(lease).Unix()})
	if err != nil {
		return nil, err
	}
	won, err := s.insertMeta(ctx, key, string(encoded))
	if err != nil {
		return nil, err
	}
	if !won {
		value, rev, found, err := s.readMeta(ctx, s.db, key)
		if err != nil || !found {
			return nil, err
		}
		var held createClaim
		if json.Unmarshal([]byte(value), &held) == nil && held.LeaseUntil > now.Unix() && held.LeaseUntil <= now.Add(lease).Unix()+payments.ClockSkewSeconds {
			return nil, nil
		}
		if won, err = s.swapMeta(ctx, key, string(encoded), rev); err != nil || !won {
			return nil, err
		}
	}
	return func() {
		ending, cancel := context.WithTimeout(context.WithoutCancel(ctx), commitTimeout)
		defer cancel()
		_, _ = s.changedOne(ending, "DELETE FROM {meta} WHERE {key} = ? AND value = ?", key, string(encoded))
	}, nil
}

// RequeueAbsent undoes, once per database, the closures an older release made
// without being able to see the payment: it asked the wallet for a window that
// ended a minute after the invoice was made, and some wallets list a payment by
// the time it was paid. The attempts go back to pending and the next scan looks
// again. It grants nothing by itself.
func (s *Store) RequeueAbsent(ctx context.Context, now int64) (requeued int, err error) {
	if _, _, done, err := s.readMeta(ctx, s.db, requeueKey); err != nil || done {
		return 0, err
	}
	type closed struct{ hash, reference, checkout string }
	var rows []closed
	err = s.retry(ctx, func() error {
		rows = nil
		found, err := s.db.QueryContext(ctx, s.sql("SELECT payment_hash, reference, checkout_data FROM {payments} WHERE status = 'expired' AND status_reason = ? AND created_at >= ? ORDER BY created_at DESC, payment_hash DESC LIMIT "+strconv.Itoa(requeueLimit)),
			payments.ReasonNotFound, now-requeueLookbackSeconds)
		if err != nil {
			return err
		}
		defer found.Close()
		for found.Next() {
			var row closed
			if err := found.Scan(&row.hash, &row.reference, &row.checkout); err != nil {
				return err
			}
			rows = append(rows, row)
		}
		return found.Err()
	})
	if err != nil {
		return 0, err
	}
	for _, row := range rows {
		checkout, err := parseCheckout(row.checkout, row.hash)
		if err != nil || checkout.CreatedAtSource != payments.FromWallet {
			// A host-timed attempt was always looked for without an end, so its
			// closure stands.
			continue
		}
		var changed int64
		err = s.locked(ctx, row.reference, func(tx Tx) error {
			result, err := tx.ExecContext(ctx, s.sql("UPDATE {payments} SET status = 'pending', status_reason = ?, updated_at = ? WHERE payment_hash = ? AND status = 'expired' AND status_reason = ?"),
				payments.ReasonRequeued, now, row.hash, payments.ReasonNotFound)
			if err != nil {
				return err
			}
			changed, err = result.RowsAffected()
			return err
		})
		if err != nil {
			return requeued, err
		}
		requeued += int(changed)
	}
	encoded, err := json.Marshal(map[string]int64{"requeued_at": now, "requeued": int64(requeued)})
	if err != nil {
		return requeued, err
	}
	_, err = s.insertMeta(ctx, requeueKey, string(encoded))
	return requeued, err
}

// newToken is a random UUID.
func newToken() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6], b[8] = b[6]&0x0f|0x40, b[8]&0x3f|0x80
	text := hex.EncodeToString(b[:])
	return text[:8] + "-" + text[8:12] + "-" + text[12:16] + "-" + text[16:20] + "-" + text[20:]
}
