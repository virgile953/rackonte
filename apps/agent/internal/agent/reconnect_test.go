//go:build linux

package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/virgile953/rackonte/apps/agent/internal/collectors"
	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/logging"
	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

func TestTelemetryQueueSurvivesReconnect(t *testing.T) {
	root := t.TempDir()
	writeAgentTestFile(t, root, "proc/stat", "cpu  1000 0 500 8500 0 0 0 0 0 0\ncpu0 1000 0 500 8500 0 0 0 0 0 0\nbtime 1700000000\n")
	writeAgentTestFile(t, root, "proc/loadavg", "0.10 0.20 0.30 1/10 1\n")
	writeAgentTestFile(t, root, "proc/cpuinfo", "processor\t: 0\nmodel name\t: Test CPU\nphysical id\t: 0\ncore id\t\t: 0\n")
	writeAgentTestFile(t, root, "proc/meminfo", "MemTotal: 8000000 kB\nMemAvailable: 6000000 kB\n")
	writeAgentTestFile(t, root, "proc/uptime", "1000.00 500.00\n")
	writeAgentTestFile(t, root, "proc/sys/kernel/random/boot_id", "boot-reconnect\n")
	writeAgentTestFile(t, root, "proc/sys/kernel/osrelease", "6.0-test\n")
	writeAgentTestFile(t, root, "etc/os-release", "NAME=\"TestOS\"\nVERSION_ID=\"1\"\n")
	writeAgentTestFile(t, root, "proc/self/mounts", "")
	writeAgentTestFile(t, root, "proc/diskstats", "")
	writeAgentTestFile(t, root, "proc/net/dev", "")
	bin := filepath.Join(t.TempDir(), "bin")
	if err := os.MkdirAll(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	writeExecutable(t, filepath.Join(bin, "tailscale"), "#!/bin/sh\nexit 1\n")
	writeExecutable(t, filepath.Join(bin, "nvidia-smi"), "#!/bin/sh\nexit 1\n")
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	connections := make(chan *websocket.Conn, 2)
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		connection, err := upgrader.Upgrade(writer, request, nil)
		if err != nil {
			return
		}
		connections <- connection
	}))
	defer server.Close()

	cfg := config.Defaults()
	cfg.ServerURL = "ws" + strings.TrimPrefix(server.URL, "http") + "/ws/agent"
	cfg.MachineID = "machine-reconnect"
	cfg.Credential = strings.Repeat("c", 48)
	cfg.EnabledCollectors = []string{protocol.CollectorCPU, protocol.CollectorMemory}
	cfg.DockerEnabled = false
	cfg.UpdatesEnabled = false
	cfg.Intervals = map[string]int{"cpu": 2000, "memory": 2000, "heartbeat": 5000}
	cfg.LogLevel = "error"
	runtime := New(cfg, logging.New("error"))
	runtime.set = &collectors.Set{Root: root, MountsPath: filepath.Join(root, "proc/self/mounts")}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := runtime.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer runtime.Stop("manual")

	connect := func() *websocket.Conn {
		t.Helper()
		select {
		case connection := <-connections:
			_ = connection.SetReadDeadline(time.Now().Add(10 * time.Second))
			return connection
		case <-time.After(10 * time.Second):
			t.Fatal("agent did not connect")
			return nil
		}
	}
	waitForBatch := func(connection *websocket.Conn) protocol.TelemetryBatchMessage {
		t.Helper()
		for {
			message := readServerMessage(t, connection)
			switch message["type"] {
			case "announce":
				if err := connection.WriteJSON(map[string]any{
					"type": "hello_ok", "protocolVersion": 1, "serverTime": time.Now().UnixMilli(),
					"machineId": "machine-reconnect", "config": map[string]any{},
				}); err != nil {
					t.Fatal(err)
				}
			case "telemetry_batch":
				encoded, _ := json.Marshal(message)
				var batch protocol.TelemetryBatchMessage
				if err := json.Unmarshal(encoded, &batch); err != nil {
					t.Fatal(err)
				}
				if len(batch.Items) == 0 {
					continue
				}
				return batch
			}
		}
	}

	first := connect()
	firstBatch := waitForBatch(first)
	firstLast := firstBatch.Items[len(firstBatch.Items)-1].Seq
	firstFirst := firstBatch.Items[0].Seq
	if err := first.Close(); err != nil {
		t.Fatal(err)
	}

	second := connect()
	secondBatch := waitForBatch(second)
	if secondBatch.Items[0].Seq > firstFirst {
		t.Fatalf("unacknowledged telemetry was lost: first batch started at %d, reconnect batch at %d", firstFirst, secondBatch.Items[0].Seq)
	}
	if secondBatch.Items[len(secondBatch.Items)-1].Seq < firstLast {
		t.Fatalf("reconnect batch did not replay through the previous tail: %d < %d", secondBatch.Items[len(secondBatch.Items)-1].Seq, firstLast)
	}
	if err := second.WriteJSON(map[string]any{
		"type": "ack", "ackSeq": secondBatch.Items[len(secondBatch.Items)-1].Seq, "serverTime": time.Now().UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	_ = second.Close()
	runtime.Stop("manual")
}
