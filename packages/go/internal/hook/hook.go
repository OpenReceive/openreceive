// Package hook lets the tests in the integration module, which cannot reach
// into the root package, hand an Engine one wallet message and wait until it has
// been dealt with.
package hook

import (
	"context"

	"github.com/OpenReceive/openreceive/packages/go/internal/nwc"
)

// Notify is set by the root package. engine is an *openreceive.Engine.
var Notify func(ctx context.Context, engine any, message nwc.Notification)
