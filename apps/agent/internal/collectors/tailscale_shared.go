package collectors

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

// ErrTailscaleUnavailable is wrapped by DependencyMissing when the Tailscale
// CLI cannot be found or reached. Callers can use errors.Is(err,
// ErrTailscaleUnavailable) or UnavailableReason(err) to classify it.
var ErrTailscaleUnavailable = errors.New("Tailscale is unavailable")

type tailscaleStatus struct {
	BackendState string `json:"BackendState"`
	Self         *struct {
		ID           string   `json:"ID"`
		HostName     string   `json:"HostName"`
		DNSName      string   `json:"DNSName"`
		TailscaleIPs []string `json:"TailscaleIPs"`
		Online       *bool    `json:"Online"`
		Relay        string   `json:"Relay"`
		CurAddr      string   `json:"CurAddr"`
	} `json:"Self"`
	Peer map[string]struct {
		Online bool `json:"Online"`
	} `json:"Peer"`
}

// Tailscale reports tailnet identity and peer reachability. Missing or stopped
// Tailscale is an error so the collector is marked unavailable rather than
// healthy with empty values. The platform layer only supplies `tailscale
// status --json`; parsing and field bounds are shared across platforms.
func (set *Set) Tailscale(ctx context.Context) (*protocol.TailscaleInfo, error) {
	output, err := set.tailscaleStatusOutput(ctx)
	if err != nil {
		return nil, err
	}
	return parseTailscaleStatus(output)
}

func parseTailscaleStatus(output []byte) (*protocol.TailscaleInfo, error) {
	var status tailscaleStatus
	if err := json.Unmarshal(output, &status); err != nil {
		return nil, fmt.Errorf("tailscale status returned invalid JSON: %w", err)
	}
	if status.Self == nil {
		return nil, fmt.Errorf("tailscale is installed but has no local node")
	}
	self := status.Self
	addresses := self.TailscaleIPs
	if addresses == nil {
		addresses = []string{}
	}
	if len(addresses) > 32 {
		addresses = addresses[:32]
	}
	for index, address := range addresses {
		addresses[index] = shared.TruncateBytes(address, 128)
	}
	dnsName := strings.TrimSuffix(self.DNSName, ".")
	var relayed *bool
	// Tailscale keeps Relay populated with the home DERP region even when a
	// direct path exists; CurAddr is the authoritative direct-connection
	// signal, matching `tailscale status`/ipnstate behavior.
	if self.CurAddr != "" {
		relayed = shared.Ptr(false)
	} else if self.Relay != "" {
		relayed = shared.Ptr(true)
	}
	var peersReachable *int
	if len(status.Peer) > 0 {
		count := 0
		for _, peer := range status.Peer {
			if peer.Online {
				count++
			}
		}
		peersReachable = &count
	}
	return &protocol.TailscaleInfo{
		Installed:      true,
		BackendState:   optionalTailscaleString(status.BackendState, 64),
		NodeID:         optionalTailscaleString(self.ID, 128),
		Hostname:       optionalTailscaleString(self.HostName, 255),
		DNSName:        optionalTailscaleString(dnsName, 255),
		Addresses:      addresses,
		Online:         self.Online,
		Relayed:        relayed,
		LatencyMs:      nil,
		PeersReachable: peersReachable,
	}, nil
}

func optionalTailscaleString(value string, max int) *string {
	if value == "" {
		return nil
	}
	truncated := shared.TruncateBytes(value, max)
	return &truncated
}

// tailscaleWindowsProgramDirs returns the standard Program Files locations in
// which Tailscale installs tailscale.exe on Windows. A service account has no
// user profile/PATH entries, so these directories are searched in addition to
// PATH. The helper uses backslash joins and is testable on every OS.
func tailscaleWindowsProgramDirs(getenv func(string) string) []string {
	var dirs []string
	seen := make(map[string]struct{})
	add := func(base string) {
		base = strings.TrimSpace(base)
		if base == "" {
			return
		}
		base = strings.TrimRight(base, `\/`)
		if base == "" {
			return
		}
		dir := base + `\Tailscale`
		key := strings.ToLower(dir)
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		dirs = append(dirs, dir)
	}
	for _, name := range []string{"ProgramW6432", "ProgramFiles", "PROGRAMFILES"} {
		add(getenv(name))
	}
	add(`C:\Program Files`)
	for _, name := range []string{"ProgramFiles(x86)", "PROGRAMFILES(X86)"} {
		add(getenv(name))
	}
	add(`C:\Program Files (x86)`)
	return dirs
}
