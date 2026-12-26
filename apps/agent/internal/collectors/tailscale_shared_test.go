package collectors

import (
	"strings"
	"testing"
)

func TestParseTailscaleStatusShared(t *testing.T) {
	output := []byte(`{"BackendState":"Running","Self":{"ID":"node-1","HostName":"host","DNSName":"host.example.ts.net.","TailscaleIPs":["100.64.0.1"],"Online":true,"CurAddr":"192.0.2.1:41641"},"Peer":{"a":{"Online":true},"b":{"Online":false}}}`)
	info, err := parseTailscaleStatus(output)
	if err != nil {
		t.Fatal(err)
	}
	if !info.Installed || info.BackendState == nil || *info.BackendState != "Running" {
		t.Fatalf("info = %+v", info)
	}
	if info.DNSName == nil || *info.DNSName != "host.example.ts.net" {
		t.Fatalf("dns = %v", info.DNSName)
	}
	if info.Relayed == nil || *info.Relayed {
		t.Fatalf("relayed = %v", info.Relayed)
	}
	if info.PeersReachable == nil || *info.PeersReachable != 1 {
		t.Fatalf("peers = %v", info.PeersReachable)
	}
	if len(info.Addresses) != 1 || info.Addresses[0] != "100.64.0.1" || info.LatencyMs != nil {
		t.Fatalf("addresses/latency = %+v / %v", info.Addresses, info.LatencyMs)
	}
}

func TestParseTailscaleStatusDirectPathWinsOverRelayField(t *testing.T) {
	output := []byte(`{"BackendState":"Running","Self":{"DNSName":"host.example.ts.net.","TailscaleIPs":["100.64.0.1"],"CurAddr":"192.0.2.1:41641","Relay":"fra"}}`)
	info, err := parseTailscaleStatus(output)
	if err != nil {
		t.Fatal(err)
	}
	if info.Relayed == nil || *info.Relayed {
		t.Fatalf("direct connection with home DERP Relay must be relayed=false: %v", info.Relayed)
	}
}

func TestParseTailscaleStatusMissingFieldsAndLimits(t *testing.T) {
	var addresses []string
	for index := 0; index < 40; index++ {
		addresses = append(addresses, strings.Repeat("a", 140))
	}
	output := []byte(`{"BackendState":"Stopped","Self":{"TailscaleIPs":[` + `"` + strings.Join(addresses, `","`) + `"` + `],"Relay":"fra","Online":null}}`)
	info, err := parseTailscaleStatus(output)
	if err != nil {
		t.Fatal(err)
	}
	if len(info.Addresses) != 32 {
		t.Fatalf("addresses len = %d, want 32", len(info.Addresses))
	}
	for _, address := range info.Addresses {
		if len(address) > 128 {
			t.Fatalf("address not truncated: %d", len(address))
		}
	}
	if info.Relayed == nil || !*info.Relayed {
		t.Fatalf("relay should mark relayed=true: %v", info.Relayed)
	}
	if info.Online != nil || info.PeersReachable != nil || info.NodeID != nil || info.Hostname != nil || info.DNSName != nil {
		t.Fatalf("absent fields must stay null: %+v", info)
	}
	if _, err := parseTailscaleStatus([]byte(`{}`)); err == nil {
		t.Fatal("missing Self should error")
	}
	if _, err := parseTailscaleStatus([]byte(`not-json`)); err == nil {
		t.Fatal("invalid JSON should error")
	}
}

func TestTailscaleWindowsProgramDirs(t *testing.T) {
	dirs := tailscaleWindowsProgramDirs(func(name string) string {
		switch name {
		case "ProgramFiles":
			return `D:\Program Files`
		case "ProgramFiles(x86)":
			return `D:\Program Files (x86)`
		default:
			return ""
		}
	})
	if len(dirs) < 3 {
		t.Fatalf("dirs = %+v", dirs)
	}
	seen := make(map[string]bool)
	for _, dir := range dirs {
		if !strings.HasSuffix(dir, `\Tailscale`) {
			t.Fatalf("unexpected dir %q", dir)
		}
		if seen[strings.ToLower(dir)] {
			t.Fatalf("duplicate dir %q in %+v", dir, dirs)
		}
		seen[strings.ToLower(dir)] = true
	}
	if !seen[`d:\program files\tailscale`] || !seen[`d:\program files (x86)\tailscale`] || !seen[`c:\program files\tailscale`] {
		t.Fatalf("dirs = %+v", dirs)
	}
}
