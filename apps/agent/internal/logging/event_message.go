package logging

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

func formatEventMessage(payload []byte) string {
	var decoded map[string]any
	if err := json.Unmarshal(payload, &decoded); err != nil {
		return string(payload)
	}
	message, _ := decoded["message"].(string)
	level, _ := decoded["level"].(string)
	var builder strings.Builder
	builder.WriteString("Rackonte Agent")
	if level != "" {
		builder.WriteString(" [")
		builder.WriteString(level)
		builder.WriteString("]")
	}
	if message != "" {
		builder.WriteString(": ")
		builder.WriteString(message)
	}
	keys := make([]string, 0, len(decoded))
	for key := range decoded {
		switch key {
		case "time", "level", "component", "message":
			continue
		}
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		builder.WriteString(" ")
		builder.WriteString(key)
		builder.WriteString("=")
		builder.WriteString(fmt.Sprint(decoded[key]))
	}
	return builder.String()
}
