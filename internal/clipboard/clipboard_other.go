//go:build !windows && !linux

package clipboard

func readContentPlatform() (Content, error) { return Content{}, nil }
func writeContentPlatform(Content) error    { return nil }
