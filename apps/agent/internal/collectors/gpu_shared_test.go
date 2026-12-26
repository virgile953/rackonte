package collectors

import (
	"math"
	"strings"
	"testing"
)

func TestParseNvidiaSMISamplesShared(t *testing.T) {
	output := []byte("0, Test GPU, 42, 1024, 4096, 55, 100.5\n1, Other GPU, [N/A], [N/A], [Not Supported], 40, [Not Supported]\n2, Empty GPU, N/A, 0, 0, N/A, N/A\nshort,line\n")
	samples := parseNvidiaSMISamples(output)
	if len(samples) != 3 {
		t.Fatalf("samples = %+v", samples)
	}
	if samples[0].Name != "Test GPU" || samples[0].Index != 0 || samples[0].UtilizationPct == nil || *samples[0].UtilizationPct != 42 {
		t.Fatalf("first GPU = %+v", samples[0])
	}
	if samples[0].MemoryUsedBytes == nil || *samples[0].MemoryUsedBytes != 1024*1024*1024 || samples[0].PowerWatts == nil || math.Abs(*samples[0].PowerWatts-100.5) > 0.001 {
		t.Fatalf("first GPU metrics = %+v", samples[0])
	}
	if samples[1].Name != "Other GPU" || samples[1].UtilizationPct != nil || samples[1].MemoryUsedBytes != nil || samples[1].MemoryTotalBytes != nil || samples[1].PowerWatts != nil {
		t.Fatalf("N/A values must stay null: %+v", samples[1])
	}
	if samples[1].TemperatureC == nil || *samples[1].TemperatureC != 40 {
		t.Fatalf("temperature = %v", samples[1].TemperatureC)
	}
	if samples[2].MemoryUsedBytes == nil || *samples[2].MemoryUsedBytes != 0 || samples[2].TemperatureC != nil {
		t.Fatalf("zero memory should be real zero, not null: %+v", samples[2])
	}
	if empty := parseNvidiaSMISamples([]byte("  \n")); empty == nil || len(empty) != 0 {
		t.Fatalf("empty output = %#v", empty)
	}
}

func TestParseNvidiaSMISamplesBoundsTo32(t *testing.T) {
	var builder strings.Builder
	for index := 0; index < 40; index++ {
		builder.WriteString("0, GPU, 1, 2, 3, 4, 5\n")
	}
	samples := parseNvidiaSMISamples([]byte(builder.String()))
	if len(samples) != 32 {
		t.Fatalf("len = %d, want 32", len(samples))
	}
}

func TestNvidiaNumberRejectsBadValues(t *testing.T) {
	for _, value := range []string{"", "N/A", "[N/A]", "[Not Supported]", "[Unknown Error]", "NaN", "Inf", "not a number"} {
		if parsed := nvidiaNumber(value); parsed != nil {
			t.Fatalf("nvidiaNumber(%q) = %v, want nil", value, *parsed)
		}
	}
	if parsed := nvidiaNumber("12.5"); parsed == nil || *parsed != 12.5 {
		t.Fatalf("nvidiaNumber(12.5) = %v", parsed)
	}
}

func TestNvidiaSMIWindowsLocations(t *testing.T) {
	locations := nvidiaSMIWindowsLocations(func(name string) string {
		switch name {
		case "ProgramFiles":
			return `D:\Program Files`
		case "SystemRoot":
			return `E:\Windows`
		default:
			return ""
		}
	})
	seen := make(map[string]bool)
	for _, location := range locations {
		key := strings.ToLower(location)
		if seen[key] {
			t.Fatalf("duplicate location %q in %+v", location, locations)
		}
		seen[key] = true
	}
	for _, expected := range []string{
		`d:\program files\nvidia corporation\nvsmi`,
		`c:\program files\nvidia corporation\nvsmi`,
		`c:\program files (x86)\nvidia corporation\nvsmi`,
		`e:\windows\system32`,
		`c:\windows\system32`,
	} {
		if !seen[expected] {
			t.Fatalf("location %q missing from %+v", expected, locations)
		}
	}
}
