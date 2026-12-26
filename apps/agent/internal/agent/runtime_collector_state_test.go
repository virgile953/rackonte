package agent

import (
	"errors"
	"testing"

	"github.com/virgile953/rackonte/apps/agent/internal/collectors"
	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/logging"
	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

func TestCollectorStateFailureClearsStaleDetailAndTracksReason(t *testing.T) {
	cfg := config.Defaults()
	runtime := New(cfg, logging.New("error"))

	runtime.markFailure(protocol.CollectorCPU, errors.New("collection failed"))
	state := runtime.collectors[protocol.CollectorCPU]
	if state.Available || state.Detail != nil || state.LastError == nil || *state.LastError != "collection failed" {
		t.Fatalf("failed collector state = %+v", state)
	}
	if state.Reason == nil || *state.Reason != protocol.CollectorReasonFailed {
		t.Fatalf("failed collector reason = %v", state.Reason)
	}

	runtime.markSuccess(protocol.CollectorCPU)
	state = runtime.collectors[protocol.CollectorCPU]
	if !state.Available || state.Reason != nil || state.Detail != nil || state.LastError != nil {
		t.Fatalf("successful collector state = %+v", state)
	}

	runtime.markUnavailableWithReason(protocol.CollectorDocker, "docker socket missing", protocol.CollectorReasonMissingDependency)
	if !runtime.collectorBackoffActive(protocol.CollectorDocker) {
		t.Fatal("missing dependency did not activate retry backoff")
	}
	state = runtime.collectors[protocol.CollectorDocker]
	if state.Reason == nil || *state.Reason != protocol.CollectorReasonMissingDependency || state.Detail == nil {
		t.Fatalf("missing dependency state = %+v", state)
	}
	runtime.markSuccess(protocol.CollectorDocker)
	if runtime.collectorBackoffActive(protocol.CollectorDocker) {
		t.Fatal("successful collection did not clear retry backoff")
	}

	runtime.markFailure(protocol.CollectorDiskIO, collectors.TemporarilyUnavailable("pdh query transient failure", nil))
	if runtime.collectorBackoffActive(protocol.CollectorDiskIO) {
		t.Fatal("transient-unavailable core failure must retry at normal cadence")
	}
	state = runtime.collectors[protocol.CollectorDiskIO]
	if state.Reason == nil || *state.Reason != protocol.CollectorReasonTemporarilyUnavailable {
		t.Fatalf("temporary failure state = %+v", state)
	}

	runtime.markFailure(protocol.CollectorGPU, collectors.DependencyMissing("nvidia-smi missing", nil))
	if !runtime.collectorBackoffActive(protocol.CollectorGPU) {
		t.Fatal("missing dependency failure did not activate retry backoff")
	}
	runtime.markFailure(protocol.CollectorProcesses, collectors.PermissionDenied("access denied", nil))
	if !runtime.collectorBackoffActive(protocol.CollectorProcesses) {
		t.Fatal("permission failure did not activate retry backoff")
	}
	runtime.markSuccess(protocol.CollectorGPU)
	if runtime.collectorBackoffActive(protocol.CollectorGPU) {
		t.Fatal("successful collection after dependency failure did not clear retry backoff")
	}
}

func TestUnsupportedCollectorStateIsProtected(t *testing.T) {
	cfg := config.Defaults()
	runtime := New(cfg, logging.New("error"))
	for _, key := range protocol.CollectorKeys {
		if collectors.IsCollectorSupported(key) {
			continue
		}
		state := runtime.collectors[key]
		if state.Supported == nil || *state.Supported || state.Available {
			t.Fatalf("unsupported collector state = %+v", state)
		}
		if state.Reason == nil || *state.Reason != protocol.CollectorReasonUnsupportedPlatform {
			t.Fatalf("unsupported collector reason = %v", state.Reason)
		}
		runtime.markFailure(key, errors.New("must be ignored"))
		runtime.markSuccess(key)
		if *runtime.collectors[key] != *state {
			t.Fatalf("unsupported collector state mutated: %+v", runtime.collectors[key])
		}
	}
}
