//go:build linux

package collectors

import (
	"context"
	"strings"
	"testing"
)

func TestUpdatesWithoutAptLinux(t *testing.T) {
	fakeCollectorBin(t, map[string]string{})
	set := &Set{}
	updates, err := set.Updates(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if updates.PendingCount != nil || updates.SecurityCount != nil || updates.Detail == nil || *updates.Detail != "apt not detected" {
		t.Fatalf("updates = %+v", updates)
	}
}

func TestAptCommandEnvironmentOverridesLocale(t *testing.T) {
	env := aptCommandEnvironment([]string{
		"LC_ALL=fr_FR.UTF-8",
		"LANG=fr_FR.UTF-8",
		"DEBIAN_FRONTEND=dialog",
		"PATH=/usr/bin",
	})
	counts := map[string]int{}
	values := map[string]string{}
	for _, entry := range env {
		name, value, _ := strings.Cut(entry, "=")
		counts[name]++
		values[name] = value
	}
	if counts["LC_ALL"] != 1 || values["LC_ALL"] != "C" {
		t.Fatalf("LC_ALL entries = %d value=%q env=%v", counts["LC_ALL"], values["LC_ALL"], env)
	}
	if counts["DEBIAN_FRONTEND"] != 1 || values["DEBIAN_FRONTEND"] != "noninteractive" {
		t.Fatalf("DEBIAN_FRONTEND entries = %d value=%q env=%v", counts["DEBIAN_FRONTEND"], values["DEBIAN_FRONTEND"], env)
	}
	if values["PATH"] != "/usr/bin" || values["LANG"] != "fr_FR.UTF-8" {
		t.Fatalf("unrelated entries must be preserved: %v", env)
	}
}

func TestParseAptSimulation(t *testing.T) {
	output := `Reading package lists...
Inst base-files [12.4] (12.5 Ubuntu:24.04/noble-updates [amd64])
Inst libssl3 [3.0.1] (3.0.2 Ubuntu:24.04/noble-security [amd64])
Inst curl [8.0] (8.1 Ubuntu:24.04/noble-updates [amd64])
Conf base-files (12.5 ...)
`
	pending, security := parseAptSimulation(output)
	if pending != 3 || security != 1 {
		t.Fatalf("pending=%d security=%d", pending, security)
	}
}
