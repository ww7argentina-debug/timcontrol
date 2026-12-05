package sysinfo

import "testing"

func TestParseOSRelease(t *testing.T) {
	raw := `
NAME="Ubuntu"
VERSION="24.04.1 LTS (Noble Numbat)"
PRETTY_NAME="Ubuntu 24.04.1 LTS"
`
	if got := parseOSRelease(raw); got != "Ubuntu 24.04.1 LTS" {
		t.Fatalf("unexpected pretty name: %q", got)
	}
}

func TestParseCPUModel(t *testing.T) {
	raw := `
processor	: 0
vendor_id	: AuthenticAMD
model name	: AMD EPYC 7551 32-Core Processor
cpu MHz		: 1996.249
`
	if got := parseCPUModel(raw); got != "AMD EPYC 7551 32-Core Processor" {
		t.Fatalf("unexpected cpu model: %q", got)
	}
}

func TestParseMemInfo(t *testing.T) {
	raw := `
MemTotal:        2048000 kB
MemFree:          200000 kB
MemAvailable:    1228800 kB
SwapTotal:       1048576 kB
SwapFree:        1048308 kB
`
	m := parseMemInfo(raw)
	if m.Total != 2048000*1024 {
		t.Fatalf("unexpected MemTotal: %d", m.Total)
	}
	if m.Used != (2048000-1228800)*1024 {
		t.Fatalf("unexpected MemUsed: %d", m.Used)
	}
	if m.SwapUsed != 268*1024 {
		t.Fatalf("unexpected SwapUsed: %d", m.SwapUsed)
	}
}

func TestParseProcStatCPU(t *testing.T) {
	raw := "cpu  1000 50 300 8000 150 0 20 10 0 0\ncpu0 500 25 150 4000 75 0 10 5 0 0\n"
	s, ok := parseProcStatCPU(raw)
	if !ok {
		t.Fatal("expected parseProcStatCPU ok")
	}
	if s.total != 9530 || s.idle != 8150 {
		t.Fatalf("unexpected cpu sample: %+v", s)
	}
}

func TestParseProcNetDev(t *testing.T) {
	raw := `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 12345 100 0 0 0 0 0 0 12345 100 0 0 0 0 0 0
  eth0: 987654321 1000 0 0 0 0 0 0 123456789 900 0 0 0 0 0 0
`
	list := parseProcNetDev(raw)
	if len(list) != 1 || list[0].Name != "eth0" || list[0].RxBytes != 987654321 || list[0].TxBytes != 123456789 {
		t.Fatalf("unexpected net dev list: %+v", list)
	}
}

func TestParseProcPIDStatWithSpacesAndParens(t *testing.T) {
	// Simulate comm containing spaces & parentheses: "(my (weird) proc)"
	raw := "42 (my (weird) proc) S 1 42 42 0 -1 4194304 100 0 0 0 250 50 0 0 20 0 1 0 1000 123456 4096 18446744073709551615"
	ps, ok := parseProcPIDStat(raw)
	if !ok {
		t.Fatal("expected parseProcPIDStat ok")
	}
	if ps.Comm != "my (weird) proc" || ps.CPUTicks != 300 || ps.RSSPages != 4096 {
		t.Fatalf("unexpected proc stat: %+v", ps)
	}
}
