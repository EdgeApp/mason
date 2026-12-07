package wda

// launchRecord is a launchApp: the app, its arguments and its environment.
type launchRecord struct {
	bundleID string
	args     []string
	env      map[string]string
}
