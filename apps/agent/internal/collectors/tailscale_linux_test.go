//go:build linux

package collectors

import (
	"context"
	"errors"
	"testing"
)

func TestTailscaleMissingBinaryLinux(t *testing.T) {
	fakeCollectorBin(t, map[string]string{})
	set := &Set{}
	_, err := set.Tailscale(context.Background())
	if err == nil {
		t.Fatal("expected missing tailscale error")
	}
	if reason, ok := UnavailableReason(err); !ok || reason != "missing-dependency" {
		t.Fatalf("reason = %q ok=%v err=%v", reason, ok, err)
	}
	if !errors.Is(err, ErrTailscaleUnavailable) {
		t.Fatalf("expected ErrTailscaleUnavailable in chain: %v", err)
	}
}

func TestTailscaleStoppedDaemonLinuxIsDependencyMissing(t *testing.T) {
	fakeCollectorBin(t, map[string]string{
		"tailscale": `#!/bin/sh
echo "failed to connect to local tailscaled; it doesn't appear to be running" >&2
exit 1
`,
	})
	set := &Set{}
	_, err := set.Tailscale(context.Background())
	if err == nil {
		t.Fatal("expected stopped tailscale error")
	}
	if reason, ok := UnavailableReason(err); !ok || reason != "missing-dependency" {
		t.Fatalf("reason = %q ok=%v err=%v", reason, ok, err)
	}
	if !errors.Is(err, ErrTailscaleUnavailable) {
		t.Fatalf("expected ErrTailscaleUnavailable in chain: %v", err)
	}
}

func TestCollectTailscaleWithFakeCLILinux(t *testing.T) {
	fakeCollectorBin(t, map[string]string{
		"tailscale": `#!/bin/sh
echo '{"BackendState":"Running","Self":{"ID":"node-1","HostName":"host","DNSName":"host.example.ts.net.","TailscaleIPs":["100.64.0.1"],"Online":true,"CurAddr":"192.0.2.1:41641"},"Peer":{"a":{"Online":true},"b":{"Online":false}}}'
`,
	})
	set := &Set{}
	info, err := set.Tailscale(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !info.Installed || info.DNSName == nil || *info.DNSName != "host.example.ts.net" {
		t.Fatalf("tailscale info = %+v", info)
	}
	if info.Relayed == nil || *info.Relayed {
		t.Fatalf("relayed = %+v", info.Relayed)
	}
	if info.PeersReachable == nil || *info.PeersReachable != 1 {
		t.Fatalf("peers = %+v", info.PeersReachable)
	}
}
