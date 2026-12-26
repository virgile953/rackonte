// Package buildinfo carries immutable build metadata for the Go agent.
package buildinfo

// Version is the Go agent's release identifier. It distinguishes this
// implementation from the legacy 0.3.0 TypeScript agent and is embedded in the
// signed release manifest. Release builds may override it with:
//
//	go build -ldflags "-X github.com/virgile953/rackonte/apps/agent/internal/buildinfo.Version=..."
var Version = "0.9.0"

// Commit and BuildTimestamp are optional metadata injected by release builds.
var Commit = ""

// BuildTimestamp is an RFC 3339 timestamp injected by release builds.
var BuildTimestamp = ""
