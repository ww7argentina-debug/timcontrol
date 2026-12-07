//go:build !linux

package session

import (
	"fmt"

	"github.com/wangcontrol/wangcontrol/pkg/config"
)

func PromoteToRelay(_ *config.AgentConfig, _ string, _ int, _ int, _ string, _ string, _ string) (*RelayRoleResult, error) {
	return nil, fmt.Errorf("仅 Linux 服务器支持一键升级为中转 VPS")
}

func StopAndRemoveLocalRelay() {}
