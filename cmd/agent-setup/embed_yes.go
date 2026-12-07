//go:build windows && embed_agent

package main

import _ "embed"

//go:embed wangcontrol-agent.exe
var embeddedAgent []byte
