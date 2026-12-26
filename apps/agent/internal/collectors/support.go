package collectors

// PlatformName returns the canonical platform identifier used on the wire.
func PlatformName() string { return platformName() }

// SupportedCollectorKeys returns the ordered collector keys implemented on the
// current platform. Unsupported keys remain part of the protocol's canonical
// key list for compatibility but are never scheduled or reported as failures.
func SupportedCollectorKeys() []string { return append([]string{}, platformSupportedCollectors()...) }

// IsCollectorSupported reports whether key is implemented on this platform.
func IsCollectorSupported(key string) bool {
	for _, supported := range platformSupportedCollectors() {
		if supported == key {
			return true
		}
	}
	return false
}

// SupportedCollectors returns the supported keys as a set-like lookup used by
// the runtime when filtering configuration and scheduling loops.
func SupportedCollectorSet() map[string]bool {
	set := make(map[string]bool, len(protocolCollectorKeys()))
	for _, key := range platformSupportedCollectors() {
		set[key] = true
	}
	return set
}
