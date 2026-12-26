//go:build windows

package collectors

import "github.com/virgile953/rackonte/apps/agent/internal/protocol"

func platformName() string { return "windows" }

// Windows supports every collector implemented by the agent except Linux
// package-update discovery, which is explicitly unsupported on Windows.
func platformSupportedCollectors() []string {
	keys := make([]string, 0, len(protocol.CollectorKeys)-1)
	for _, key := range protocol.CollectorKeys {
		if key == protocol.CollectorUpdates {
			continue
		}
		keys = append(keys, key)
	}
	return keys
}

func protocolCollectorKeys() []string { return protocol.CollectorKeys }
