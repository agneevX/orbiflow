#!/usr/bin/env python3
"""
OrbiFlow Lightweight Router Telemetry Probe
Requires only Python 3 core stdlib (works on Entware python3-light) — zero external packages.

Usage:
  orbi_probe.py [options]

Options:
  -d, --daemonize           Run silently in the background (no console log output unless --log-file is set)
  --pid-file PATH           Write daemon PID to PATH (removed on clean exit)
  --log-level LEVEL         Log verbosity: silent, error, info (default), debug
  -q, --quiet               Disable all log output (same as --log-level silent)
  -v, --verbose             Enable debug logging (same as --log-level debug)
  --log-file PATH           Append timestamped logs to PATH
  -i, --interval SEC        Fast traffic polling interval in seconds (default: 3)
  --sys-interval SEC        Router uptime/load/memory polling interval in seconds (default: 30)
  --ports-interval SEC      Switch/Ethernet port refresh interval in seconds (default: 30)
  --neigh-interval SEC      ARP/DHCP/Wi-Fi neighbor refresh interval in seconds (default: 15)
  --iface NAME              WAN interface name (default: eth0)
  --dhcp-leases PATH        Custom DHCP leases file path (auto-detect if omitted)
  --ws-url URL              Collector WebSocket URL
  --token TOKEN             Shared router agent token
  --probe-id ID             Unique probe identifier
  -h, --help                Show this help text and exit
"""
import base64
try:
    import fcntl
except ImportError:
    fcntl = None
import hashlib
import json
import os
import re
import select
import signal
import socket
import struct
import subprocess
import sys
try:
    import threading
except ImportError:
    threading = None
import time

PROBE_VERSION = "2.4.1"
PROBE_HASH = "f43362dc4d7329bb"
WS_URL = os.environ.get("ORBIFLOW_WS_URL", "ws://192.168.1.10:3000/ws/ingest")
AUTH_TOKEN = os.environ.get("ORBIFLOW_PROBE_TOKEN", "")
WAN_IFACE = os.environ.get("ORBIFLOW_WAN_IFACE", "eth0")
PROBE_ID = os.environ.get("ORBIFLOW_PROBE_ID", "router-wan")
INTERVAL_SEC = float(os.environ.get("ORBIFLOW_INTERVAL", "3"))
SYS_INTERVAL_SEC = float(os.environ.get("ORBIFLOW_SYS_INTERVAL", "30"))
PORTS_INTERVAL_SEC = float(os.environ.get("ORBIFLOW_PORTS_INTERVAL", "30"))
NEIGH_INTERVAL_SEC = float(os.environ.get("ORBIFLOW_NEIGH_INTERVAL", "15"))
DHCP_LEASES_PATH = os.environ.get("ORBIFLOW_DHCP_LEASES", "")

LOG_LEVELS = {"silent": 0, "error": 1, "info": 2, "debug": 3}


class ProbeLogger:
    def __init__(self, level="info", log_file=None):
        self.level = LOG_LEVELS.get(level, 2)
        self.log_file = log_file

    def _emit(self, threshold, tag, msg):
        if self.level < threshold:
            return
        ts = time.strftime("%Y-%m-%d %H:%M:%S")
        line = f"{ts} [orbi-probe] [{tag}] {msg}"
        if self.log_file:
            try:
                with open(self.log_file, "a") as f:
                    f.write(line + "\n")
            except OSError:
                pass
        else:
            try:
                sys.stderr.write(line + "\n")
                sys.stderr.flush()
            except OSError:
                pass

    def error(self, msg):
        self._emit(1, "ERROR", msg)

    def info(self, msg):
        self._emit(2, "INFO", msg)

    def debug(self, msg):
        self._emit(3, "DEBUG", msg)


def print_usage():
    sys.stdout.write(__doc__.strip() + "\n")


def parse_args(argv):
    cfg = {
        "ws_url": WS_URL,
        "token": AUTH_TOKEN,
        "iface": WAN_IFACE,
        "probe_id": PROBE_ID,
        "interval": INTERVAL_SEC,
        "sys_interval": SYS_INTERVAL_SEC,
        "ports_interval": PORTS_INTERVAL_SEC,
        "neigh_interval": NEIGH_INTERVAL_SEC,
        "dhcp_leases": DHCP_LEASES_PATH,
        "daemonize": False,
        "pid_file": None,
        "log_level": None,
        "log_file": None,
    }
    i = 0
    n = len(argv)
    while i < n:
        arg = argv[i]

        def need_val(flag):
            nonlocal i
            if i + 1 >= n:
                sys.stderr.write(f"Missing value for {flag}\n")
                sys.exit(2)
            i += 1
            return argv[i]

        if arg in ("-h", "--help"):
            print_usage()
            sys.exit(0)
        elif arg in ("-d", "--daemonize"):
            cfg["daemonize"] = True
        elif arg in ("-q", "--quiet"):
            cfg["log_level"] = "silent"
        elif arg in ("-v", "--verbose"):
            cfg["log_level"] = "debug"
        elif arg == "--log-level":
            lvl = need_val(arg).lower()
            if lvl not in LOG_LEVELS:
                sys.stderr.write(f"Invalid --log-level: {lvl} (use silent, error, info, debug)\n")
                sys.exit(2)
            cfg["log_level"] = lvl
        elif arg == "--log-file":
            cfg["log_file"] = need_val(arg)
        elif arg == "--pid-file":
            cfg["pid_file"] = need_val(arg)
        elif arg in ("-i", "--interval"):
            cfg["interval"] = max(1.0, float(need_val(arg)))
        elif arg == "--sys-interval":
            cfg["sys_interval"] = max(5.0, float(need_val(arg)))
        elif arg == "--ports-interval":
            cfg["ports_interval"] = max(5.0, float(need_val(arg)))
        elif arg == "--neigh-interval":
            cfg["neigh_interval"] = max(5.0, float(need_val(arg)))
        elif arg == "--iface":
            cfg["iface"] = need_val(arg)
        elif arg == "--dhcp-leases":
            cfg["dhcp_leases"] = need_val(arg).strip()
        elif arg == "--ws-url":
            cfg["ws_url"] = need_val(arg)
        elif arg == "--token":
            cfg["token"] = need_val(arg)
        elif arg == "--probe-id":
            cfg["probe_id"] = need_val(arg)
        else:
            sys.stderr.write(f"Unknown option: {arg} (use --help for usage)\n")
            sys.exit(2)
        i += 1

    # When daemonized with no explicit --log-file, default to silent (no log output)
    if cfg["log_level"] is None:
        if cfg["daemonize"] and not cfg["log_file"]:
            cfg["log_level"] = "silent"
        else:
            cfg["log_level"] = "info"
    return cfg


def _default_lock_path(pid_file):
    if pid_file:
        return f"{pid_file}.lock"
    for d in ("/var/run", "/tmp"):
        if os.path.isdir(d) and os.access(d, os.W_OK):
            return os.path.join(d, "orbi-probe.lock")
    return "/tmp/orbi-probe.lock"


def _is_probe_pid_alive(pid):
    if not isinstance(pid, int) or pid <= 1 or pid == os.getpid():
        return False
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            raw = f.read().decode("utf-8", "ignore")
        if raw and "orbi_probe" not in raw and "python" not in raw:
            return False
    except OSError:
        pass
    return True


def acquire_instance_lock(pid_file=None):
    """Acquire a non-blocking single-instance lock so only one probe runs at a time."""
    lock_path = _default_lock_path(pid_file)
    parent = os.path.dirname(lock_path)
    if parent:
        try:
            os.makedirs(parent, exist_ok=True)
        except OSError:
            pass

    if fcntl is not None:
        fd = None
        try:
            fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o644)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fd, None
        except OSError:
            existing_pid = None
            if fd is not None:
                try:
                    os.lseek(fd, 0, os.SEEK_SET)
                    data = os.read(fd, 64).decode("utf-8", "ignore").strip()
                    if data.isdigit():
                        existing_pid = int(data)
                except OSError:
                    pass
                try:
                    os.close(fd)
                except OSError:
                    pass
            if existing_pid is None and pid_file:
                existing_pid = read_int(pid_file) or None
            return None, existing_pid

    check_path = pid_file or lock_path
    existing_pid = read_int(check_path)
    if _is_probe_pid_alive(existing_pid):
        return None, existing_pid
    return -1, None


def write_instance_pid(lock_fd, pid_file=None):
    pid_bytes = f"{os.getpid()}\n".encode("ascii")
    if isinstance(lock_fd, int) and lock_fd >= 0:
        try:
            os.ftruncate(lock_fd, 0)
            os.lseek(lock_fd, 0, os.SEEK_SET)
            os.write(lock_fd, pid_bytes)
        except OSError:
            pass
    if pid_file:
        try:
            parent = os.path.dirname(pid_file)
            if parent:
                os.makedirs(parent, exist_ok=True)
            with open(pid_file, "wb") as f:
                f.write(pid_bytes)
        except OSError:
            pass


def daemonize_process(pid_file=None, lock_fd=None):
    if not hasattr(os, "fork"):
        write_instance_pid(lock_fd, pid_file)
        return
    pid = os.fork()
    if pid > 0:
        os._exit(0)
    os.setsid()
    pid = os.fork()
    if pid > 0:
        os._exit(0)
    try:
        os.chdir("/")
    except OSError:
        pass
    os.umask(0)
    sys.stdout.flush()
    sys.stderr.flush()
    devnull_fd = os.open(os.devnull, os.O_RDWR)
    for fd in (0, 1, 2):
        if fd == lock_fd:
            continue
        try:
            os.dup2(devnull_fd, fd)
        except OSError:
            pass
    if devnull_fd > 2:
        os.close(devnull_fd)
    write_instance_pid(lock_fd, pid_file)


def read_text(path):
    try:
        with open(path, "r") as f:
            return f.read()
    except OSError:
        return ""


def read_int(path):
    try:
        with open(path, "r") as f:
            return int(f.read().strip())
    except (OSError, ValueError):
        return 0


def find_binary(name):
    for d in ("/usr/sbin", "/sbin", "/usr/bin", "/bin", "/opt/sbin", "/opt/bin"):
        p = f"{d}/{name}"
        if os.path.isfile(p) and os.access(p, os.X_OK):
            return p
    return None


def ensure_conntrack_acct():
    acct_path = "/proc/sys/net/netfilter/nf_conntrack_acct"
    try:
        if read_int(acct_path) == 0:
            with open(acct_path, "w") as f:
                f.write("1\n")
    except OSError:
        pass


def read_proc_net_dev():
    devs = {}
    try:
        with open("/proc/net/dev", "r") as f:
            for line in f:
                if ":" not in line:
                    continue
                name_part, rest = line.split(":", 1)
                fields = rest.split()
                if len(fields) >= 11:
                    devs[name_part.strip()] = (
                        int(fields[0]),
                        int(fields[2]),
                        int(fields[8]),
                        int(fields[10]),
                    )
    except (OSError, ValueError):
        pass
    return devs


def read_iface_counters(iface, dev_map=None):
    # Single-open /proc/net/dev read avoids 4 sysfs opens on every fast tick
    if dev_map is None:
        dev_map = read_proc_net_dev()
    if iface in dev_map:
        rx_b, rx_e, tx_b, tx_e = dev_map[iface]
        return {
            "iface": iface,
            "rxBytes": rx_b,
            "rxErrors": rx_e,
            "txBytes": tx_b,
            "txErrors": tx_e,
        }
    base = f"/sys/class/net/{iface}/statistics"
    return {
        "iface": iface,
        "rxBytes": read_int(f"{base}/rx_bytes"),
        "txBytes": read_int(f"{base}/tx_bytes"),
        "rxErrors": read_int(f"{base}/rx_errors"),
        "txErrors": read_int(f"{base}/tx_errors"),
    }


def read_lan_iface_counters(wan_iface, dev_map=None):
    if dev_map is None:
        dev_map = read_proc_net_dev()
    ifaces = []
    for name, (rx_b, rx_e, tx_b, tx_e) in dev_map.items():
        if name == "lo" or name == wan_iface:
            continue
        is_primary_lan = name in ("eth1", "br0", "br-lan") or name.startswith("lan")
        is_wifi_lan = name.startswith("ath") or name.startswith("wlan")
        if not (is_primary_lan or is_wifi_lan):
            continue
        if not is_primary_lan and rx_b == 0 and tx_b == 0:
            continue
        ifaces.append({
            "iface": name,
            "rxBytes": rx_b,
            "rxErrors": rx_e,
            "txBytes": tx_b,
            "txErrors": tx_e,
        })

    def _sort_key(item):
        n = item["iface"]
        if n == "eth1":
            return (0, n)
        if n in ("br0", "br-lan"):
            return (1, n)
        if n.startswith("lan"):
            return (2, n)
        return (3, n)

    ifaces.sort(key=_sort_key)
    return ifaces[:8]


def read_swconfig_ports(swconfig_bin):
    ports = []
    cpu_ports = set()
    wan_ports = set()
    if not swconfig_bin:
        return ports, cpu_ports, wan_ports
    try:
        out = subprocess.check_output(
            [swconfig_bin, "dev", "switch0", "show"],
            stderr=subprocess.DEVNULL,
            timeout=2,
        ).decode("utf-8", errors="ignore")
    except Exception:
        return ports, cpu_ports, wan_ports

    cur = None
    cur_vlan = None
    vlan_members = {}
    for raw in out.splitlines():
        line = raw.strip()
        if line.startswith("Port ") and line.endswith(":"):
            if cur is not None:
                ports.append(cur)
            cur_vlan = None
            try:
                pnum = int(line.split()[1].rstrip(":"))
            except ValueError:
                pnum = len(ports)
            cur = {
                "id": f"port{pnum}",
                "label": f"LAN {pnum}",
                "role": "lan",
                "linkUp": False,
                "speedMbps": 0,
                "duplex": "unknown",
                "rxBytes": 0,
                "txBytes": 0,
                "rxBps": 0,
                "txBps": 0,
                "_pnum": pnum,
            }
        elif line.startswith("VLAN ") and line.endswith(":"):
            if cur is not None:
                ports.append(cur)
                cur = None
            try:
                cur_vlan = int(line.split()[1].rstrip(":"))
            except ValueError:
                cur_vlan = None
        elif cur_vlan is not None and line.startswith("ports:"):
            members = []
            for tok in line.split(":", 1)[1].split():
                is_tagged = tok.endswith("t")
                num_str = tok.rstrip("tu*")
                if num_str.isdigit():
                    pnum = int(num_str)
                    if is_tagged:
                        cpu_ports.add(pnum)
                    else:
                        members.append(pnum)
            if members:
                vlan_members[cur_vlan] = members
        elif cur is not None and "link:" in line:
            for tok in line.split():
                if tok == "link:up":
                    cur["linkUp"] = True
                elif tok.startswith("speed:"):
                    digits = ""
                    for ch in tok[6:]:
                        if ch.isdigit():
                            digits += ch
                        else:
                            break
                    if digits:
                        cur["speedMbps"] = int(digits)
                elif "full-duplex" in tok:
                    cur["duplex"] = "full"
                elif "half-duplex" in tok:
                    cur["duplex"] = "half"
        elif cur is not None and (line.startswith("RxGoodByte") or line.startswith("RxByte")):
            val = line.split(":", 1)[-1].strip()
            if val.isdigit():
                cur["rxBytes"] = int(val)
        elif cur is not None and (line.startswith("TxByte") or line.startswith("TxGoodByte")):
            val = line.split(":", 1)[-1].strip()
            if val.isdigit():
                cur["txBytes"] = int(val)
    if cur is not None:
        ports.append(cur)

    # Collect all untagged VLAN member ports (physical switch ports assigned to a VLAN)
    all_vlan_untagged = set()
    for members in vlan_members.values():
        for m in members:
            all_vlan_untagged.add(m)

    if len(vlan_members) >= 2:
        single_port_vlans = [m for m in vlan_members.values() if len(m) == 1]
        multi_port_vlans = [m for m in vlan_members.values() if len(m) > 1]
        if single_port_vlans and multi_port_vlans:
            for members in single_port_vlans:
                wan_ports.add(members[0])

    # Always exclude internal CPU/GMAC ports (port 0, tagged VLAN ports, non-VLAN-member ports, and QCA8337 ports >= 5)
    if len(ports) > 1:
        cpu_ports.add(0)
    has_ports_1_to_4 = any(1 <= p.get("_pnum", -1) <= 4 for p in ports)
    filtered = []
    for p in ports:
        pnum = p.get("_pnum", -1)
        if pnum in cpu_ports:
            continue
        if all_vlan_untagged and pnum not in all_vlan_untagged:
            continue
        if has_ports_1_to_4 and pnum >= 5:
            continue
        filtered.append(p)

    # Orbi routers have 4 physical Ethernet ports: 1 WAN + 3 LAN
    lan_candidates = [p for p in filtered if p.get("_pnum", -1) not in wan_ports]
    wan_candidates = [p for p in filtered if p.get("_pnum", -1) in wan_ports]
    if len(lan_candidates) > 3:
        lan_candidates = lan_candidates[:3]

    final_ports = []
    for p in wan_candidates[:1]:
        p["role"] = "wan"
        p["label"] = "WAN"
        p.pop("_pnum", None)
        final_ports.append(p)
    for idx, p in enumerate(lan_candidates, 1):
        p["role"] = "lan"
        p["label"] = f"LAN {idx}"
        p.pop("_pnum", None)
        final_ports.append(p)
    return final_ports, cpu_ports, wan_ports


def read_router_ports(wan_iface, swconfig_bin):
    dev_map = read_proc_net_dev()
    sw_ports, cpu_ports, wan_switch_ports = read_swconfig_ports(swconfig_bin)
    sw_lan_ports = [p for p in sw_ports if p.get("role") != "wan"][:3]
    sw_wan_ports = [p for p in sw_ports if p.get("role") == "wan"]

    ports = []
    seen = set()

    def build_sysfs_port(name, force_wan=False, custom_label=None):
        base = f"/sys/class/net/{name}"
        oper = read_text(f"{base}/operstate").strip().lower()
        speed = read_int(f"{base}/speed")
        if speed < 0:
            speed = 0
        duplex = read_text(f"{base}/duplex").strip().lower()
        if duplex not in ("full", "half"):
            duplex = "unknown"
        rx_b, _, tx_b, _ = dev_map.get(name, (0, 0, 0, 0))
        is_wan = force_wan or name == wan_iface
        return {
            "id": name,
            "label": custom_label or (f"WAN ({name})" if is_wan else name),
            "role": "wan" if is_wan else "lan",
            "linkUp": oper == "up" or speed > 0,
            "speedMbps": speed,
            "duplex": duplex,
            "rxBytes": rx_b,
            "txBytes": tx_b,
            "rxBps": 0,
            "txBps": 0,
        }

    wan_port = build_sysfs_port(wan_iface, force_wan=True)
    if sw_wan_ports:
        sw_wan = sw_wan_ports[0]
        if wan_port["speedMbps"] <= 0 and sw_wan.get("speedMbps", 0) > 0:
            wan_port["speedMbps"] = sw_wan["speedMbps"]
        if wan_port["duplex"] == "unknown" and sw_wan.get("duplex") in ("full", "half"):
            wan_port["duplex"] = sw_wan["duplex"]
        if sw_wan.get("linkUp"):
            wan_port["linkUp"] = True
    ports.append(wan_port)
    seen.add(wan_iface)

    if sw_lan_ports:
        for sp in sw_lan_ports:
            if sp["id"] not in seen:
                ports.append(sp)
                seen.add(sp["id"])
        return ports, cpu_ports, wan_switch_ports, sw_lan_ports

    try:
        names = sorted(os.listdir("/sys/class/net"))
    except OSError:
        names = []

    lan_added = 0
    for name in names:
        if name == "lo" or name in seen:
            continue
        if "." in name or "@" in name or ":" in name:
            continue
        if not (
            name.startswith("eth") or name.startswith("en") or name.startswith("lan") or name.startswith("wan")
        ):
            continue
        if os.path.isdir(f"/sys/class/net/{name}/wireless"):
            continue
        lan_added += 1
        ports.append(build_sysfs_port(name, custom_label=f"LAN {lan_added} ({name})"))
        seen.add(name)
        if lan_added >= 3:
            break

    return ports, cpu_ports, wan_switch_ports, sw_lan_ports


def _ipv4_network_cidr(ip_str, prefix_len):
    try:
        if prefix_len < 8 or prefix_len > 30:
            return None
        packed = socket.inet_aton(ip_str)
        ip_int = struct.unpack("!I", packed)[0]
        mask = (0xFFFFFFFF << (32 - prefix_len)) & 0xFFFFFFFF
        net_int = ip_int & mask
        net_str = socket.inet_ntoa(struct.pack("!I", net_int))
        return f"{net_str}/{prefix_len}"
    except Exception:
        return None


def _mask_int_to_prefix(mask_int):
    bits = 0
    for shift in range(31, -1, -1):
        if (mask_int >> shift) & 1:
            bits += 1
        else:
            break
    expected = (0xFFFFFFFF << (32 - bits)) & 0xFFFFFFFF if bits > 0 else 0
    return bits if mask_int == expected else -1


def read_router_subnets(wan_iface, ip_bin):
    vlan_id_by_iface = {}
    vlan_cfg = read_text("/proc/net/vlan/config")
    for raw in vlan_cfg.splitlines():
        if "|" not in raw:
            continue
        parts = [p.strip() for p in raw.split("|")]
        if len(parts) >= 2 and parts[1].isdigit():
            vlan_id_by_iface[parts[0]] = int(parts[1])

    subnets_by_cidr = {}

    if ip_bin:
        try:
            out = subprocess.check_output(
                [ip_bin, "-4", "-o", "addr", "show"],
                stderr=subprocess.DEVNULL,
                timeout=2,
            ).decode("utf-8", errors="ignore")
            for raw in out.splitlines():
                parts = raw.split()
                if len(parts) < 4:
                    continue
                iface = parts[1].split("@", 1)[0]
                if iface == "lo" or iface == wan_iface:
                    continue
                inet_idx = -1
                for idx, tok in enumerate(parts):
                    if tok == "inet" and idx + 1 < len(parts):
                        inet_idx = idx + 1
                        break
                if inet_idx < 0 or "/" not in parts[inet_idx]:
                    continue
                ip_part, pfx_part = parts[inet_idx].split("/", 1)
                if not pfx_part.isdigit() or not is_private_lan_ip(ip_part):
                    continue
                cidr = _ipv4_network_cidr(ip_part, int(pfx_part))
                if not cidr:
                    continue
                vlan_id = vlan_id_by_iface.get(iface)
                if vlan_id is None and "." in iface:
                    tail = iface.rsplit(".", 1)[-1]
                    if tail.isdigit():
                        vlan_id = int(tail)
                entry = {"cidr": cidr, "iface": iface, "routerIp": ip_part}
                iface_mac = read_text(f"/sys/class/net/{iface}/address").strip().lower()
                if iface_mac and iface_mac.count(":") == 5 and iface_mac != "00:00:00:00:00:00":
                    entry["routerMac"] = iface_mac
                if vlan_id is not None:
                    entry["vlanId"] = vlan_id
                subnets_by_cidr[cidr] = entry
        except Exception:
            pass

    # Also inspect /proc/net/route for statically routed private VLAN subnets
    for raw in read_text("/proc/net/route").splitlines()[1:]:
        parts = raw.split()
        if len(parts) < 8:
            continue
        iface = parts[0]
        if iface == "lo" or iface == wan_iface:
            continue
        dest_ip = _decode_proc_route_hex_ip(parts[1])
        if not dest_ip or not is_private_lan_ip(dest_ip):
            continue
        try:
            mask_host = int(parts[7], 16)
            mask_be = struct.unpack("!I", struct.pack("=I", mask_host))[0]
            pfx = _mask_int_to_prefix(mask_be)
        except Exception:
            continue
        if pfx < 16 or pfx > 30:
            continue
        cidr = _ipv4_network_cidr(dest_ip, pfx)
        if not cidr or cidr in subnets_by_cidr:
            continue
        vlan_id = vlan_id_by_iface.get(iface)
        if vlan_id is None and "." in iface:
            tail = iface.rsplit(".", 1)[-1]
            if tail.isdigit():
                vlan_id = int(tail)
        entry = {"cidr": cidr, "iface": iface}
        if vlan_id is not None:
            entry["vlanId"] = vlan_id
        subnets_by_cidr[cidr] = entry

    return list(subnets_by_cidr.values())


def discover_dnsmasq_files(custom_lease_path=""):
    lease_paths = [
        "/tmp/dhcp.leases",
        "/tmp/udhcpd.leases",
        "/var/run/dnsmasq.leases",
        "/opt/var/lib/misc/dnsmasq.leases",
    ]
    if custom_lease_path:
        custom_clean = custom_lease_path.strip()
        if custom_clean:
            if custom_clean in lease_paths:
                lease_paths.remove(custom_clean)
            lease_paths.insert(0, custom_clean)
    hosts_paths = ["/etc/hosts"]
    static_hosts = {}
    conf_files = [
        "/etc/dnsmasq.conf",
        "/opt/etc/dnsmasq.conf",
        "/tmp/etc/dnsmasq.conf",
    ]
    for conf_dir in ("/etc/dnsmasq.d", "/opt/etc/dnsmasq.d"):
        try:
            for name in sorted(os.listdir(conf_dir)):
                if name.endswith(".conf"):
                    conf_files.append(os.path.join(conf_dir, name))
        except OSError:
            pass

    for cpath in conf_files:
        for raw in read_text(cpath).splitlines():
            line = raw.split("#", 1)[0].strip()
            if not line:
                continue
            if line.startswith("dhcp-leasefile="):
                lp = line.split("=", 1)[1].strip()
                if lp and lp not in lease_paths:
                    lease_paths.insert(0, lp)
            elif line.startswith("addn-hosts="):
                hp = line.split("=", 1)[1].strip()
                if hp and hp not in hosts_paths:
                    hosts_paths.append(hp)
            elif line.startswith("dhcp-host="):
                tokens = [t.strip() for t in line.split("=", 1)[1].split(",") if t.strip()]
                ip_val = None
                host_val = None
                for tok in tokens:
                    if tok.count(".") == 3 and all(p.isdigit() for p in tok.split(".")):
                        ip_val = tok
                    elif (
                        ":" not in tok
                        and not tok.startswith("set:")
                        and not tok.startswith("tag:")
                        and not tok.startswith("id:")
                        and tok not in ("infinite", "ignore")
                        and not tok[0].isdigit()
                    ):
                        host_val = tok
                if ip_val and host_val:
                    static_hosts[ip_val] = host_val
    return lease_paths, hosts_paths, static_hosts


class LeaseCache:
    def __init__(self, custom_lease_path=""):
        self.custom_lease_path = custom_lease_path
        self.lease_paths = []
        self.hosts_paths = []
        self.static_hosts = {}
        self.last_discover = 0.0
        self.last_sig = None
        self.leases = {}
        self.active_clients = {}

    def _file_sig(self, paths):
        sig = []
        for p in paths:
            try:
                st = os.stat(p)
                sig.append((p, st.st_mtime_ns, st.st_size))
            except OSError:
                pass
        return tuple(sig)

    def read(self, now_ts):
        if now_ts - self.last_discover >= 300.0 or not self.lease_paths:
            self.lease_paths, self.hosts_paths, self.static_hosts = discover_dnsmasq_files(
                self.custom_lease_path
            )
            self.last_discover = now_ts
            self.last_sig = None

        sig = self._file_sig(self.hosts_paths + self.lease_paths)
        if sig == self.last_sig and self.last_sig is not None:
            return self.leases, self.active_clients

        leases = {}
        active_clients = {}
        now_epoch = int(now_ts)
        for hpath in self.hosts_paths:
            for line in read_text(hpath).splitlines():
                clean = line.split("#", 1)[0].strip()
                parts = clean.split()
                if len(parts) >= 2 and parts[0].count(".") == 3 and not parts[0].startswith("127."):
                    leases[parts[0]] = parts[1]
        leases.update(self.static_hosts)
        for path in self.lease_paths:
            content = read_text(path)
            if not content:
                continue
            for line in content.splitlines():
                clean = line.split("#", 1)[0].strip()
                if not clean:
                    continue
                parts = clean.split()
                if len(parts) >= 4 and parts[2].count(".") == 3:
                    expiry_str, mac_str, ip, host = parts[0], parts[1], parts[2], parts[3]
                    if host != "*" and host != ip:
                        leases[ip] = host
                    try:
                        expiry = int(expiry_str)
                    except ValueError:
                        expiry = 0
                    if (expiry == 0 or expiry > now_epoch) and mac_str.count(":") == 5:
                        active_clients[ip] = {
                            "ip": ip,
                            "mac": mac_str.lower(),
                            "device": "br0",
                            "hostname": "" if host in ("*", ip) else host,
                        }
                elif len(parts) >= 2 and parts[0].count(".") == 3 and not parts[0].startswith("127."):
                    leases[parts[0]] = parts[1]
        self.leases = leases
        self.active_clients = active_clients
        self.last_sig = sig
        return leases, active_clients


def is_private_lan_ip(ip):
    if not ip or ip.startswith("127.") or ip.startswith("169.254."):
        return False
    if ip.startswith("10.") or ip.startswith("192.168."):
        return True
    if ip.startswith("172."):
        parts = ip.split(".")
        if len(parts) == 4 and parts[1].isdigit():
            second = int(parts[1])
            return 16 <= second <= 31
    return False


def _decode_proc_route_hex_ip(hex_str):
    h = hex_str.strip()
    if len(h) != 8 or h == "00000000":
        return ""
    try:
        val = int(h, 16)
    except ValueError:
        return ""
    try:
        return socket.inet_ntoa(struct.pack("=I", val))
    except Exception:
        return ""


def read_wan_ping(ping_bin, targets=()):
    if not ping_bin or not targets:
        return None, None
    for target in targets:
        if not target:
            continue
        try:
            out = subprocess.check_output(
                [ping_bin, "-c", "1", "-W", "2", target],
                stderr=subprocess.DEVNULL,
                timeout=3,
            ).decode("utf-8", errors="ignore")
            for raw in out.splitlines():
                low = raw.lower()
                marker = "time=" if "time=" in low else ("time<" if "time<" in low else None)
                if not marker:
                    continue
                after = low.split(marker, 1)[1].strip()
                num = ""
                for ch in after:
                    if ch.isdigit() or ch == ".":
                        num += ch
                    else:
                        break
                if num:
                    val = float(num)
                    if 0.0 <= val <= 10000.0:
                        if marker == "time<" and val <= 1.0:
                            return 0.5, target
                        if val < 1.0:
                            return min(0.99, round(val, 2)), target
                        return int(round(val)), target
        except Exception:
            continue
    return None, None


def read_wan_details(wan_iface, ip_bin, ifconfig_bin, nvram_bin, ping_bin=None):
    wan_ip = ""
    wan_gw = ""
    dns_servers = []

    if ip_bin:
        try:
            out = subprocess.check_output(
                [ip_bin, "-4", "addr", "show", "dev", wan_iface],
                stderr=subprocess.DEVNULL,
                timeout=2,
            ).decode("utf-8", errors="ignore")
            for raw in out.splitlines():
                line = raw.strip()
                if line.startswith("inet "):
                    tok = line.split()[1].split("/")[0]
                    if tok.count(".") == 3:
                        wan_ip = tok
                        break
        except Exception:
            pass
    if not wan_ip and ifconfig_bin:
        try:
            out = subprocess.check_output(
                [ifconfig_bin, wan_iface],
                stderr=subprocess.DEVNULL,
                timeout=2,
            ).decode("utf-8", errors="ignore")
            for raw in out.splitlines():
                if "inet addr:" in raw:
                    wan_ip = raw.split("inet addr:", 1)[1].split()[0].strip()
                    break
                if "inet " in raw:
                    parts = raw.strip().split()
                    if len(parts) >= 2 and parts[0] == "inet" and parts[1].count(".") == 3:
                        wan_ip = parts[1]
                        break
        except Exception:
            pass
    if not wan_ip and nvram_bin:
        try:
            cand = subprocess.check_output(
                [nvram_bin, "get", "wan_ipaddr"],
                stderr=subprocess.DEVNULL,
                timeout=2,
            ).decode("utf-8", errors="ignore").strip()
            if cand.count(".") == 3 and cand != "0.0.0.0":
                wan_ip = cand
        except Exception:
            pass

    for raw in read_text("/proc/net/route").splitlines()[1:]:
        parts = raw.split()
        if len(parts) >= 3 and parts[1] == "00000000":
            gw = _decode_proc_route_hex_ip(parts[2])
            if gw and gw != "0.0.0.0":
                wan_gw = gw
                if parts[0] == wan_iface:
                    break

    seen_dns = set()
    for rpath in ("/tmp/resolv.conf.auto", "/tmp/resolv.conf", "/etc/resolv.conf"):
        for raw in read_text(rpath).splitlines():
            clean = raw.split("#", 1)[0].strip()
            if clean.startswith("nameserver "):
                ns = clean.split()[1].strip()
                if ns and ns != "127.0.0.1" and ns != "::1" and ns not in seen_dns:
                    seen_dns.add(ns)
                    dns_servers.append(ns)
        if dns_servers:
            break

    base = f"/sys/class/net/{wan_iface}"
    speed = read_int(f"{base}/speed")
    if speed < 0:
        speed = 0
    duplex = read_text(f"{base}/duplex").strip().lower()
    if duplex not in ("full", "half"):
        duplex = "unknown"
    mtu = read_int(f"{base}/mtu")
    state = read_text(f"{base}/operstate").strip().lower() or ("up" if speed > 0 or wan_ip else "unknown")
    mac = read_text(f"{base}/address").strip().lower()
    conn_type = "PPPoE" if wan_iface.startswith("ppp") else "DHCP"
    if nvram_bin:
        try:
            proto = subprocess.check_output(
                [nvram_bin, "get", "wan_proto"],
                stderr=subprocess.DEVNULL,
                timeout=1,
            ).decode("utf-8", errors="ignore").strip().lower()
            if proto:
                conn_type = proto.upper()
        except Exception:
            pass

    res = {
        "iface": wan_iface,
        "dns": dns_servers[:4],
        "linkSpeedMbps": speed,
        "duplex": duplex,
        "state": state,
        "connectionType": conn_type,
    }
    if wan_ip:
        res["ip"] = wan_ip
    if wan_gw:
        res["gateway"] = wan_gw
    if mtu > 0:
        res["mtu"] = mtu
    if mac and mac.count(":") == 5:
        res["mac"] = mac
    ping_ms, ping_target = read_wan_ping(ping_bin, (wan_ip,)) if wan_ip else (None, None)
    if ping_ms is not None:
        res["pingMs"] = ping_ms
        if ping_target:
            res["pingTarget"] = ping_target
    return res


def _parse_satinfo_speed_mbps(val):
    if val is None:
        return None
    if isinstance(val, (int, float)):
        if val <= 0:
            return None
        scaled = (val / 1000.0) if val >= 100000 else float(val)
        return int(round(scaled)) if 0 < scaled <= 20000 else None
    s = str(val).strip()
    if not s:
        return None
    # 1. Prefer explicit bitrate units first so band labels like "5G 866Mbps" never match "5G" as 5 Gbps
    m = re.search(r"(\d+(?:\.\d+)?)\s*(gbps|gb/s|gbit/s|mbps|mb/s|mbit/s|kbps|kb/s|kbit/s)\b", s, re.I)
    if not m:
        m = re.search(r"(\d+(?:\.\d+)?)\s*([mk])\b", s, re.I) or re.match(r"^(\d+(?:\.\d+)?)\s*(g)$", s, re.I)
    num_val = None
    if m:
        try:
            n = float(m.group(1))
            u = m.group(2).lower()
            if n > 0:
                if u.startswith("g"):
                    num_val = n * 1000.0
                elif u.startswith("k"):
                    num_val = n / 1000.0
                else:
                    num_val = n
        except ValueError:
            num_val = None
    else:
        m2 = re.search(r"(\d+(?:\.\d+)?)", s)
        if m2:
            try:
                n = float(m2.group(1))
                if n > 0:
                    num_val = (n / 1000.0) if n >= 100000 else n
            except ValueError:
                num_val = None
    if num_val is not None and 0 < num_val <= 20000:
        return int(round(num_val))
    return None


def _normalize_satinfo_item(rec):
    if not isinstance(rec, dict):
        return None
    norm_rec = {}
    for k, v in rec.items():
        norm_rec[k] = v
        if isinstance(k, str):
            nk = k.strip().lower().replace(" ", "_").replace("-", "_")
            if nk not in norm_rec:
                norm_rec[nk] = v
    raw_mac = (
        norm_rec.get("mac")
        or norm_rec.get("mac_address")
        or norm_rec.get("mac_addr")
        or norm_rec.get("macaddress")
        or norm_rec.get("al_mac")
        or norm_rec.get("bridge_mac")
        or norm_rec.get("backhaul_mac")
        or ""
    )
    raw_ip = (
        norm_rec.get("ip")
        or norm_rec.get("ip_address")
        or norm_rec.get("ip_addr")
        or norm_rec.get("ipaddress")
        or norm_rec.get("host")
        or ""
    )
    raw_name = (
        norm_rec.get("name")
        or norm_rec.get("device_name")
        or norm_rec.get("devicename")
        or norm_rec.get("hostname")
        or ""
    )
    raw_model = (
        norm_rec.get("model")
        or norm_rec.get("model_name")
        or norm_rec.get("modelname")
        or ""
    )
    bh_raw = (
        norm_rec.get("backhaul_type")
        or norm_rec.get("backhaul_conntype")
        or norm_rec.get("backhaul_conn_type")
        or norm_rec.get("backhaultype")
        or norm_rec.get("conn_type")
        or norm_rec.get("connection_type")
        or norm_rec.get("link_type")
        or norm_rec.get("type")
        or norm_rec.get("backhaul")
        or ""
    )
    bh_str = str(bh_raw).strip().lower()
    if any(tok in bh_str for tok in ("wired", "eth", "cable", "lan")):
        bh_type = "ethernet"
    elif any(tok in bh_str for tok in ("wifi", "wi-fi", "wireless", "5g", "2.4g", "6g", "ath", "wlan", "radio")):
        bh_type = "wifi"
    elif norm_rec.get("rssi") is not None or norm_rec.get("signal") is not None:
        bh_type = "wifi"
    else:
        return None

    entry = {"backhaulType": bh_type}
    if isinstance(raw_mac, str) and raw_mac.strip().count(":") == 5:
        entry["mac"] = raw_mac.strip().lower()
    if isinstance(raw_ip, str) and raw_ip.strip().count(".") == 3:
        entry["ip"] = raw_ip.strip()
    if isinstance(raw_name, str) and raw_name.strip():
        entry["name"] = raw_name.strip()
    if isinstance(raw_model, str) and raw_model.strip():
        entry["model"] = raw_model.strip()
    if not ("mac" in entry or "ip" in entry or "name" in entry):
        return None

    tx_rate = _parse_satinfo_speed_mbps(norm_rec.get("tx_rate") or norm_rec.get("backhaul_tx_rate"))
    rx_rate = _parse_satinfo_speed_mbps(norm_rec.get("rx_rate") or norm_rec.get("backhaul_rx_rate"))
    if tx_rate and tx_rate > 0:
        entry["backhaulTxMbps"] = tx_rate
    if rx_rate and rx_rate > 0:
        entry["backhaulRxMbps"] = rx_rate

    best_speed = max(tx_rate or 0, rx_rate or 0)
    if best_speed <= 0:
        for key in (
            "link_rate",
            "linkrate",
            "backhaul_link_rate",
            "backhaul_speed",
            "speed",
            "rate",
        ):
            cand = _parse_satinfo_speed_mbps(norm_rec.get(key))
            if cand and cand > best_speed:
                best_speed = cand
    if best_speed <= 0:
        for key in ("phyrate", "phy_rate"):
            cand = _parse_satinfo_speed_mbps(norm_rec.get(key))
            if cand and cand > best_speed:
                best_speed = cand
    if best_speed > 0:
        entry["backhaulSpeedMbps"] = best_speed

    if bh_type == "wifi":
        for key in ("rssi", "signal", "signal_dbm", "backhaul_rssi"):
            val = norm_rec.get(key)
            if val is not None:
                s = str(val).strip()
                num_s = ""
                for idx_c, ch in enumerate(s):
                    if ch.isdigit() or (ch == "-" and idx_c == 0):
                        num_s += ch
                    elif num_s:
                        break
                if num_s and num_s != "-":
                    try:
                        sig = int(num_s)
                        entry["signalDbm"] = (-95 + sig) if (0 < sig < 100) else sig
                        break
                    except ValueError:
                        pass
    status_val = (
        norm_rec.get("backhaul_status")
        or norm_rec.get("backhaulstatus")
        or norm_rec.get("link_status")
        or norm_rec.get("status")
    )
    if isinstance(status_val, str) and status_val.strip():
        entry["backhaulStatus"] = status_val.strip()
    if bh_str and any(b in bh_str for b in ("2.4", "5g", "6g")):
        entry["band"] = str(bh_raw).strip()
    bh_mac = norm_rec.get("backhaul_mac") or norm_rec.get("bridge_mac")
    if isinstance(bh_mac, str) and bh_mac.strip().count(":") == 5:
        entry["_matchMacs"] = [bh_mac.strip().lower()]
    return entry


def _read_backhaul_sta_rates(wifi_ifaces, wifi_tool, wifi_meta):
    rates_by_mac = {}
    if not wifi_ifaces or not wifi_tool:
        return rates_by_mac
    tool_kind, tool_bin = wifi_tool
    meta_map = wifi_meta or {}
    bh_ifaces = [w for w in wifi_ifaces if meta_map.get(w, {}).get("is_backhaul")]
    for wif in bh_ifaces:
        if tool_kind == "wlanconfig":
            try:
                out = subprocess.check_output(
                    [tool_bin, wif, "list", "sta"],
                    stderr=subprocess.DEVNULL,
                    timeout=2,
                ).decode("utf-8", errors="ignore")
                tx_idx, rx_idx = 3, 4
                for raw in out.splitlines():
                    parts = raw.split()
                    if not parts:
                        continue
                    if parts[0].upper() == "ADDR":
                        upper_cols = [c.upper() for c in parts]
                        if "TXRATE" in upper_cols:
                            tx_idx = upper_cols.index("TXRATE")
                        if "RXRATE" in upper_cols:
                            rx_idx = upper_cols.index("RXRATE")
                        continue
                    if len(parts) >= 5 and parts[0].count(":") == 5:
                        mac = parts[0].lower()
                        tx_m = _parse_satinfo_speed_mbps(parts[tx_idx]) if tx_idx < len(parts) else None
                        rx_m = _parse_satinfo_speed_mbps(parts[rx_idx]) if rx_idx < len(parts) else None
                        if tx_m or rx_m:
                            rates_by_mac[mac] = {"rx": rx_m or 0, "tx": tx_m or 0}
            except Exception:
                pass
        elif tool_kind == "iw":
            try:
                out = subprocess.check_output(
                    [tool_bin, "dev", wif, "station", "dump"],
                    stderr=subprocess.DEVNULL,
                    timeout=2,
                ).decode("utf-8", errors="ignore")
                cur_mac = None
                for raw in out.splitlines():
                    line = raw.strip()
                    if line.startswith("Station "):
                        parts = line.split()
                        cur_mac = parts[1].lower() if len(parts) >= 2 and parts[1].count(":") == 5 else None
                    elif cur_mac and line.startswith("tx bitrate:"):
                        cand = _parse_satinfo_speed_mbps(line.split(":", 1)[1].strip())
                        if cand:
                            entry = rates_by_mac.setdefault(cur_mac, {"rx": 0, "tx": 0})
                            entry["tx"] = cand
                    elif cur_mac and line.startswith("rx bitrate:"):
                        cand = _parse_satinfo_speed_mbps(line.split(":", 1)[1].strip())
                        if cand:
                            entry = rates_by_mac.setdefault(cur_mac, {"rx": 0, "tx": 0})
                            entry["rx"] = cand
            except Exception:
                pass
    return rates_by_mac


def read_satelliteinfo_wifi(satinfo_bin, wifi_ifaces=None, wifi_tool=None, wifi_meta=None):
    if not satinfo_bin:
        return []
    try:
        out = subprocess.check_output(
            [satinfo_bin, "wifi"],
            stderr=subprocess.DEVNULL,
            timeout=3,
        ).decode("utf-8", errors="ignore").strip()
    except Exception:
        return []
    if not out:
        return []

    res = []
    start_idx = -1
    for idx_c, ch in enumerate(out):
        if ch in "[{":
            start_idx = idx_c
            break
    if start_idx >= 0:
        try:
            parsed = json.loads(out[start_idx:])
            if isinstance(parsed, list):
                items = parsed
            elif isinstance(parsed, dict):
                items = parsed.get("satellites") or parsed.get("data") or [parsed]
            else:
                items = []
            for item in items:
                norm = _normalize_satinfo_item(item)
                if norm:
                    res.append(norm)
        except Exception:
            res = []

    if not res:
        cur = {}
        for raw in out.splitlines():
            line = raw.strip()
            if not line:
                norm = _normalize_satinfo_item(cur)
                if norm:
                    res.append(norm)
                cur = {}
                continue
            sep = ":" if ":" in line else ("=" if "=" in line else None)
            if sep:
                k, v = line.split(sep, 1)
                key = k.strip().lower().replace(" ", "_").replace("-", "_")
                val = v.strip().strip('"').strip("'").rstrip(",")
                if key in ("mac", "ip") and key in cur:
                    norm = _normalize_satinfo_item(cur)
                    if norm:
                        res.append(norm)
                    cur = {}
                cur[key] = val
        norm = _normalize_satinfo_item(cur)
        if norm:
            res.append(norm)

    # Prefer live negotiated RX/TX rates from the router's backhaul AP radio over satelliteinfo's static/max rate
    wifi_sats = [s for s in res if s.get("backhaulType") == "wifi"]
    if wifi_sats and wifi_ifaces and wifi_tool:
        sta_rates = _read_backhaul_sta_rates(wifi_ifaces, wifi_tool, wifi_meta)
        if sta_rates:
            for s in wifi_sats:
                cand_macs = []
                if s.get("mac"):
                    cand_macs.append(s["mac"])
                cand_macs.extend(s.get("_matchMacs") or [])
                matched_rates = None
                for cm in cand_macs:
                    if cm in sta_rates:
                        matched_rates = sta_rates[cm]
                        break
                if matched_rates is None and len(wifi_sats) == 1 and len(sta_rates) == 1:
                    matched_rates = next(iter(sta_rates.values()))
                if matched_rates:
                    rx_m = matched_rates.get("rx", 0)
                    tx_m = matched_rates.get("tx", 0)
                    best_sta = max(rx_m, tx_m)
                    if best_sta > 0:
                        s["backhaulSpeedMbps"] = best_sta
                        if rx_m > 0:
                            s["backhaulRxMbps"] = rx_m
                        if tx_m > 0:
                            s["backhaulTxMbps"] = tx_m

    for s in res:
        s.pop("_matchMacs", None)
    return res


def read_arp_table(leases, active_dhcp_clients=None, wan_iface=None, wan_details=None):
    entries_by_ip = {}
    excluded_ips = set()
    if wan_details:
        if wan_details.get("ip"):
            excluded_ips.add(wan_details["ip"])
        if wan_details.get("gateway"):
            excluded_ips.add(wan_details["gateway"])

    content = read_text("/proc/net/arp")
    for line in content.splitlines()[1:]:
        parts = line.split()
        if len(parts) >= 6:
            ip, _, flags, mac, _, dev = parts[:6]
            if flags == "0x0" or mac == "00:00:00:00:00:00":
                continue
            if wan_iface and dev == wan_iface:
                continue
            if ip in excluded_ips or not is_private_lan_ip(ip):
                continue
            entries_by_ip[ip] = {
                "ip": ip,
                "mac": mac.lower(),
                "device": dev,
                "hostname": leases.get(ip, ""),
            }
    if active_dhcp_clients:
        for ip, info in active_dhcp_clients.items():
            if ip not in entries_by_ip and ip not in excluded_ips and is_private_lan_ip(ip):
                entries_by_ip[ip] = {
                    "ip": ip,
                    "mac": info["mac"],
                    "device": info.get("device", "br0"),
                    "hostname": leases.get(ip, info.get("hostname", "")),
                }
    return list(entries_by_ip.values())


def discover_wifi_ifaces():
    try:
        ifaces = sorted(os.listdir("/sys/class/net"))
    except OSError:
        return []
    return [
        n for n in ifaces
        if os.path.isdir(f"/sys/class/net/{n}/wireless") or n.startswith("ath") or n.startswith("wlan")
    ]


def _channel_to_band(chan):
    if 1 <= chan <= 14:
        return "2.4 GHz"
    if 32 <= chan <= 177:
        return "5 GHz"
    if chan > 177:
        return "6 GHz"
    return None


def _freq_to_band(freq_ghz):
    if 2.3 <= freq_ghz <= 2.6:
        return "2.4 GHz"
    if 4.9 <= freq_ghz < 5.925:
        return "5 GHz"
    if freq_ghz >= 5.925:
        return "6 GHz"
    return None


def read_wifi_iface_meta(wifi_ifaces, iwconfig_bin, iw_bin):
    meta = {}
    for wif in wifi_ifaces:
        meta[wif] = {"mode": "", "essid": "", "band": None, "is_backhaul": False}
    if iwconfig_bin and wifi_ifaces:
        try:
            out = subprocess.check_output(
                [iwconfig_bin],
                stderr=subprocess.DEVNULL,
                timeout=2,
            ).decode("utf-8", errors="ignore")
            cur_if = None
            for raw in out.splitlines():
                if not raw.strip():
                    cur_if = None
                    continue
                if not raw[0].isspace():
                    tok = raw.split()[0]
                    cur_if = tok if tok in meta else None
                if not cur_if:
                    continue
                low = raw.lower()
                if "essid:" in low:
                    idx = low.find("essid:")
                    val = raw[idx + 6:].strip()
                    if val.startswith('"'):
                        end_q = val.find('"', 1)
                        essid = val[1:end_q] if end_q > 0 else val.strip('"')
                    else:
                        essid = val.split()[0] if val else ""
                    meta[cur_if]["essid"] = essid
                if "mode:" in low:
                    idx = low.find("mode:")
                    mode_tok = low[idx + 5:].split()[0].strip()
                    meta[cur_if]["mode"] = mode_tok
                if "frequency:" in low:
                    idx = low.find("frequency:")
                    freq_tok = low[idx + 10:].split()[0].strip()
                    try:
                        band = _freq_to_band(float(freq_tok))
                        if band:
                            meta[cur_if]["band"] = band
                    except ValueError:
                        pass
        except Exception:
            pass
    elif iw_bin and wifi_ifaces:
        try:
            out = subprocess.check_output(
                [iw_bin, "dev"],
                stderr=subprocess.DEVNULL,
                timeout=2,
            ).decode("utf-8", errors="ignore")
            cur_if = None
            for raw in out.splitlines():
                line = raw.strip()
                if line.startswith("Interface "):
                    cand = line.split()[1]
                    cur_if = cand if cand in meta else None
                elif cur_if:
                    if line.startswith("type "):
                        meta[cur_if]["mode"] = line.split()[1].lower()
                    elif line.startswith("ssid "):
                        meta[cur_if]["essid"] = line[5:].strip()
                    elif line.startswith("channel "):
                        parts = line.split()
                        if len(parts) >= 2 and parts[1].isdigit():
                            meta[cur_if]["band"] = _channel_to_band(int(parts[1]))
        except Exception:
            pass

    for wif, info in meta.items():
        mode = (info["mode"] or "").lower()
        essid = (info["essid"] or "").strip()
        essid_low = essid.lower()
        if mode in ("managed", "repeater", "monitor", "mesh", "wds"):
            info["is_backhaul"] = True
        elif essid_low in ("off/any", ""):
            if mode and mode not in ("master", "ap"):
                info["is_backhaul"] = True
        elif any(tok in essid_low for tok in ("backhaul", "orbi_bh", "bh_", "_bh", "mesh_bh", "__orbi")):
            info["is_backhaul"] = True
    return meta


def read_router_wifi_clients(wifi_ifaces, wifi_tool, wifi_meta=None, satellite_macs=None):
    if not wifi_ifaces or not wifi_tool:
        return []
    tool_kind, tool_bin = wifi_tool
    sat_macs = satellite_macs or set()
    meta_map = wifi_meta or {}
    clients = {}
    for wif in wifi_ifaces:
        info = meta_map.get(wif, {})
        if info.get("is_backhaul"):
            continue
        iface_band = info.get("band")
        if tool_kind == "wlanconfig":
            try:
                out = subprocess.check_output(
                    [tool_bin, wif, "list", "sta"],
                    stderr=subprocess.DEVNULL,
                    timeout=2,
                ).decode("utf-8", errors="ignore")
                chan_idx = 2
                tx_idx = 3
                rx_idx = 4
                rssi_idx = 5
                for raw in out.splitlines():
                    parts = raw.split()
                    if not parts:
                        continue
                    if parts[0].upper() == "ADDR":
                        upper_cols = [c.upper() for c in parts]
                        if "CHAN" in upper_cols:
                            chan_idx = upper_cols.index("CHAN")
                        if "TXRATE" in upper_cols:
                            tx_idx = upper_cols.index("TXRATE")
                        if "RXRATE" in upper_cols:
                            rx_idx = upper_cols.index("RXRATE")
                        if "RSSI" in upper_cols:
                            rssi_idx = upper_cols.index("RSSI")
                        continue
                    if len(parts) >= 6 and parts[0].count(":") == 5:
                        mac = parts[0].lower()
                        if mac in sat_macs:
                            continue
                        tx_tok = parts[tx_idx].rstrip("Mm") if tx_idx < len(parts) else "0"
                        rx_tok = parts[rx_idx].rstrip("Mm") if rx_idx < len(parts) else "0"
                        tx_m = int(tx_tok) if tx_tok.isdigit() else 0
                        rx_m = int(rx_tok) if rx_tok.isdigit() else 0
                        if tx_m == 0 and rx_m == 0:
                            continue
                        rssi_tok = parts[rssi_idx] if rssi_idx < len(parts) else "0"
                        rssi = int(rssi_tok) if rssi_tok.lstrip("-").isdigit() else 0
                        chan_tok = parts[chan_idx] if chan_idx < len(parts) else ""
                        chan_band = _channel_to_band(int(chan_tok)) if chan_tok.isdigit() else None
                        band = iface_band or chan_band
                        entry = {
                            "mac": mac,
                            "connectionType": "wifi",
                            "portOrRadio": band or wif,
                            "linkSpeedMbps": max(tx_m, rx_m),
                            "wifiTxMbps": tx_m,
                            "wifiRxMbps": rx_m,
                            "signalDbm": (-95 + rssi) if rssi > 0 else rssi,
                            "rxBytes": 0,
                            "txBytes": 0,
                            "rxBps": 0,
                            "txBps": 0,
                        }
                        if band:
                            entry["wifiBand"] = band
                        clients[mac] = entry
            except Exception:
                pass
        elif tool_kind == "iw":
            try:
                out = subprocess.check_output(
                    [tool_bin, "dev", wif, "station", "dump"],
                    stderr=subprocess.DEVNULL,
                    timeout=2,
                ).decode("utf-8", errors="ignore")
                cur = None
                for raw in out.splitlines():
                    line = raw.strip()
                    if line.startswith("Station "):
                        parts = line.split()
                        if len(parts) >= 2 and parts[1].count(":") == 5:
                            mac = parts[1].lower()
                            if mac in sat_macs:
                                cur = None
                                continue
                            cur = {
                                "mac": mac,
                                "connectionType": "wifi",
                                "portOrRadio": iface_band or wif,
                                "linkSpeedMbps": 0,
                                "wifiTxMbps": 0,
                                "wifiRxMbps": 0,
                                "rxBytes": 0,
                                "txBytes": 0,
                                "rxBps": 0,
                                "txBps": 0,
                            }
                            if iface_band:
                                cur["wifiBand"] = iface_band
                            clients[mac] = cur
                    elif cur is not None:
                        if line.startswith("rx bytes:"):
                            val = line.split(":", 1)[1].strip()
                            if val.isdigit():
                                cur["rxBytes"] = int(val)
                        elif line.startswith("tx bytes:"):
                            val = line.split(":", 1)[1].strip()
                            if val.isdigit():
                                cur["txBytes"] = int(val)
                        elif line.startswith("signal:"):
                            tok = line.split(":", 1)[1].strip().split()[0]
                            if tok.lstrip("-").isdigit():
                                cur["signalDbm"] = int(tok)
                        elif line.startswith("tx bitrate:"):
                            tok = line.split(":", 1)[1].strip().split()[0]
                            try:
                                v = int(round(float(tok)))
                                cur["wifiTxMbps"] = v
                                cur["linkSpeedMbps"] = max(cur["linkSpeedMbps"], v)
                            except ValueError:
                                pass
                        elif line.startswith("rx bitrate:"):
                            tok = line.split(":", 1)[1].strip().split()[0]
                            try:
                                v = int(round(float(tok)))
                                cur["wifiRxMbps"] = v
                                cur["linkSpeedMbps"] = max(cur["linkSpeedMbps"], v)
                            except ValueError:
                                pass
            except Exception:
                pass
    return [
        c for c in clients.values()
        if c.get("wifiTxMbps", 0) > 0 or c.get("wifiRxMbps", 0) > 0 or c.get("rxBytes", 0) > 0 or c.get("txBytes", 0) > 0
    ]


def read_router_wired_clients(swconfig_bin, brctl_bin, cpu_ports, wan_switch_ports, sw_lan_ports, wifi_ifaces, satellite_macs=None):
    sat_macs = satellite_macs or set()
    port_label_by_id = {p["id"]: p["label"] for p in (sw_lan_ports or [])}
    wired_by_mac = {}

    if swconfig_bin:
        try:
            out = subprocess.check_output(
                [swconfig_bin, "dev", "switch0", "get", "dump_arl"],
                stderr=subprocess.DEVNULL,
                timeout=2,
            ).decode("utf-8", errors="ignore")
            port_macs = {}
            for raw in out.splitlines():
                line = raw.strip()
                if not line:
                    continue
                mac_found = None
                pnum_found = None
                tokens = line.replace(",", " ").split()
                for idx_t, tok in enumerate(tokens):
                    clean_t = tok.strip("[]()")
                    if clean_t.count(":") == 5 and len(clean_t) == 17:
                        mac_found = clean_t.lower()
                    elif clean_t.upper().startswith("0X") and idx_t > 0 and "PORT" in tokens[idx_t - 1].upper():
                        try:
                            mask = int(clean_t, 16)
                            bits = [b for b in range(10) if mask & (1 << b)]
                            if len(bits) == 1:
                                pnum_found = bits[0]
                        except ValueError:
                            pass
                    elif clean_t.isdigit() and idx_t > 0 and tokens[idx_t - 1].rstrip(":").lower() == "port":
                        pnum_found = int(clean_t)
                if mac_found and pnum_found is not None:
                    if pnum_found in cpu_ports or pnum_found in wan_switch_ports:
                        continue
                    port_macs.setdefault(pnum_found, set()).add(mac_found)

            for pnum, macs in port_macs.items():
                if any(m in sat_macs for m in macs):
                    continue
                label = port_label_by_id.get(f"port{pnum}", f"LAN {pnum}")
                for mac in macs:
                    wired_by_mac[mac] = {
                        "mac": mac,
                        "connectionType": "ethernet",
                        "portOrRadio": label,
                        "linkSpeedMbps": 0,
                        "rxBytes": 0,
                        "txBytes": 0,
                        "rxBps": 0,
                        "txBps": 0,
                    }
        except Exception:
            pass

    if not wired_by_mac and brctl_bin:
        try:
            wifi_set = set(wifi_ifaces or [])
            port_no_to_if = {}
            brif_dir = "/sys/class/net/br0/brif"
            if os.path.isdir(brif_dir):
                for ifname in os.listdir(brif_dir):
                    pno_txt = read_text(f"{brif_dir}/{ifname}/port_no").strip()
                    if pno_txt:
                        try:
                            pno = int(pno_txt, 16) if pno_txt.startswith("0x") else int(pno_txt)
                            port_no_to_if[pno] = ifname
                        except ValueError:
                            pass
            out = subprocess.check_output(
                [brctl_bin, "showmacs", "br0"],
                stderr=subprocess.DEVNULL,
                timeout=2,
            ).decode("utf-8", errors="ignore")
            br_port_macs = {}
            for raw in out.splitlines()[1:]:
                parts = raw.split()
                if len(parts) >= 4 and parts[0].isdigit() and parts[1].count(":") == 5:
                    if parts[2].lower() == "yes":
                        continue
                    pno = int(parts[0])
                    ifname = port_no_to_if.get(pno, "")
                    if (
                        not ifname
                        or ifname in wifi_set
                        or ifname.startswith(("ath", "wlan", "wl", "ra", "wifi", "wds"))
                        or os.path.isdir(f"/sys/class/net/{ifname}/wireless")
                    ):
                        continue
                    br_port_macs.setdefault(pno, set()).add(parts[1].lower())
            for pno, macs in br_port_macs.items():
                if any(m in sat_macs for m in macs):
                    continue
                for mac in macs:
                    wired_by_mac[mac] = {
                        "mac": mac,
                        "connectionType": "ethernet",
                        "portOrRadio": "Ethernet",
                        "linkSpeedMbps": 0,
                        "rxBytes": 0,
                        "txBytes": 0,
                        "rxBps": 0,
                        "txBps": 0,
                    }
        except Exception:
            pass

    return list(wired_by_mac.values())


def merge_router_clients(wifi_clients, wired_clients):
    by_mac = {}
    for wc in wired_clients:
        by_mac[wc["mac"]] = wc
    for wf in wifi_clients:
        mac = wf["mac"]
        existing = by_mac.get(mac)
        if existing and existing.get("portOrRadio", "").startswith("LAN "):
            continue
        by_mac[mac] = wf
    return list(by_mac.values())


def detect_conntrack_path():
    for path in ("/proc/net/nf_conntrack", "/proc/net/ip_conntrack"):
        if os.path.exists(path):
            return path
    return None


def _parse_conntrack_summary(line):
    proto = ""
    src_ip = ""
    dst_ip = ""
    sport = ""
    dport = ""
    total_bytes = 0
    seen_bytes = 0
    parts = line.split()
    for tok in parts:
        if not proto and tok in ("tcp", "udp", "icmp", "icmpv6"):
            proto = tok
        elif tok.startswith("src="):
            if not src_ip:
                src_ip = tok[4:]
        elif tok.startswith("dst="):
            if not dst_ip:
                dst_ip = tok[4:]
        elif tok.startswith("sport="):
            if not sport:
                sport = tok[6:]
        elif tok.startswith("dport="):
            if not dport:
                dport = tok[6:]
        elif tok.startswith("bytes="):
            try:
                total_bytes += int(tok[6:])
                seen_bytes += 1
                if seen_bytes >= 2:
                    break
            except ValueError:
                pass
    if not src_ip or not dst_ip or total_bytes <= 0:
        return None
    key = (proto, src_ip, sport, dst_ip, dport)
    is_lan = is_private_lan_ip(src_ip) and is_private_lan_ip(dst_ip)
    return key, total_bytes, is_lan


def read_conntrack_lines(ct_path, prev_bytes=None, limit=500):
    if not ct_path:
        return [], {}, 0
    wan_cap = max(100, limit - 100)
    lan_cap = 100
    prev_map = prev_bytes if isinstance(prev_bytes, dict) else {}
    next_bytes = {}
    wan_entries = []
    lan_entries = []
    total_raw_lines = 0
    try:
        with open(ct_path, "r") as f:
            for line in f:
                if line.strip():
                    total_raw_lines += 1
                if "bytes=" not in line:
                    continue
                if (
                    "SYN_SENT" in line
                    or "SYN_RECV" in line
                    or "[UNREPLIED]" in line
                    or "src=127.0.0.1 " in line
                ):
                    continue
                is_closing = (
                    "TIME_WAIT" in line
                    or "CLOSE_WAIT" in line
                    or "FIN_WAIT" in line
                    or "CLOSE " in line
                )
                stripped = line.strip()
                parsed = _parse_conntrack_summary(stripped)
                if parsed is None:
                    continue
                key, total_bytes, is_lan = parsed
                next_bytes[key] = total_bytes
                prev_total = prev_map.get(key)
                if prev_total is not None and total_bytes >= prev_total:
                    delta = total_bytes - prev_total
                    is_new = 0
                else:
                    delta = 0
                    is_new = 1 if (prev_total is None and total_bytes >= 1024) else 0
                # Drop lingering idle closing sockets, but preserve short-lived burst flows that
                # transferred data during this tick before transitioning to FIN_WAIT/TIME_WAIT
                if is_closing:
                    if delta <= 0 and not (prev_total is None and total_bytes >= 4096):
                        continue
                rank = (1 if delta > 0 else 0, delta, is_new, total_bytes)
                if is_lan:
                    lan_entries.append((rank, stripped))
                else:
                    wan_entries.append((rank, stripped))
    except OSError:
        pass
    if len(wan_entries) > wan_cap:
        wan_entries.sort(key=lambda item: item[0], reverse=True)
        wan_entries = wan_entries[:wan_cap]
    if len(lan_entries) > lan_cap:
        lan_entries.sort(key=lambda item: item[0], reverse=True)
        lan_entries = lan_entries[:lan_cap]
    lines = [item[1] for item in lan_entries] + [item[1] for item in wan_entries]
    return lines, next_bytes, total_raw_lines


def read_conntrack_count(fallback_total=0):
    """Reads the live kernel nf_conntrack table occupancy (same source as Netdata)."""
    for path in (
        "/proc/sys/net/netfilter/nf_conntrack_count",
        "/proc/sys/net/ipv4/netfilter/ip_conntrack_count",
    ):
        try:
            with open(path, "r") as f:
                val = int(f.read().strip())
                if val >= 0:
                    return val
        except (OSError, ValueError):
            pass
    return fallback_total


def read_conntrack_max():
    for path in (
        "/proc/sys/net/netfilter/nf_conntrack_max",
        "/proc/sys/net/ipv4/netfilter/ip_conntrack_max",
    ):
        try:
            with open(path, "r") as f:
                val = int(f.read().strip())
                if val > 0:
                    return val
        except (OSError, ValueError):
            pass
    return 32768


def read_static_host_info():
    u = os.uname()
    return {
        "hostname": socket.gethostname(),
        "kernel": u.release,
        "arch": u.machine,
        "conntrackMax": read_conntrack_max(),
    }


def read_system_metrics(ct_count, static_info):
    uptime_raw = read_text("/proc/uptime").split()
    uptime_sec = int(float(uptime_raw[0])) if uptime_raw else 0
    load_raw = read_text("/proc/loadavg").split()
    load_1m = float(load_raw[0]) if load_raw else 0.0
    total_kb = avail_kb = 0
    try:
        with open("/proc/meminfo", "r") as f:
            for line in f:
                if line.startswith("MemTotal:"):
                    total_kb = int(line.split()[1])
                elif line.startswith("MemAvailable:"):
                    avail_kb = int(line.split()[1])
                    if total_kb:
                        break
                elif line.startswith("MemFree:") and avail_kb == 0:
                    avail_kb = int(line.split()[1])
    except (OSError, ValueError):
        pass
    mem_pct = round(((total_kb - avail_kb) / total_kb) * 100, 1) if total_kb else 0.0
    return {
        "hostname": static_info["hostname"],
        "kernel": static_info["kernel"],
        "arch": static_info["arch"],
        "uptimeSec": uptime_sec,
        "load1m": load_1m,
        "memUsedPct": mem_pct,
        "conntrackCount": ct_count,
        "conntrackMax": read_conntrack_max() or static_info["conntrackMax"],
    }


def parse_ws_url(url):
    scheme = "ws"
    rest = url.strip()
    if "://" in rest:
        scheme, rest = rest.split("://", 1)
    scheme = scheme.lower()
    if "/" in rest:
        netloc, path_part = rest.split("/", 1)
        path = "/" + path_part
    else:
        netloc = rest
        path = "/"
    if "@" in netloc:
        netloc = netloc.rsplit("@", 1)[1]
    default_port = 443 if scheme == "wss" else 80
    if netloc.startswith("[") and "]" in netloc:
        end_bracket = netloc.find("]")
        host = netloc[1:end_bracket]
        port_part = netloc[end_bracket + 1:]
        port = int(port_part[1:]) if port_part.startswith(":") and port_part[1:] else default_port
    elif ":" in netloc:
        host, port_str = netloc.rsplit(":", 1)
        port = int(port_str) if port_str else default_port
    else:
        host = netloc
        port = default_port
    return scheme, host, port, path


def create_tcp_connection(host, port, timeout=8):
    # Pass ASCII bytes so Entware python3-light never loads missing encodings.idna
    host_bytes = host.encode("ascii") if isinstance(host, str) else host
    last_err = None
    for af, socktype, proto, _, sa in socket.getaddrinfo(
        host_bytes, port, 0, socket.SOCK_STREAM
    ):
        sock = None
        try:
            sock = socket.socket(af, socktype, proto)
            sock.settimeout(timeout)
            addr = (sa[0].encode("ascii") if isinstance(sa[0], str) else sa[0],) + sa[1:]
            sock.connect(addr)
            return sock
        except OSError as exc:
            last_err = exc
            if sock is not None:
                sock.close()
    if last_err is not None:
        raise last_err
    raise OSError(f"Unable to resolve host: {host}")


def fast_ws_mask(payload, mask):
    length = len(payload)
    if length == 0:
        return b""
    repeated = (mask * ((length + 3) // 4))[:length]
    return (int.from_bytes(payload, "big") ^ int.from_bytes(repeated, "big")).to_bytes(
        length, "big"
    )


MAX_INCOMING_FRAME_BYTES = 512 * 1024


class MiniWebSocket:
    def __init__(self, url, token):
        scheme, host, port, path = parse_ws_url(url)
        self.host = host
        self.port = port
        self.path = path
        self.use_tls = scheme == "wss"
        self.token = token
        self.sock = None
        self._rx_buf = bytearray()

    def connect(self):
        self._rx_buf = bytearray()
        raw = create_tcp_connection(self.host, self.port, timeout=8)
        if self.use_tls:
            import ssl
            ctx = ssl.create_default_context()
            raw = ctx.wrap_socket(raw, server_hostname=self.host)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        host_header = f"[{self.host}]:{self.port}" if ":" in self.host else f"{self.host}:{self.port}"
        req = (
            f"GET {self.path} HTTP/1.1\r\n"
            f"Host: {host_header}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n"
            f"X-Probe-Token: {self.token}\r\n\r\n"
        )
        raw.sendall(req.encode("utf-8"))
        hdr_buf = bytearray()
        while b"\r\n\r\n" not in hdr_buf:
            chunk = raw.recv(4096)
            if not chunk:
                break
            hdr_buf.extend(chunk)
            if len(hdr_buf) > 16384:
                break
        if b"\r\n\r\n" in hdr_buf:
            hdr_bytes, extra = hdr_buf.split(b"\r\n\r\n", 1)
            self._rx_buf.extend(extra)
        else:
            hdr_bytes = bytes(hdr_buf)
        resp = hdr_bytes.decode("utf-8", errors="ignore")
        if "101 Switching Protocols" not in resp:
            raw.close()
            first_line = resp.splitlines()[0] if resp.splitlines() else "empty response"
            raise ConnectionError(f"WebSocket handshake failed: {first_line}")
        self.sock = raw

    def _send_frame(self, opcode, payload=b""):
        mask = os.urandom(4)
        length = len(payload)
        first = 0x80 | (opcode & 0x0F)
        if length < 126:
            header = struct.pack("!BB4s", first, 0x80 | length, mask)
        elif length < 65536:
            header = struct.pack("!BBH4s", first, 0x80 | 126, length, mask)
        else:
            header = struct.pack("!BBQ4s", first, 0x80 | 127, length, mask)
        self.sock.sendall(header + fast_ws_mask(payload, mask))

    def send_json(self, obj):
        payload = json.dumps(obj, separators=(",", ":")).encode("utf-8")
        self._send_frame(0x1, payload)

    def _has_buffered_or_readable(self, timeout=0.0):
        if self.sock is None:
            return False
        if len(self._rx_buf) > 0:
            return True
        pending_fn = getattr(self.sock, "pending", None)
        if callable(pending_fn):
            try:
                if pending_fn() > 0:
                    return True
            except OSError:
                pass
        try:
            r, _, _ = select.select([self.sock], [], [], max(0.0, timeout))
            return bool(r)
        except (OSError, ValueError):
            return False

    def _recv_exact(self, n, timeout=5.0):
        deadline = time.monotonic() + timeout
        while len(self._rx_buf) < n:
            if self.sock is None:
                raise ConnectionError("WebSocket is not connected")
            pending = 0
            pending_fn = getattr(self.sock, "pending", None)
            if callable(pending_fn):
                try:
                    pending = pending_fn()
                except OSError:
                    pending = 0
            if pending <= 0:
                rem = deadline - time.monotonic()
                if rem <= 0:
                    raise TimeoutError("WebSocket frame read timeout")
                r, _, _ = select.select([self.sock], [], [], rem)
                if not r:
                    raise TimeoutError("WebSocket frame read timeout")
            want = min(65536, max(4096, n - len(self._rx_buf)))
            chunk = self.sock.recv(want)
            if not chunk:
                raise ConnectionError("WebSocket closed by server")
            self._rx_buf.extend(chunk)
        out = bytes(self._rx_buf[:n])
        del self._rx_buf[:n]
        return out

    def _read_one_frame(self, timeout=5.0):
        hdr = self._recv_exact(2, timeout=timeout)
        b0, b1 = hdr[0], hdr[1]
        fin = bool(b0 & 0x80)
        opcode = b0 & 0x0F
        masked = bool(b1 & 0x80)
        length = b1 & 0x7F
        if length == 126:
            length = struct.unpack("!H", self._recv_exact(2, timeout=timeout))[0]
        elif length == 127:
            length = struct.unpack("!Q", self._recv_exact(8, timeout=timeout))[0]
        if length > MAX_INCOMING_FRAME_BYTES:
            self.close()
            raise ConnectionError(f"Incoming WebSocket frame too large: {length} bytes")
        mask_key = self._recv_exact(4, timeout=timeout) if masked else None
        payload = self._recv_exact(length, timeout=timeout) if length > 0 else b""
        if masked and mask_key:
            payload = fast_ws_mask(payload, mask_key)
        return fin, opcode, payload

    def poll_messages(self, timeout=0.0):
        messages = []
        if not self._has_buffered_or_readable(timeout):
            return messages
        frag_chunks = []
        in_text_frag = False
        while True:
            fin, opcode, payload = self._read_one_frame(timeout=5.0)
            if opcode == 0x8:
                try:
                    self._send_frame(0x8, b"")
                except OSError:
                    pass
                self.close()
                raise ConnectionError("Server closed WebSocket")
            elif opcode == 0x9:
                try:
                    self._send_frame(0xA, payload[:125])
                except OSError:
                    pass
            elif opcode == 0xA:
                pass
            elif opcode == 0x1:
                if fin:
                    try:
                        parsed = json.loads(payload.decode("utf-8"))
                        if isinstance(parsed, dict):
                            messages.append(parsed)
                    except (UnicodeDecodeError, ValueError):
                        pass
                else:
                    frag_chunks = [payload]
                    in_text_frag = True
            elif opcode == 0x0 and in_text_frag:
                frag_chunks.append(payload)
                if sum(len(c) for c in frag_chunks) > MAX_INCOMING_FRAME_BYTES:
                    self.close()
                    raise ConnectionError("Fragmented WebSocket message too large")
                if fin:
                    joined = b"".join(frag_chunks)
                    frag_chunks = []
                    in_text_frag = False
                    try:
                        parsed = json.loads(joined.decode("utf-8"))
                        if isinstance(parsed, dict):
                            messages.append(parsed)
                    except (UnicodeDecodeError, ValueError):
                        pass
            if not in_text_frag and not self._has_buffered_or_readable(0.0):
                break
        return messages

    def close(self):
        if self.sock:
            try:
                self.sock.close()
            except OSError:
                pass
            self.sock = None
        self._rx_buf = bytearray()


def apply_self_update(msg, cfg, logger, ws, lock_fd):
    """Verify SHA-256 + Python syntax, atomically replace this script, and re-exec in-place."""
    target_version = str(msg.get("version") or "")
    target_hash = str(msg.get("hash") or "")
    expected_sha = str(msg.get("sha256") or "").strip().lower()
    script_text = msg.get("script")

    def send_error(err_text):
        logger.error(f"Self-update rejected: {err_text}")
        try:
            ws.send_json({
                "type": "probe:update-ack",
                "probeId": cfg["probe_id"],
                "status": "error",
                "version": target_version,
                "hash": target_hash,
                "error": str(err_text)[:240],
            })
        except Exception:
            pass

    if not isinstance(script_text, str):
        send_error("Missing script payload")
        return False
    script_bytes = script_text.encode("utf-8")
    if len(script_bytes) < 1024 or len(script_bytes) > MAX_INCOMING_FRAME_BYTES:
        send_error(f"Invalid script size ({len(script_bytes)} bytes)")
        return False
    if len(expected_sha) != 64 or any(c not in "0123456789abcdef" for c in expected_sha):
        send_error("Invalid SHA-256 digest format")
        return False
    actual_sha = hashlib.sha256(script_bytes).hexdigest()
    if actual_sha != expected_sha:
        send_error("SHA-256 checksum mismatch")
        return False
    try:
        compile(script_text, "<orbi_probe_update>", "exec")
    except SyntaxError as exc:
        send_error(f"Syntax validation failed: {exc}")
        return False

    target_path = os.path.realpath(__file__)
    if not os.path.isfile(target_path):
        send_error("Running script path is not a regular file")
        return False

    tmp_path = f"{target_path}.update.{os.getpid()}.tmp"
    try:
        with open(tmp_path, "wb") as f:
            f.write(script_bytes)
            f.flush()
            try:
                os.fsync(f.fileno())
            except OSError:
                pass
        try:
            os.chmod(tmp_path, 0o755)
        except OSError:
            pass
        os.replace(tmp_path, target_path)
    except Exception as exc:
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except OSError:
            pass
        send_error(f"Failed writing update to disk: {exc}")
        return False

    logger.info(f"Applied router script update v{target_version or '?'} ({target_hash[:8]}); restarting in-place")
    try:
        ws.send_json({
            "type": "probe:update-ack",
            "probeId": cfg["probe_id"],
            "status": "restarting",
            "version": target_version,
            "hash": target_hash,
        })
    except Exception:
        pass
    ws.close()
    if isinstance(lock_fd, int) and lock_fd >= 0:
        try:
            os.close(lock_fd)
        except OSError:
            pass

    reexec_args = [a for a in sys.argv[1:] if a not in ("-d", "--daemonize")]
    if (
        cfg.get("daemonize")
        and not cfg.get("log_file")
        and "--log-level" not in reexec_args
        and "-q" not in reexec_args
        and "--quiet" not in reexec_args
    ):
        reexec_args.append("--quiet")

    try:
        os.execv(sys.executable, [sys.executable, target_path] + reexec_args)
    except Exception as exc:
        logger.error(f"Failed to re-exec updated probe: {exc}")
        return False
    return True


def main():
    cfg = parse_args(sys.argv[1:])
    logger = ProbeLogger(level=cfg["log_level"], log_file=cfg["log_file"])

    lock_fd, existing_pid = acquire_instance_lock(cfg["pid_file"])
    if lock_fd is None:
        pid_note = f" (PID {existing_pid})" if existing_pid else ""
        logger.info(f"Another orbi_probe instance is already running{pid_note}; exiting.")
        sys.exit(0)

    if cfg["daemonize"]:
        daemonize_process(cfg["pid_file"], lock_fd)
    else:
        write_instance_pid(lock_fd, cfg["pid_file"])

    running = True

    def handle_stop(_signum, _frame):
        nonlocal running
        running = False

    signal.signal(signal.SIGTERM, handle_stop)
    signal.signal(signal.SIGINT, handle_stop)

    ensure_conntrack_acct()
    static_info = read_static_host_info()
    ct_path = detect_conntrack_path()
    swconfig_bin = find_binary("swconfig")
    brctl_bin = find_binary("brctl")
    wlanconfig_bin = find_binary("wlanconfig")
    iwconfig_bin = find_binary("iwconfig")
    iw_bin = find_binary("iw")
    ip_bin = find_binary("ip")
    ifconfig_bin = find_binary("ifconfig")
    nvram_bin = find_binary("nvram")
    ping_bin = find_binary("ping")
    satinfo_bin = "/usr/sbin/satelliteinfo" if (os.path.isfile("/usr/sbin/satelliteinfo") and os.access("/usr/sbin/satelliteinfo", os.X_OK)) else find_binary("satelliteinfo")
    wifi_tool = ("wlanconfig", wlanconfig_bin) if wlanconfig_bin else (("iw", iw_bin) if iw_bin else None)
    wifi_ifaces = discover_wifi_ifaces()
    wifi_meta = read_wifi_iface_meta(wifi_ifaces, iwconfig_bin, iw_bin)
    lease_cache = LeaseCache(cfg["dhcp_leases"])

    ws = MiniWebSocket(cfg["ws_url"], cfg["token"])
    shared_state = {
        "arp": [],
        "router_clients": [],
        "wan_details": None,
        "satellite_info": [],
        "router_subnets": [],
        "ports_payload": None,
        "ports_seq": 0,
    }
    state_lock = threading.Lock() if threading is not None else None
    last_sent_ports_seq = 0
    last_sys_refresh = 0.0

    def slow_refresh_worker():
        nonlocal wifi_ifaces, wifi_meta
        cpu_ports = set()
        wan_switch_ports = set()
        sw_lan_ports = []
        wan_details_local = None
        satellite_info_local = []
        last_neigh_refresh = 0.0
        last_ports_refresh = 0.0
        last_wifi_iface_scan = time.monotonic()

        while running:
            try:
                mono_now = time.monotonic()
                if mono_now - last_wifi_iface_scan >= 60.0:
                    wifi_ifaces = discover_wifi_ifaces()
                    wifi_meta = read_wifi_iface_meta(wifi_ifaces, iwconfig_bin, iw_bin)
                    last_wifi_iface_scan = mono_now

                if last_ports_refresh == 0.0 or mono_now - last_ports_refresh >= cfg["ports_interval"]:
                    wan_details_local = read_wan_details(cfg["iface"], ip_bin, ifconfig_bin, nvram_bin, ping_bin)
                    satellite_info_local = read_satelliteinfo_wifi(
                        satinfo_bin, wifi_ifaces, wifi_tool, wifi_meta
                    )
                    router_subnets_local = read_router_subnets(cfg["iface"], ip_bin)
                    ports_local, cpu_ports, wan_switch_ports, sw_lan_ports = read_router_ports(
                        cfg["iface"], swconfig_bin
                    )
                    if state_lock is not None:
                        with state_lock:
                            shared_state["wan_details"] = wan_details_local
                            shared_state["satellite_info"] = satellite_info_local
                            shared_state["router_subnets"] = router_subnets_local
                            shared_state["ports_payload"] = ports_local
                            shared_state["ports_seq"] += 1
                    else:
                        shared_state["wan_details"] = wan_details_local
                        shared_state["satellite_info"] = satellite_info_local
                        shared_state["router_subnets"] = router_subnets_local
                        shared_state["ports_payload"] = ports_local
                        shared_state["ports_seq"] += 1
                    last_ports_refresh = time.monotonic()

                if last_neigh_refresh == 0.0 or mono_now - last_neigh_refresh >= cfg["neigh_interval"]:
                    leases, active_dhcp = lease_cache.read(time.time())
                    arp_local = read_arp_table(leases, active_dhcp, cfg["iface"], wan_details_local)
                    sat_macs = {s["mac"].lower() for s in satellite_info_local if s.get("mac")}
                    wifi_clients = read_router_wifi_clients(wifi_ifaces, wifi_tool, wifi_meta, sat_macs)
                    wired_clients = read_router_wired_clients(
                        swconfig_bin, brctl_bin, cpu_ports, wan_switch_ports, sw_lan_ports, wifi_ifaces, sat_macs
                    )
                    router_clients_local = merge_router_clients(wifi_clients, wired_clients)
                    if state_lock is not None:
                        with state_lock:
                            shared_state["arp"] = arp_local
                            shared_state["router_clients"] = router_clients_local
                    else:
                        shared_state["arp"] = arp_local
                        shared_state["router_clients"] = router_clients_local
                    last_neigh_refresh = time.monotonic()
                    logger.debug(
                        f"Refreshed {len(arp_local)} ARP/DHCP devices, {len(wifi_clients)} Wi-Fi, {len(wired_clients)} wired"
                    )
            except Exception as exc:
                logger.debug(f"Background neighbor/port refresh error: {exc}")
            time.sleep(1.0)

    if threading is not None:
        bg_thread = threading.Thread(target=slow_refresh_worker, daemon=True)
        bg_thread.start()

    logger.info(
        f"Starting probe={cfg['probe_id']} iface={cfg['iface']} "
        f"interval={cfg['interval']}s ports_interval={cfg['ports_interval']}s "
        f"sys_interval={cfg['sys_interval']}s target={cfg['ws_url']}"
    )

    prev_ct_bytes = {}
    next_tick_at = time.monotonic()
    try:
        while running:
            try:
                if ws.sock is None:
                    ws.connect()
                    ws.send_json({
                        "type": "probe:hello",
                        "probeId": cfg["probe_id"],
                        "iface": cfg["iface"],
                        "scriptVersion": PROBE_VERSION,
                        "scriptHash": PROBE_HASH,
                        "selfUpdateSupported": True,
                        "scriptPath": os.path.realpath(__file__),
                        "wsUrl": cfg["ws_url"],
                        "intervalSec": cfg["interval"],
                        "dhcpLeasesPath": cfg["dhcp_leases"],
                    })
                    logger.info(f"Connected to {cfg['ws_url']} (v{PROBE_VERSION})")
                    next_tick_at = time.monotonic()

                mono_now = time.monotonic()
                if state_lock is not None:
                    with state_lock:
                        arp_snap = shared_state["arp"]
                        clients_snap = shared_state["router_clients"]
                        ports_seq = shared_state["ports_seq"]
                        ports_snap = shared_state["ports_payload"] if ports_seq != last_sent_ports_seq else None
                        subnets_snap = shared_state["router_subnets"]
                        wan_snap = shared_state["wan_details"]
                        sat_snap = shared_state["satellite_info"]
                else:
                    arp_snap = shared_state["arp"]
                    clients_snap = shared_state["router_clients"]
                    ports_seq = shared_state["ports_seq"]
                    ports_snap = shared_state["ports_payload"] if ports_seq != last_sent_ports_seq else None
                    subnets_snap = shared_state["router_subnets"]
                    wan_snap = shared_state["wan_details"]
                    sat_snap = shared_state["satellite_info"]

                # Sample byte counters & conntrack directly on the fixed-rate cadence
                dev_map = read_proc_net_dev()
                sample_ts_ms = int(time.time() * 1000)
                conntrack_lines, prev_ct_bytes, total_ct_lines = read_conntrack_lines(ct_path, prev_ct_bytes)
                kernel_ct_count = read_conntrack_count(total_ct_lines)
                data = {
                    "probeId": cfg["probe_id"],
                    "timestamp": sample_ts_ms,
                    "source": "live",
                    "iface": read_iface_counters(cfg["iface"], dev_map),
                    "lanIfaces": read_lan_iface_counters(cfg["iface"], dev_map),
                    "routerClients": clients_snap,
                    "arp": arp_snap,
                    "flows": [],
                    "conntrackCount": kernel_ct_count,
                    "rawConntrackLines": conntrack_lines,
                }

                if ports_snap is not None:
                    data["ports"] = ports_snap
                    if subnets_snap:
                        data["subnets"] = subnets_snap
                    if wan_snap:
                        data["wan"] = wan_snap
                    if sat_snap:
                        data["satelliteInfo"] = sat_snap
                    last_sent_ports_seq = ports_seq

                if last_sys_refresh == 0.0 or mono_now - last_sys_refresh >= cfg["sys_interval"]:
                    data["system"] = read_system_metrics(kernel_ct_count, static_info)
                    last_sys_refresh = mono_now
                    logger.debug(
                        f"System metrics: load={data['system']['load1m']} mem={data['system']['memUsedPct']}% ct={kernel_ct_count}"
                    )

                ws.send_json({"type": "probe:snapshot", "data": data})
                logger.debug(f"Sent snapshot: flows={len(conntrack_lines)}/{kernel_ct_count}")

                # Fixed-rate monotonic schedule keeps tick cadence rock-steady while listening for server commands
                next_tick_at += cfg["interval"]
                now_mono = time.monotonic()
                if next_tick_at < now_mono:
                    next_tick_at = now_mono + cfg["interval"]
                sleep_for = max(0.25, next_tick_at - now_mono)
                wait_until = time.monotonic() + sleep_for
                while running:
                    remaining = wait_until - time.monotonic()
                    if remaining <= 0:
                        break
                    for incoming_msg in ws.poll_messages(timeout=min(0.5, remaining)):
                        if incoming_msg.get("type") == "probe:update":
                            apply_self_update(incoming_msg, cfg, logger, ws, lock_fd)
            except Exception as exc:
                logger.error(f"Reconnecting after error: {exc}")
                ws.close()
                time.sleep(3)
                next_tick_at = time.monotonic()
    finally:
        ws.close()
        if cfg["pid_file"]:
            try:
                if read_int(cfg["pid_file"]) == os.getpid():
                    os.remove(cfg["pid_file"])
            except OSError:
                pass
        if isinstance(lock_fd, int) and lock_fd >= 0:
            try:
                os.close(lock_fd)
            except OSError:
                pass
        logger.info("Probe stopped")


if __name__ == "__main__":
    main()
