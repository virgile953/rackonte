//go:build !windows

package collectors

import "github.com/virgile953/rackonte/apps/agent/internal/protocol"

func platformName() string { return "linux" }

func platformSupportedCollectors() []string { return append([]string{}, protocol.CollectorKeys...) }

func protocolCollectorKeys() []string { return protocol.CollectorKeys }
