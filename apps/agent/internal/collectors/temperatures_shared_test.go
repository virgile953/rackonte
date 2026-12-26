package collectors

import "testing"

func TestParseTemperatureProviderAbsent(t *testing.T) {
	samples, available, providerError, providerErrorKind, err := parseTemperatureProviderResponse([]byte(`{"provider":"librehardwaremonitor","available":false,"sensors":[]}`))
	if err != nil || available || providerError != "" || providerErrorKind != "" {
		t.Fatalf("samples=%v available=%v providerError=%q kind=%q err=%v", samples, available, providerError, providerErrorKind, err)
	}
	if samples == nil || len(samples) != 0 {
		t.Fatalf("samples = %#v, want empty non-nil", samples)
	}
	if _, _, _, _, err := parseTemperatureProviderResponse([]byte("not json")); err == nil {
		t.Fatal("invalid JSON should error")
	}
	if _, _, _, _, err := parseTemperatureProviderResponse(nil); err == nil {
		t.Fatal("empty output should error")
	}
	samples, available, providerError, providerErrorKind, err = parseTemperatureProviderResponse([]byte(`{"available":false,"error":"namespace access denied","errorKind":"Permission-Denied","sensors":[]}`))
	if err != nil || available || providerError != "namespace access denied" || providerErrorKind != "permission-denied" || len(samples) != 0 {
		t.Fatalf("provider error response = %v %v %q %q %v", samples, available, providerError, providerErrorKind, err)
	}
}

func TestParseTemperatureProviderSensors(t *testing.T) {
	output := []byte(`{
		"provider":"librehardwaremonitor",
		"available":true,
		"sensors":[
			{"sensor":"/intelcpu/0/temperature/0","label":"CPU Package","sensorType":"Temperature","celsius":58.5},
			{"sensor":"/nvidiagpu/0/temperature/0","label":"GPU Core","sensorType":"Temperature","celsius":45},
			{"sensor":"/acpitz/0","label":"ACPI thermal zone","sensorType":"Temperature","celsius":40},
			{"sensor":"/intelcpu/0/temperature/1","label":"Core #1","sensorType":"Temperature","celsius":null},
			{"sensor":"/intelcpu/0/temperature/2","label":"Core #2","sensorType":"Temperature","celsius":999},
			{"sensor":"/intelcpu/0/voltage/0","label":"Voltage","sensorType":"Voltage","celsius":1.2},
			{"sensor":"","label":"","sensorType":"Temperature","celsius":30}
		]
	}`)
	samples, available, providerError, providerErrorKind, err := parseTemperatureProviderResponse(output)
	if err != nil || !available || providerError != "" || providerErrorKind != "" {
		t.Fatalf("available=%v providerError=%q kind=%q err=%v", available, providerError, providerErrorKind, err)
	}
	if len(samples) != 2 {
		t.Fatalf("samples = %+v", samples)
	}
	if samples[0].Sensor != "/intelcpu/0/temperature/0" || samples[0].Label == nil || *samples[0].Label != "CPU Package" || samples[0].Celsius != 58.5 {
		t.Fatalf("first sample = %+v", samples[0])
	}
	if samples[1].Sensor != "/nvidiagpu/0/temperature/0" || samples[1].Label == nil || *samples[1].Label != "GPU Core" || samples[1].Celsius != 45 {
		t.Fatalf("second sample = %+v", samples[1])
	}
}

func TestParseTemperatureProviderSingleSensorObjectAndNull(t *testing.T) {
	single := []byte(`{"available":true,"sensors":{"sensor":"/amdcpu/0/temperature/0","label":"CPU","sensorType":"Temperature","celsius":61}}`)
	samples, available, _, _, err := parseTemperatureProviderResponse(single)
	if err != nil || !available || len(samples) != 1 || samples[0].Celsius != 61 {
		t.Fatalf("single = %+v available=%v err=%v", samples, available, err)
	}
	nullSensors := []byte(`{"available":true,"sensors":null}`)
	samples, available, _, _, err = parseTemperatureProviderResponse(nullSensors)
	if err != nil || !available || len(samples) != 0 {
		t.Fatalf("null sensors = %+v available=%v err=%v", samples, available, err)
	}
	badShape := []byte(`{"available":true,"sensors":"nope"}`)
	if _, _, _, _, err := parseTemperatureProviderResponse(badShape); err == nil {
		t.Fatal("bad sensor shape should error")
	}
}
