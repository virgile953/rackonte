//go:build linux

package main

// platformServiceEntry is only needed on Windows where the SCM starts the
// agent/helper executable directly.
func platformServiceEntry(args []string) (bool, int) { return false, 0 }
