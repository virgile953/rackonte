//go:build linux

package collectors

import (
	"math"
	"testing"
	"time"
)

func TestCollectNetworkCountersAndRates(t *testing.T) {
	root := t.TempDir()
	writeTestFile(t, root, "proc/net/dev", `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0
  eth0: 5000 50 1 2 0 0 0 0 7000 70 3 4 0 0 0 0
`)
	writeTestFile(t, root, "sys/class/net/eth0/operstate", "up\n")
	writeTestFile(t, root, "sys/class/net/eth0/speed", "1000\n")
	now := time.UnixMilli(1_000_000)
	set := &Set{Root: root, Now: func() time.Time { return now }}
	first, err := set.Network()
	if err != nil {
		t.Fatal(err)
	}
	if len(first) != 2 {
		t.Fatalf("interfaces = %+v", first)
	}
	eth := first[1]
	if eth.RxBps != nil || eth.TxBps != nil {
		t.Fatal("first network sample rates should be null")
	}
	if eth.RxBytes != 5000 || eth.TxBytes != 7000 || eth.RxErrors != 1 || eth.TxDropped != 4 {
		t.Fatalf("counter mapping wrong: %+v", eth)
	}
	if eth.Classification != "ethernet" || eth.LinkUp == nil || !*eth.LinkUp {
		t.Fatalf("link/classification wrong: %+v", eth)
	}
	if eth.SpeedMbps == nil || *eth.SpeedMbps != 1000 {
		t.Fatalf("speed wrong: %+v", eth.SpeedMbps)
	}
	if first[0].Classification != "loopback" {
		t.Fatalf("loopback classification = %s", first[0].Classification)
	}
	writeTestFile(t, root, "proc/net/dev", `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0
  eth0: 9000 60 1 2 0 0 0 0 9000 90 3 4 0 0 0 0
`)
	now = time.UnixMilli(1_004_000)
	second, err := set.Network()
	if err != nil {
		t.Fatal(err)
	}
	eth = second[1]
	if eth.RxBps == nil || math.Abs(*eth.RxBps-1000) > 0.01 {
		t.Fatalf("rx Bps = %v", eth.RxBps)
	}
	if eth.TxBps == nil || math.Abs(*eth.TxBps-500) > 0.01 {
		t.Fatalf("tx Bps = %v", eth.TxBps)
	}
}

func TestParseProcNetDevRejectsMalformed(t *testing.T) {
	entries := parseProcNetDev("eth0: 1 2 3\nbadline\neth1: " +
		"1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16\n")
	if len(entries) != 1 || entries[0].name != "eth1" {
		t.Fatalf("unexpected entries: %+v", entries)
	}
}
