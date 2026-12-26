package agent

import (
	"context"
	"testing"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/logging"
	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

// TestLiveIntervalReconfiguration verifies that repeated server configuration
// updates replace the previous collector loops instead of adding new ones. Each
// accepted update increments the loop generation; loops from older generations
// observe the mismatch and exit on their next tick.
func TestLiveIntervalReconfiguration(t *testing.T) {
	cfg := config.Defaults()
	cfg.EnabledCollectors = []string{}
	runtime := New(cfg, logging.New("error"))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runtime.rootCtx = ctx

	runtime.startLoops()
	initial := runtime.loopsGeneration.Load()

	enabled := []string{}
	update := func(value int) {
		runtime.applyServerConfig(protocol.CollectorConfig{
			Intervals:         map[string]int{"cpu": value},
			EnabledCollectors: &enabled,
		})
	}

	update(6000)
	update(7000)
	update(8000)

	final := runtime.loopsGeneration.Load()
	if final != initial+3 {
		t.Fatalf("expected 3 loop generations, got %d (initial %d)", final-initial, initial)
	}
	if got := runtime.Config().Intervals["cpu"]; got != 8000 {
		t.Fatalf("expected live interval 8000, got %d", got)
	}

	// Repeating the same values must be idempotent and must not restart loops.
	runtime.applyServerConfig(protocol.CollectorConfig{
		Intervals:         map[string]int{"cpu": 8000},
		EnabledCollectors: &enabled,
	})
	if got := runtime.loopsGeneration.Load(); got != final {
		t.Fatalf("equivalent update restarted loops: %d -> %d", final, got)
	}

	// A zero interval is not a valid live update and must leave both the
	// configuration and the running loops untouched.
	runtime.applyServerConfig(protocol.CollectorConfig{
		Intervals: map[string]int{"cpu": 0},
	})
	if got := runtime.loopsGeneration.Load(); got != final {
		t.Fatalf("invalid interval restarted loops: %d -> %d", final, got)
	}
	if got := runtime.Config().Intervals["cpu"]; got != 8000 {
		t.Fatalf("invalid interval changed configuration: %d", got)
	}

	cancel()
	time.Sleep(20 * time.Millisecond)
}

// TestLiveConfigurationCollectorSet verifies that the enabled collector list is
// replaced, not merged, and that an empty list disables optional collectors.
func TestLiveConfigurationCollectorSet(t *testing.T) {
	cfg := config.Defaults()
	cfg.EnabledCollectors = []string{"cpu"}
	runtime := New(cfg, logging.New("error"))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runtime.rootCtx = ctx

	enabled := []string{"cpu", "memory", "network"}
	runtime.applyServerConfig(protocol.CollectorConfig{EnabledCollectors: &enabled})
	got := runtime.Config().EnabledCollectors
	if len(got) != 3 || got[0] != "cpu" || got[1] != "memory" || got[2] != "network" {
		t.Fatalf("unexpected collector set: %v", got)
	}

	empty := []string{}
	runtime.applyServerConfig(protocol.CollectorConfig{EnabledCollectors: &empty})
	if len(runtime.Config().EnabledCollectors) != 0 {
		t.Fatalf("collector set was not replaced: %v", runtime.Config().EnabledCollectors)
	}

	cancel()
	time.Sleep(20 * time.Millisecond)
}

func TestLegacyServerConfigHonorsLocalDisableRemoteManagement(t *testing.T) {
	cfg := config.Defaults()
	cfg.EnabledCollectors = []string{"cpu"}
	cfg.Intervals = map[string]int{"cpu": 5000}
	cfg.LocalRestrictions = &config.LocalRestrictions{DisableRemoteManagement: true}
	runtime := New(cfg, logging.New("error"))
	enabled := []string{"cpu", "memory"}
	beforeGeneration := runtime.loopsGeneration.Load()
	runtime.applyServerConfig(protocol.CollectorConfig{
		Intervals:         map[string]int{"cpu": 1000},
		EnabledCollectors: &enabled,
	})
	got := runtime.Config()
	if len(got.EnabledCollectors) != 1 || got.EnabledCollectors[0] != "cpu" || got.Intervals["cpu"] != 5000 {
		t.Fatalf("local restriction bypassed by legacy config: %+v", got)
	}
	if runtime.loopsGeneration.Load() != beforeGeneration {
		t.Fatal("blocked legacy config restarted loops")
	}
}

func TestLegacyServerConfigHonorsLocalCollectorAllowlist(t *testing.T) {
	allowed := []string{protocol.CollectorCPU, protocol.CollectorNetwork}
	cfg := config.Defaults()
	cfg.EnabledCollectors = []string{protocol.CollectorCPU, protocol.CollectorMemory}
	cfg.DockerEnabled = false
	cfg.UpdatesEnabled = false
	cfg.LocalRestrictions = &config.LocalRestrictions{AllowedCollectors: &allowed}
	runtime := New(cfg, logging.New("error"))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runtime.rootCtx = ctx
	runtime.loopProbe = func(string) func(context.Context) error {
		return func(ctx context.Context) error {
			<-ctx.Done()
			return nil
		}
	}
	enabled := []string{protocol.CollectorCPU, protocol.CollectorMemory, protocol.CollectorNetwork, "bogus"}
	dockerEnabled := true
	updatesEnabled := true
	runtime.applyServerConfig(protocol.CollectorConfig{
		EnabledCollectors: &enabled,
		DockerEnabled:     &dockerEnabled,
		UpdatesEnabled:    &updatesEnabled,
	})
	got := runtime.Config()
	if len(got.EnabledCollectors) != 2 ||
		got.EnabledCollectors[0] != protocol.CollectorCPU ||
		got.EnabledCollectors[1] != protocol.CollectorNetwork {
		t.Fatalf("legacy enabled collectors bypassed local allowlist: %v", got.EnabledCollectors)
	}
	if got.DockerEnabled || got.UpdatesEnabled {
		t.Fatalf("legacy booleans enabled locally blocked collectors: %+v", got)
	}
}

func TestLegacyServerConfigRaisesIntervalsToLocalMinimum(t *testing.T) {
	cfg := config.Defaults()
	cfg.LocalRestrictions = &config.LocalRestrictions{
		MinimumIntervalMs: map[string]int{
			"cpu":       20000,
			"heartbeat": 12000,
		},
	}
	runtime := New(cfg, logging.New("error"))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runtime.rootCtx = ctx
	runtime.loopProbe = func(string) func(context.Context) error {
		return func(ctx context.Context) error {
			<-ctx.Done()
			return nil
		}
	}
	runtime.applyServerConfig(protocol.CollectorConfig{
		Intervals: map[string]int{
			"cpu":       5000,
			"memory":    7000,
			"heartbeat": 8000,
			"bogus":     1000,
		},
	})
	got := runtime.Config()
	if got.Intervals["cpu"] != 20000 || got.Intervals["heartbeat"] != 12000 || got.Intervals["memory"] != 7000 {
		t.Fatalf("legacy intervals did not enforce local minimum: %+v", got.Intervals)
	}
	if _, present := got.Intervals["bogus"]; present {
		t.Fatalf("unsupported legacy interval key was applied: %+v", got.Intervals)
	}
}
