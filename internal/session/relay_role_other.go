//go:build !linux

package session

import (
	"fmt"

	"github.com/wangcontrol/wangcontrol/pkg/config"
	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

func InspectRelayEnv() *protocol.RelayEnvInfo {
	return &protocol.RelayEnvInfo{RecommendedTLS: 443}
}

func PromoteToRelay(_ *config.AgentConfig, _ string, _ int, _ int, _ string, _ string, _ string, _ string, _ string) (*RelayRoleResult, error) {
	return nil, fmt.Errorf("仅 Linux 服务器支持一键升级为中转 VPS")
}

func StopAndRemoveLocalRelay() {}
