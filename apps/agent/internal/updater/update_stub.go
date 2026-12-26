package updater

// defaultUpdateHandler wires the secure update workflow into the privileged
// helper loop. The fixed paths, locking, update request validation and
// signature/integrity verification live in this package.
func defaultUpdateHandler() UpdateHandlerFunc {
	return HandleUpdateRequest
}

// defaultReconcileHandler advances durable update state (confirmation, crash
// recovery and stale staging cleanup) even when no new request is pending.
func defaultReconcileHandler() UpdateHandlerFunc {
	return ReconcileUpdate
}
