// Package passctx carries what a request's own scan already found out about its
// attempts, so the same request does not ask the wallet twice.
package passctx

import "context"

type key struct{}

// With returns a context that remembers these payment hashes as checked.
func With(ctx context.Context, checked []string) context.Context {
	set := make(map[string]bool, len(checked))
	for _, hash := range checked {
		set[hash] = true
	}
	return context.WithValue(ctx, key{}, set)
}

// Checked reports whether this request already asked the wallet about a hash.
func Checked(ctx context.Context, hash string) bool {
	set, _ := ctx.Value(key{}).(map[string]bool)
	return set[hash]
}
