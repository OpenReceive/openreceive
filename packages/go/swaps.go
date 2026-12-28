package openreceive

import "log/slog"

type swaps struct{}

func newSwaps(Options, func() int64, *slog.Logger) (*swaps, error) { return &swaps{}, nil }
