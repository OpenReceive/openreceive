package swap

import (
	"strings"

	"github.com/OpenReceive/openreceive/packages/go/internal/generated"
)

// Asset finds a pay-in asset by its id.
func Asset(id string) (generated.SwapAsset, bool) {
	for _, asset := range generated.SwapAssets {
		if asset.PayInAsset == id {
			return asset, true
		}
	}
	return generated.SwapAsset{}, false
}

// networkName keeps the letters and digits, in capitals.
func networkName(name string) string {
	return strings.Map(func(char rune) rune {
		if char >= 'A' && char <= 'Z' || char >= '0' && char <= '9' {
			return char
		}
		return -1
	}, strings.ToUpper(name))
}

// sameNetwork reads the names providers give to one network.
func sameNetwork(expected, actual string) bool {
	expected, actual = networkName(expected), networkName(actual)
	if actual == expected {
		return true
	}
	switch expected {
	case "TRX":
		return actual == "TRON" || actual == "TRC20" || actual == "TRC"
	case "ETH":
		return actual == "ETHEREUM" || actual == "ERC20" || actual == "ERC"
	case "SOL":
		return actual == "SOLANA"
	}
	return false
}

func isLightning(network string) bool {
	switch networkName(network) {
	case "LN", "LIGHTNING", "LIGHTNINGNETWORK", "BTCLN", "BTCBOLT11":
		return true
	}
	return false
}
