//go:build linux

package collectors

import (
	"context"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

var systemctlLine = regexp.MustCompile(`^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s*(.*)$`)

// parseSystemctlServices parses `systemctl list-units --no-legend --plain`.
func parseSystemctlServices(output string) []protocol.Service {
	services := make([]protocol.Service, 0, 64)
	for _, rawLine := range strings.Split(output, "\n") {
		line := strings.TrimSpace(rawLine)
		line = strings.TrimSpace(strings.TrimPrefix(line, "●"))
		if line == "" {
			continue
		}
		match := systemctlLine.FindStringSubmatch(line)
		if match == nil {
			continue
		}
		name := match[1]
		if !strings.HasSuffix(name, ".service") {
			continue
		}
		activeState := match[3]
		description := strings.TrimSpace(match[5])
		services = append(services, protocol.Service{
			Name:          shared.TruncateBytes(name, 256),
			Description:   shared.NilIfEmpty(shared.TruncateBytes(description, 512)),
			LoadState:     shared.TruncateBytes(match[2], 64),
			ActiveState:   shared.TruncateBytes(activeState, 64),
			SubState:      shared.TruncateBytes(match[4], 64),
			UnitFileState: nil,
			Failed:        activeState == "failed",
			LastChangedAt: nil,
		})
		if len(services) >= 512 {
			break
		}
	}
	return services
}

// Services collects systemd service units. monitoredServices is kept for config
// compatibility; the Bun agent reports all units and lets the server select.
func (set *Set) Services(ctx context.Context, monitoredServices []string) ([]protocol.Service, error) {
	_ = monitoredServices
	commandCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	command := exec.CommandContext(commandCtx, "systemctl", "list-units", "--type=service", "--all", "--no-legend", "--plain", "--no-pager")
	command.Env = append(os.Environ(), "LC_ALL=C", "SYSTEMD_COLORS=0")
	output, err := command.Output()
	if err != nil {
		return nil, err
	}
	return parseSystemctlServices(string(output)), nil
}
