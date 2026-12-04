package clipboard

// Read returns current UTF-8 clipboard text.
func Read() (string, error) {
	return readPlatform()
}

// Write sets the OS clipboard to UTF-8 text.
func Write(text string) error {
	return writePlatform(text)
}
