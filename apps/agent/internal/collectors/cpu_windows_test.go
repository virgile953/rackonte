//go:build windows

package collectors

import (
	"math"
	"testing"
	"time"
)

type windowsTestCPUProvider struct {
	systemSequence    []winCPUTimes
	processorSequence [][]winCPUTimes
	systemIndex       int
	processorIndex    int
	sleeps            []time.Duration
	static            windowsCPUStatic
}

func (provider *windowsTestCPUProvider) SystemTimes() (winCPUTimes, error) {
	index := provider.systemIndex
	if index >= len(provider.systemSequence) {
		index = len(provider.systemSequence) - 1
	}
	provider.systemIndex++
	return provider.systemSequence[index], nil
}

func (provider *windowsTestCPUProvider) ProcessorTimes() ([]winCPUTimes, error) {
	index := provider.processorIndex
	if index >= len(provider.processorSequence) {
		index = len(provider.processorSequence) - 1
	}
	provider.processorIndex++
	return provider.processorSequence[index], nil
}

func (provider *windowsTestCPUProvider) StaticInfo() windowsCPUStatic { return provider.static }

func (provider *windowsTestCPUProvider) Sleep(duration time.Duration) {
	provider.sleeps = append(provider.sleeps, duration)
}

func TestWindowsSetCPUUsesInjectedProvider(t *testing.T) {
	physical := 1
	provider := &windowsTestCPUProvider{
		systemSequence: []winCPUTimes{
			{User: 100, Kernel: 150, Idle: 50},
			{User: 200, Kernel: 350, Idle: 150},
			{User: 250, Kernel: 425, Idle: 175},
		},
		processorSequence: [][]winCPUTimes{
			{{User: 10, Kernel: 20, Idle: 10}},
			{{User: 30, Kernel: 60, Idle: 30}},
			{{User: 40, Kernel: 80, Idle: 40}},
		},
		static: windowsCPUStatic{LogicalCores: 1, PhysicalCores: &physical, FrequencyMhz: func() *float64 {
			value := 3000.0
			return &value
		}()},
	}
	set := &Set{}
	set.cpu.provider = provider
	first, err := set.CPU()
	if err != nil {
		t.Fatal(err)
	}
	if math.Abs(first.UsagePct-66.6666667) > 0.001 {
		t.Fatalf("first usage = %v", first.UsagePct)
	}
	if len(provider.sleeps) != 1 || provider.sleeps[0] != windowsCPUPrimeInterval {
		t.Fatalf("first sample did not measure real interval: %v", provider.sleeps)
	}
	second, err := set.CPU()
	if err != nil {
		t.Fatal(err)
	}
	if math.Abs(second.UsagePct-80) > 0.001 {
		t.Fatalf("second usage = %v", second.UsagePct)
	}
	if second.Load1 != nil || second.Load5 != nil || second.Load15 != nil {
		t.Fatal("Windows CPU load averages must be nil")
	}
}

func TestWindowsNativeCPUProviderSmoke(t *testing.T) {
	if count := windowsActiveProcessorCount(); count < 1 {
		t.Fatalf("active processor count = %d", count)
	}
	physical, logical := windowsProcessorTopology()
	if logical < 1 {
		t.Fatalf("logical cores = %d (physical %d)", logical, physical)
	}
	identity := readWindowsCPUIdentity()
	if identity.LogicalCores < 1 {
		t.Fatalf("identity logical cores = %d", identity.LogicalCores)
	}
	if identity.FrequencyMhz != nil && (*identity.FrequencyMhz <= 0 || math.IsNaN(*identity.FrequencyMhz)) {
		t.Fatalf("frequency invalid: %v", *identity.FrequencyMhz)
	}
	provider := windowsNativeCPUProvider{}
	if _, err := provider.SystemTimes(); err != nil {
		t.Fatalf("GetSystemTimes failed: %v", err)
	}
	if static := provider.StaticInfo(); static.LogicalCores < 1 {
		t.Fatalf("static logical cores = %d", static.LogicalCores)
	}
}
