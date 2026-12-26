package collectors

import (
	"bytes"
	"encoding/json"
	"errors"
	"math"
	"strings"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

// Exported sentinels distinguish an absent trustworthy provider from a
// provider that exists but could not be queried right now.
var (
	ErrNoTemperatureProvider   = errors.New("no trustworthy temperature provider available")
	ErrTemperatureUnavailable  = errors.New("temperature provider temporarily unavailable")
	ErrTemperatureAccessDenied = errors.New("temperature provider access denied")
)

type temperatureProviderResponse struct {
	Provider  string          `json:"provider"`
	Available bool            `json:"available"`
	Error     string          `json:"error"`
	ErrorKind string          `json:"errorKind"`
	Sensors   json.RawMessage `json:"sensors"`
}

type temperatureProviderSensor struct {
	Sensor     string   `json:"sensor"`
	Label      string   `json:"label"`
	SensorType string   `json:"sensorType"`
	Celsius    *float64 `json:"celsius"`
}

// parseTemperatureProviderResponse parses the fixed JSON emitted by the
// LibreHardwareMonitor WMI query. It never invents a reading when the provider
// is absent/unavailable, when a sensor value is missing/null, or when a sensor
// is an ACPI thermal zone (not trustworthy as CPU package temperature).
func parseTemperatureProviderResponse(output []byte) (samples []protocol.TemperatureSample, available bool, providerError string, providerErrorKind string, err error) {
	trimmed := bytes.TrimSpace(output)
	if len(trimmed) == 0 {
		return nil, false, "", "", errors.New("empty temperature provider response")
	}
	var response temperatureProviderResponse
	if err := json.Unmarshal(trimmed, &response); err != nil {
		return nil, false, "", "", err
	}
	providerError = strings.TrimSpace(response.Error)
	providerErrorKind = strings.ToLower(strings.TrimSpace(response.ErrorKind))
	if !response.Available {
		return []protocol.TemperatureSample{}, false, providerError, providerErrorKind, nil
	}
	var rawSensors []temperatureProviderSensor
	raw := bytes.TrimSpace(response.Sensors)
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		rawSensors = nil
	} else if raw[0] == '[' {
		if err := json.Unmarshal(raw, &rawSensors); err != nil {
			return nil, true, "", "", err
		}
	} else if raw[0] == '{' {
		var single temperatureProviderSensor
		if err := json.Unmarshal(raw, &single); err != nil {
			return nil, true, "", "", err
		}
		rawSensors = []temperatureProviderSensor{single}
	} else {
		return nil, true, "", "", errors.New("temperature provider sensors field has invalid shape")
	}
	samples = make([]protocol.TemperatureSample, 0, len(rawSensors))
	for _, sensor := range rawSensors {
		if sensorType := strings.TrimSpace(sensor.SensorType); sensorType != "" && !strings.EqualFold(sensorType, "Temperature") {
			continue
		}
		if sensor.Celsius == nil {
			continue
		}
		celsius := *sensor.Celsius
		if math.IsNaN(celsius) || math.IsInf(celsius, 0) || celsius < -50 || celsius > 200 {
			continue
		}
		identifier := strings.TrimSpace(sensor.Sensor)
		labelText := strings.TrimSpace(sensor.Label)
		if isACPIthermalZone(identifier, labelText) {
			continue
		}
		sensorName := identifier
		if sensorName == "" {
			sensorName = labelText
		}
		if sensorName == "" {
			continue
		}
		var label *string
		if labelText != "" {
			value := shared.TruncateBytes(labelText, 128)
			label = &value
		}
		samples = append(samples, protocol.TemperatureSample{
			Sensor:  shared.TruncateBytes(sensorName, 128),
			Label:   label,
			Celsius: celsius,
		})
		if len(samples) >= 256 {
			break
		}
	}
	return samples, true, providerError, "", nil
}

func isACPIthermalZone(identifier, label string) bool {
	lowerID := strings.ToLower(identifier)
	lowerLabel := strings.ToLower(label)
	for _, marker := range []string{"/acpitz", "/thermal_zone", "/thermalzone", "thermal_zone", "acpitz"} {
		if strings.Contains(lowerID, marker) {
			return true
		}
	}
	for _, marker := range []string{"acpi thermal zone", "thermal zone"} {
		if strings.Contains(lowerLabel, marker) {
			return true
		}
	}
	return false
}
