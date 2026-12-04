package clipboard

// Content represents either UTF-8 text or a PNG image from the OS clipboard.
type Content struct {
	Text     string
	ImagePNG []byte
}

// Read returns current UTF-8 clipboard text.
func Read() (string, error) {
	c, err := readContentPlatform()
	return c.Text, err
}

// Write sets the OS clipboard to UTF-8 text.
func Write(text string) error {
	return writeContentPlatform(Content{Text: text})
}

// ReadContent returns current clipboard text or PNG screenshot image.
func ReadContent() (Content, error) {
	return readContentPlatform()
}

// WriteContent writes either a PNG image or UTF-8 text into the OS clipboard.
func WriteContent(c Content) error {
	return writeContentPlatform(c)
}
