//go:build linux

package collectors

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func fakeBin(t *testing.T, scripts map[string]string) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "bin")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, content := range scripts {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", dir)
}

func TestCollectServicesWithFakeSystemctl(t *testing.T) {
	fakeBin(t, map[string]string{
		"systemctl": `#!/bin/sh
echo "ssh.service loaded active running OpenBSD Secure Shell server"
echo "broken.service loaded failed failed Broken unit"
`,
	})
	set := &Set{}
	services, err := set.Services(context.Background(), []string{"ssh.service"})
	if err != nil {
		t.Fatal(err)
	}
	if len(services) != 2 || services[0].Name != "ssh.service" || !services[1].Failed {
		t.Fatalf("services = %+v", services)
	}
}

func TestCollectTailscaleWithFakeCLI(t *testing.T) {
	fakeBin(t, map[string]string{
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

func TestCollectGPUsWithFakeSMI(t *testing.T) {
	fakeBin(t, map[string]string{
		"nvidia-smi": `#!/bin/sh
echo "0, Test GPU, 42, 1024, 4096, 55, 100.5"
echo "1, Other GPU, [N/A], [N/A], [N/A], 40, [N/A]"
`,
	})
	set := &Set{}
	samples, err := set.GPUs(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(samples) != 2 {
		t.Fatalf("samples = %+v", samples)
	}
	if samples[0].Name != "Test GPU" || samples[0].UtilizationPct == nil || *samples[0].UtilizationPct != 42 {
		t.Fatalf("first GPU = %+v", samples[0])
	}
	if samples[0].MemoryUsedBytes == nil || *samples[0].MemoryUsedBytes != 1024*1024*1024 {
		t.Fatalf("memory = %+v", samples[0].MemoryUsedBytes)
	}
	if samples[1].UtilizationPct != nil || samples[1].MemoryUsedBytes != nil || samples[1].PowerWatts != nil {
		t.Fatalf("N/A values should be null: %+v", samples[1])
	}
}

func TestUpdatesWithoutApt(t *testing.T) {
	fakeBin(t, map[string]string{})
	set := &Set{}
	updates, err := set.Updates(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if updates.PendingCount != nil || updates.SecurityCount != nil || updates.Detail == nil || *updates.Detail != "apt not detected" {
		t.Fatalf("updates = %+v", updates)
	}
}
