//go:build windows

package sysinfo

import (
	"testing"
	"unsafe"
)

func TestWindowsMIBIfRow2SizeAndLiveCollect(t *testing.T) {
	if sz := unsafe.Sizeof(mibIfRow2{}); sz != 1352 {
		t.Fatalf("expected MIB_IF_ROW2 size 1352 bytes on amd64, got %d", sz)
	}
	st, err := Collect()
	if err != nil {
		t.Fatalf("Windows Collect failed: %v", err)
	}
	if st.MemTotal == 0 || st.CPUCores == 0 || st.UptimeSec == 0 {
		t.Fatalf("unexpected empty Windows stats: %+v", st)
	}
	if len(st.Disks) == 0 {
		t.Fatalf("expected at least 1 fixed disk on Windows")
	}
	t.Logf("LIVE Windows Stats: os=%q kernel=%q cpu=%.1f%% (%d cores) mem=%.1f%% (%d/%d) uptime=%ds disks=%d nics=%d",
		st.OSPretty, st.Kernel, st.CPUPct, st.CPUCores, st.MemPct, st.MemUsed, st.MemTotal, st.UptimeSec, len(st.Disks), len(st.NetInterfaces))
	if len(st.NetInterfaces) > 0 {
		n := st.NetInterfaces[0]
		t.Logf("Primary Windows NIC: %q rx=%d tx=%d ips=%v", n.Name, n.RxBytes, n.TxBytes, n.IPs)
	}
}
