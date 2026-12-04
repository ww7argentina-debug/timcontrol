//go:build windows && embed_agent

package main

import _ "embed"

//go:embed timcontrol-agent.exe
var embeddedAgent []byte
