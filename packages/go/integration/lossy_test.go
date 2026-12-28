package integration

import (
	"context"
	"database/sql/driver"
	"errors"
	"strings"
	"sync/atomic"
)

// lossyConnector opens connections that can lose the answer to one COMMIT: the
// database commits, and the application sees an error.
type lossyConnector struct {
	inner driver.Driver
	dsn   string
	lose  atomic.Bool
}

func (c *lossyConnector) Connect(context.Context) (driver.Conn, error) {
	conn, err := c.inner.Open(c.dsn)
	if err != nil {
		return nil, err
	}
	return &lossyConn{conn, c}, nil
}

func (c *lossyConnector) Driver() driver.Driver { return c.inner }

type lossyConn struct {
	driver.Conn
	connector *lossyConnector
}

func (c *lossyConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	result, err := c.Conn.(driver.ExecerContext).ExecContext(ctx, query, args)
	if err == nil && strings.EqualFold(strings.TrimSpace(query), "COMMIT") && c.connector.lose.CompareAndSwap(true, false) {
		return nil, errors.New("connection reset by peer")
	}
	return result, err
}

func (c *lossyConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	return c.Conn.(driver.QueryerContext).QueryContext(ctx, query, args)
}
