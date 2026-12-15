package gohive

// containsString replaces slices.Contains, which requires Go 1.21; the agent is
// built with Go 1.20 for Windows 7 compatibility.
func containsString(values []string, target string) bool {
	for _, value := range values {
		if value == target {
			return true
		}
	}
	return false
}
