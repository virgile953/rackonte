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

var securityUpdatePattern = regexp.MustCompile(`-security`)

// aptCommandEnvironment removes inherited locale/frontend overrides before
// appending the fixed values. Appending directly could leave a duplicate
// LC_ALL earlier in the environment, and getenv() implementations such as
// glibc return the first match, defeating the C-locale requirement.
func aptCommandEnvironment(base []string) []string {
	env := make([]string, 0, len(base)+2)
	for _, entry := range base {
		name, _, _ := strings.Cut(entry, "=")
		if name == "LC_ALL" || name == "DEBIAN_FRONTEND" {
			continue
		}
		env = append(env, entry)
	}
	return append(env, "LC_ALL=C", "DEBIAN_FRONTEND=noninteractive")
}

func parseAptSimulation(output string) (pending, security int) {
	for _, line := range strings.Split(output, "\n") {
		if !strings.HasPrefix(line, "Inst ") {
			continue
		}
		pending++
		if securityUpdatePattern.MatchString(line) {
			security++
		}
	}
	return pending, security
}

// Updates reports pending apt upgrades. Non-apt hosts return null counts with a
// detail string, matching the existing agent's "unavailable, not zero" rule.
func (set *Set) Updates(ctx context.Context) (protocol.Updates, error) {
	checkedAt := set.nowMillis()
	rebootRequired := false
	if _, err := os.Stat(set.path("/var/run/reboot-required")); err == nil {
		rebootRequired = true
	}
	aptGet, err := set.lookPath("apt-get")
	if err != nil {
		apt, aptErr := set.lookPath("apt")
		if aptErr != nil || apt == "" {
			return protocol.Updates{
				PendingCount:   nil,
				SecurityCount:  nil,
				RebootRequired: &rebootRequired,
				CheckedAt:      checkedAt,
				Detail:         shared.Ptr("apt not detected"),
			}, nil
		}
		aptGet = apt
	}
	commandCtx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	command := exec.CommandContext(commandCtx, aptGet, "-s", "upgrade")
	command.Env = aptCommandEnvironment(os.Environ())
	output, runErr := command.Output()
	if runErr != nil {
		detail := "apt simulation failed"
		if commandCtx.Err() != nil {
			detail = "apt simulation timed out"
		}
		return protocol.Updates{
			PendingCount:   nil,
			SecurityCount:  nil,
			RebootRequired: &rebootRequired,
			CheckedAt:      checkedAt,
			Detail:         &detail,
		}, nil
	}
	pending, security := parseAptSimulation(string(output))
	updates := protocol.Updates{
		PendingCount:   &pending,
		SecurityCount:  &security,
		RebootRequired: &rebootRequired,
		CheckedAt:      checkedAt,
	}
	if pending == 0 {
		updates.Detail = shared.Ptr("System is up to date")
	}
	return updates, nil
}
