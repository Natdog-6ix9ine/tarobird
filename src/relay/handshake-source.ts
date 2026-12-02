import { isIP } from "node:net";
import { sourceAddress } from "./sources.js";

/** Handshake quota key: an IPv4 address or an IPv6 /64, which one host controls. */
export function handshakeSource(address: string | undefined): string {
  try {
    const value = sourceAddress(address ?? "");
    if (isIP(value) === 4) return value;
    const [head = "", tail = ""] = value.split("::"), left = head ? head.split(":") : [], right = tail ? tail.split(":") : [];
    const groups = value.includes("::") ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] : left;
    return `${groups.slice(0, 4).map(group => parseInt(group, 16).toString(16)).join(":")}::/64`;
  } catch { return "unknown"; }
}
