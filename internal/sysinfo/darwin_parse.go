package sysinfo

import (
	"strconv"
	"strings"
)

// parseDarwinSwVers parses `sw_vers` output into a clean OS display string like "macOS 15.3.1".
func parseDarwinSwVers(content string) string {
	var name, ver string
	for _, raw := range strings.Split(content, "\n") {
		colon := strings.IndexByte(raw, ':')
		if colon <= 0 {
			continue
		}
		k := strings.TrimSpace(raw[:colon])
		v := strings.TrimSpace(raw[colon+1:])
		switch k {
		case "ProductName":
			name = v
		case "ProductVersion":
			ver = v
		}
	}
	if name != "" && ver != "" {
		return name + " " + ver
	}
	if ver != "" {
		return "macOS " + ver
	}
	return "macOS"
}

// parseDarwinVMStat computes active/wired/compressed memory usage from `vm_stat` output.
func parseDarwinVMStat(content string, totalBytes uint64) memSnapshot {
	pageSize := uint64(4096)
	counts := make(map[string]uint64, 16)
	for _, raw := range strings.Split(content, "\n") {
		line := strings.TrimSpace(raw)
		if idx := strings.Index(line, "page size of "); idx >= 0 {
			rest := line[idx+len("page size of "):]
			fields := strings.Fields(rest)
			if len(fields) > 0 {
				if ps, err := strconv.ParseUint(fields[0], 10, 64); err == nil && ps >= 4096 {
					pageSize = ps
				}
			}
			continue
		}
		colon := strings.IndexByte(line, ':')
		if colon <= 0 {
			continue
		}
		k := strings.TrimSpace(line[:colon])
		vStr := strings.TrimSuffix(strings.TrimSpace(line[colon+1:]), ".")
		if n, err := strconv.ParseUint(vStr, 10, 64); err == nil {
			counts[k] = n
		}
	}

	// Activity Monitor formula: App Memory (anonymous - purgeable) + Wired + Compressed
	// Fallback cleanly to active + wired + occupied by compressor if anonymous isn't present.
	wired := counts["Pages wired down"]
	compressed := counts["Pages occupied by compressor"]
	anon := counts["Anonymous pages"]
	purgeable := counts["Pages purgeable"]
	var appPages uint64
	if anon > 0 {
		if anon > purgeable {
			appPages = anon - purgeable
		}
	} else {
		appPages = counts["Pages active"]
	}
	used := (appPages + wired + compressed) * pageSize
	if totalBytes > 0 && used > totalBytes {
		used = totalBytes
	}
	var avail uint64
	if totalBytes >= used {
		avail = totalBytes - used
	}
	return memSnapshot{
		Total:     totalBytes,
		Used:      used,
		Available: avail,
	}
}

// parseDarwinSwapUsage parses `sysctl -n vm.swapusage` e.g.
// "total = 2048.00M  used = 512.50M  free = 1535.50M  (encrypted)"
func parseDarwinSwapUsage(content string) (total uint64, used uint64) {
	parseSize := func(tok string) uint64 {
		tok = strings.TrimSpace(strings.TrimSuffix(tok, ","))
		if len(tok) < 2 {
			return 0
		}
		unit := tok[len(tok)-1]
		numStr := tok[:len(tok)-1]
		val, err := strconv.ParseFloat(numStr, 64)
		if err != nil || val < 0 {
			return 0
		}
		switch unit {
		case 'K', 'k':
			return uint64(val * 1024)
		case 'M', 'm':
			return uint64(val * 1024 * 1024)
		case 'G', 'g':
			return uint64(val * 1024 * 1024 * 1024)
		default:
			return uint64(val)
		}
	}
	fields := strings.Fields(content)
	for i := 0; i+2 < len(fields); i++ {
		if fields[i] == "total" && fields[i+1] == "=" {
			total = parseSize(fields[i+2])
		} else if fields[i] == "used" && fields[i+1] == "=" {
			used = parseSize(fields[i+2])
		}
	}
	return total, used
}

// parseDarwinNetstatIBN parses `netstat -ibn` output for physical link-layer RX/TX byte counters.
func parseDarwinNetstatIBN(content string) []netRawCounters {
	seen := make(map[string]netRawCounters)
	for _, raw := range strings.Split(content, "\n") {
		fields := strings.Fields(raw)
		// Standard link row:
		// Name  Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
		// en0   1500  <Link#6>      aa:bb:cc:dd:ee:ff  12345     0   98765432    67890     0   12345678     0
		if len(fields) < 10 {
			continue
		}
		name := strings.TrimSuffix(fields[0], "*")
		if name == "Name" || name == "lo0" || strings.HasPrefix(name, "lo") ||
			strings.HasPrefix(name, "gif") || strings.HasPrefix(name, "stf") ||
			strings.HasPrefix(name, "anpi") || strings.HasPrefix(name, "awdl") ||
			strings.HasPrefix(name, "llw") || strings.HasPrefix(name, "ap") {
			continue
		}
		if !strings.HasPrefix(fields[2], "<Link#") {
			continue
		}
		// Some <Link#N> rows omit the MAC address column (e.g. utun0) -> 10 fields instead of 11.
		// Locate Ibytes / Obytes cleanly from the right (last column is Coll when >=11 fields or Obytes when 9-10).
		var rx, tx uint64
		var ok bool
		if len(fields) >= 11 {
			rx1, e1 := strconv.ParseUint(fields[6], 10, 64)
			tx1, e2 := strconv.ParseUint(fields[9], 10, 64)
			if e1 == nil && e2 == nil {
				rx, tx, ok = rx1, tx1, true
			}
		}
		if !ok && len(fields) == 10 {
			// Address omitted: fields[5]=Ibytes, fields[8]=Obytes
			rx1, e1 := strconv.ParseUint(fields[5], 10, 64)
			tx1, e2 := strconv.ParseUint(fields[8], 10, 64)
			if e1 == nil && e2 == nil {
				rx, tx, ok = rx1, tx1, true
			}
		}
		if !ok {
			continue
		}
		if prev, exists := seen[name]; !exists || (rx+tx) > (prev.RxBytes+prev.TxBytes) {
			seen[name] = netRawCounters{Name: name, RxBytes: rx, TxBytes: tx}
		}
	}
	out := make([]netRawCounters, 0, len(seen))
	for _, v := range seen {
		out = append(out, v)
	}
	return out
}

// parseDarwinTopCPU extracts total CPU utilization percentage (100 - idle%) from `top -l 1 -n 0`.
func parseDarwinTopCPU(content string) (float64, bool) {
	for _, raw := range strings.Split(content, "\n") {
		if !strings.HasPrefix(strings.TrimSpace(raw), "CPU usage:") {
			continue
		}
		// Example: "CPU usage: 8.12% user, 6.45% sys, 85.43% idle"
		for _, part := range strings.Split(raw, ",") {
			p := strings.TrimSpace(part)
			if strings.HasSuffix(p, "idle") {
				numStr := strings.TrimSpace(strings.TrimSuffix(strings.TrimSuffix(p, "idle"), "%"))
				numStr = strings.TrimSuffix(strings.TrimSpace(numStr), "%")
				if idle, err := strconv.ParseFloat(numStr, 64); err == nil {
					used := 100.0 - idle
					if used < 0 {
						used = 0
					}
					if used > 100 {
						used = 100
					}
					return used, true
				}
			}
		}
	}
	return 0, false
}

// parseDarwinLoadAvg parses `sysctl -n vm.loadavg` -> "{ 1.42 1.88 1.71 }".
func parseDarwinLoadAvg(content string) (float64, float64, float64) {
	cleaned := strings.Trim(strings.TrimSpace(content), "{}")
	fields := strings.Fields(cleaned)
	if len(fields) < 3 {
		return 0, 0, 0
	}
	l1, _ := strconv.ParseFloat(fields[0], 64)
	l5, _ := strconv.ParseFloat(fields[1], 64)
	l15, _ := strconv.ParseFloat(fields[2], 64)
	return l1, l5, l15
}
