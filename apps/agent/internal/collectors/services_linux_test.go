//go:build linux

package collectors

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func fakeCollectorBin(t *testing.T, scripts map[string]string) {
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

func TestParseSystemctlServices(t *testing.T) {
	output := `ssh.service loaded active running OpenBSD Secure Shell server
● broken.service loaded failed failed A broken unit with spaces
not-a-service.timer loaded active waiting Timer
masked.service masked inactive dead Masked service
`
	services := parseSystemctlServices(output)
	if len(services) != 3 {
		t.Fatalf("services = %+v", services)
	}
	if services[0].Name != "ssh.service" || services[0].Description == nil || *services[0].Description != "OpenBSD Secure Shell server" {
		t.Fatalf("first service wrong: %+v", services[0])
	}
	if services[1].Name != "broken.service" || !services[1].Failed || services[1].Description == nil || *services[1].Description != "A broken unit with spaces" {
		t.Fatalf("failed service wrong: %+v", services[1])
	}
	if services[2].Name != "masked.service" || services[2].ActiveState != "inactive" {
		t.Fatalf("masked service wrong: %+v", services[2])
	}
}

func TestServicesLinuxStillUsesSystemctl(t *testing.T) {
	fakeCollectorBin(t, map[string]string{
		"systemctl": `#!/bin/sh
echo "ssh.service loaded active running OpenBSD Secure Shell server"
`,
	})
	set := &Set{}
	services, err := set.Services(context.Background(), []string{"ssh.service"})
	if err != nil {
		t.Fatal(err)
	}
	if len(services) != 1 || services[0].Name != "ssh.service" {
		t.Fatalf("services = %+v", services)
	}
}
