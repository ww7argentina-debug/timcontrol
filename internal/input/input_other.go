//go:build !windows && !linux && !(darwin && cgo)

package input

import "github.com/wangcontrol/wangcontrol/pkg/protocol"

type stubInjector struct{}

func NewInjector() (Injector, error)                                       { return &stubInjector{}, nil }
func (s *stubInjector) Handle(protocol.InputEvent, protocol.DisplayInfo) error { return nil }
func (s *stubInjector) ReleaseAll()                                         {}
func (s *stubInjector) Close() error                                        { return nil }
