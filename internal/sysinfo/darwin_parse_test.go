package sysinfo

import "testing"

func TestDarwinParsers(t *testing.T) {
	// 1. sw_vers
	osStr := parseDarwinSwVers("ProductName:\t\tmacOS\nProductVersion:\t\t15.3.1\nBuildVersion:\t\t24D70\n")
	if osStr != "macOS 15.3.1" {
		t.Fatalf("parseDarwinSwVers = %q, want %q", osStr, "macOS 15.3.1")
	}

	// 2. vm_stat (Apple Silicon 16KB page size!)
	vm := `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               100000.
Pages active:                             200000.
Pages inactive:                           150000.
Pages wired down:                         120000.
Pages purgeable:                           20000.
Anonymous pages:                          250000.
Pages occupied by compressor:              50000.`
	snap := parseDarwinVMStat(vm, 16*1024*1024*1024)
	// Used = (250000 - 20000 + 120000 + 50000) * 16384 = 400000 * 16384 = 6,553,600,000
	wantUsed := uint64(400000) * 16384
	if snap.Used != wantUsed {
		t.Fatalf("parseDarwinVMStat.Used = %d, want %d", snap.Used, wantUsed)
	}
	if snap.Available != snap.Total-wantUsed {
		t.Fatalf("parseDarwinVMStat.Available mismatch: %d", snap.Available)
	}

	// 3. swapusage
	swTot, swUsed := parseDarwinSwapUsage("total = 2048.00M  used = 512.00M  free = 1536.00M  (encrypted)")
	if swTot != 2048*1024*1024 || swUsed != 512*1024*1024 {
		t.Fatalf("parseDarwinSwapUsage = (%d, %d)", swTot, swUsed)
	}

	// 4. netstat -ibn
	netOut := `Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                         10000     0    1000000    10000     0    1000000     0
en0        1500  <Link#6>      aa:bb:cc:dd:ee:ff  54321     0  987654321    12345     0  123456789     0
en0        1500  192.168.8     192.168.8.50       54321     -  987654321    12345     -  123456789     -
utun3      1380  <Link#18>                          400     0     123456      300     0      65432     0`
	nics := parseDarwinNetstatIBN(netOut)
	if len(nics) != 2 {
		t.Fatalf("parseDarwinNetstatIBN got %d nics (%+v), want 2", len(nics), nics)
	}
	foundEn0 := false
	for _, n := range nics {
		if n.Name == "en0" && n.RxBytes == 987654321 && n.TxBytes == 123456789 {
			foundEn0 = true
		}
	}
	if !foundEn0 {
		t.Fatalf("missing expected en0 counters in %+v", nics)
	}

	// 5. top CPU + loadavg
	cpu, ok := parseDarwinTopCPU("Processes: 412 total\nCPU usage: 12.50% user, 7.50% sys, 80.00% idle\n")
	if !ok || cpu < 19.9 || cpu > 20.1 {
		t.Fatalf("parseDarwinTopCPU = (%v, %v), want ~20.0", cpu, ok)
	}
	l1, l5, l15 := parseDarwinLoadAvg("{ 1.42 1.88 1.71 }")
	if l1 != 1.42 || l5 != 1.88 || l15 != 1.71 {
		t.Fatalf("parseDarwinLoadAvg = (%v, %v, %v)", l1, l5, l15)
	}
}
