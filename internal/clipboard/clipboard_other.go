//go:build !windows && !linux && !(darwin && cgo)

package clipboard

func readContentPlatform() (Content, error) { return Content{}, nil }
func writeContentPlatform(Content) error    { return nil }
