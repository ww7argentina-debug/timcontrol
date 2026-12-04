//go:build !windows && !linux

package clipboard

func readPlatform() (string, error) { return "", nil }
func writePlatform(string) error    { return nil }
