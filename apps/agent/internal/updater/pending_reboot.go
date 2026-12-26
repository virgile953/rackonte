package updater

import "strings"

const (
	pendingFileRenameOperationsKey   = `SYSTEM\CurrentControlSet\Control\Session Manager`
	pendingFileRenameOperationsValue = "PendingFileRenameOperations"
)

// ClearPendingRebootDeletions removes pending reboot delete operations for the
// agent's dedicated managed directories and exact managed files. It prevents a
// stale MoveFileEx(MOVEFILE_DELAY_UNTIL_REBOOT) entry for the fixed install
// path from deleting a freshly reinstalled binary after a later reboot.
// Directories are matched as subtrees; files are matched exactly.
func ClearPendingRebootDeletions(directories []string, files ...string) error {
	return clearPendingRebootDeletions(directories, files)
}

func filterPendingFileRenameOperations(operations []string, shouldRemove func(string) bool) ([]string, bool) {
	if len(operations) == 0 || shouldRemove == nil {
		return operations, false
	}
	filtered := make([]string, 0, len(operations))
	changed := false
	for index := 0; index < len(operations); {
		source := operations[index]
		hasDestination := index+1 < len(operations)
		destination := ""
		if hasDestination {
			destination = operations[index+1]
		}
		// PendingFileRenameOperations stores source/destination pairs. An empty
		// destination is a pending delete scheduled by MoveFileEx.
		if destination == "" && shouldRemove(source) {
			changed = true
			if hasDestination {
				index += 2
			} else {
				index++
			}
			continue
		}
		filtered = append(filtered, source)
		if hasDestination {
			filtered = append(filtered, destination)
			index += 2
		} else {
			index++
		}
	}
	if !changed {
		return operations, false
	}
	return filtered, true
}

func normalizeWindowsPendingPath(raw string) string {
	value := strings.TrimSpace(strings.Trim(raw, "\x00"))
	if value == "" {
		return ""
	}
	for _, prefix := range []string{`\??\`, `\\?\`, `\DosDevices\`} {
		if strings.HasPrefix(strings.ToLower(value), strings.ToLower(prefix)) {
			value = value[len(prefix):]
			break
		}
	}
	value = strings.ReplaceAll(value, "/", `\`)
	value = strings.TrimRight(value, `\`)
	if value == "" {
		return ""
	}
	return strings.ToLower(value)
}

func matchesPendingDeletePath(raw string, directories []string, files []string) bool {
	candidate := normalizeWindowsPendingPath(raw)
	if candidate == "" {
		return false
	}
	for _, file := range files {
		if matched := normalizeWindowsPendingPath(file); matched != "" && candidate == matched {
			return true
		}
	}
	for _, directory := range directories {
		root := normalizeWindowsPendingPath(directory)
		if root == "" {
			continue
		}
		if candidate == root || strings.HasPrefix(candidate, root+`\`) {
			return true
		}
	}
	return false
}
