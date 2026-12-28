package swap

import (
	"slices"
	"strings"

	"github.com/OpenReceive/openreceive/packages/go/internal/generated"
)

// Emergency is the part of a provider's order that says a deposit did not fit
// the order: too little, too much or too late.
type Emergency struct {
	Choice   string
	Statuses []string
}

// Status is a provider's status in OpenReceive's own terms.
type Status struct {
	State           string
	Attention       bool
	AttentionReason string
	RefundReason    string
}

// NormalizeStatus reads a provider's status with the shared decision table. The
// first row that matches decides.
func NormalizeStatus(status string, emergency Emergency, refunded bool) Status {
	status, choice := strings.ToUpper(status), strings.ToUpper(emergency.Choice)
	for _, row := range generated.SwapStatusRows {
		if !matches(row, status, choice, refunded) {
			continue
		}
		read := Status{State: row.State, Attention: row.AttentionReason != "", AttentionReason: row.AttentionReason}
		if row.RefundReasonFromEmergency {
			read.RefundReason = refundReason(emergency.Statuses)
		}
		return read
	}
	// The table's last row matches everything.
	return Status{State: generated.SwapStateAttention, Attention: true, AttentionReason: generated.SwapAttentionProviderStatusUnrecognized}
}

func matches(row generated.SwapStatusRow, status, choice string, refunded bool) bool {
	if row.Status == "*" {
		if !strings.Contains(status, row.StatusContains) {
			return false
		}
	} else if row.Status != status {
		return false
	}
	switch row.RefundTx {
	case "any":
	case "present":
		if !refunded {
			return false
		}
	default:
		if refunded {
			return false
		}
	}
	switch row.Choice {
	case "any":
		return true
	case "absent":
		return choice == ""
	default:
		return choice == row.Choice
	}
}

func refundReason(statuses []string) string {
	present := make([]string, len(statuses))
	for i, status := range statuses {
		present[i] = strings.ToUpper(status)
		for _, alias := range generated.SwapEmergencyStatusAliases {
			if present[i] == alias.From {
				present[i] = alias.To
			}
		}
	}
	for _, row := range generated.SwapRefundReasonRows {
		if !slices.ContainsFunc(row.AllOf, func(needed string) bool { return !slices.Contains(present, needed) }) {
			return row.RefundReason
		}
	}
	return ""
}

// onRefundPath reports whether an earlier refund reason still says something
// about an order in this state.
func onRefundPath(state string) bool {
	return state == generated.SwapStateRefundRequired || state == generated.SwapStateRefundPending || state == generated.SwapStateRefunded
}
