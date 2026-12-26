package collectors

import "errors"

// ErrUpdatesUnsupportedPlatform is returned by Updates on platforms where
// OS package update discovery is intentionally out of scope (Windows). Callers
// must treat the collector as unsupported rather than interpreting a zero
// value as "no pending updates".
var ErrUpdatesUnsupportedPlatform = errors.New("software updates collection is unsupported on this platform")
