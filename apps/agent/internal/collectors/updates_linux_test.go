//go:build linux

package collectors

import (
	"context"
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
