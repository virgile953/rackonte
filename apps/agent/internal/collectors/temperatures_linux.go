//go:build linux

package collectors

import (
	"context"
	"os"
	"regexp"
	"sort"
	"strings"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

var temperatureInputPattern = regexp.MustCompile(`^temp(\d+)_input$`)

// Temperatures reads hwmon temperature inputs in degrees Celsius.
// TemperaturesContext matches the Windows collector API; Linux hwmon reads
// complete synchronously, so cancellation is checked before starting.
func (set *Set) TemperaturesContext(ctx context.Context) ([]protocol.TemperatureSample, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
	}
	return set.Temperatures()
}

func (set *Set) Temperatures() ([]protocol.TemperatureSample, error) {
	samples := make([]protocol.TemperatureSample, 0, 8)
	base := set.path("/sys/class/hwmon")
	entries, err := os.ReadDir(base)
	if err != nil {
		return samples, nil
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() && strings.HasPrefix(entry.Name(), "hwmon") {
			names = append(names, entry.Name())
		}
	}
	sort.Strings(names)
	for _, hwmon := range names {
		directory := base + "/" + hwmon
		chip := hwmon
		if value, err := readTrimmed(directory + "/name"); err == nil && value != "" {
			chip = value
		}
		inputs, err := os.ReadDir(directory)
		if err != nil {
			continue
		}
		for _, input := range inputs {
			match := temperatureInputPattern.FindStringSubmatch(input.Name())
			if match == nil {
				continue
			}
			index := match[1]
			value := readOptionalFloat(directory + "/" + input.Name())
			if value == nil {
				continue
			}
			celsius := *value / 1000
			if celsius < -50 || celsius > 200 {
				continue
			}
			label := shared.NilIfEmpty(chip)
			if declared, err := readTrimmed(directory + "/temp" + index + "_label"); err == nil && declared != "" {
				label = &declared
			}
			samples = append(samples, protocol.TemperatureSample{
				Sensor:  shared.TruncateBytes(chip+"/"+index, 128),
				Label:   label,
				Celsius: celsius,
			})
			if len(samples) >= 256 {
				return samples, nil
			}
		}
	}
	return samples, nil
}
