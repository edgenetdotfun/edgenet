/** The key one client is limited by: the IPv4 address, or the /64 of an IPv6 one (one home or server gets a whole /64). */
export function ipKey(ip) {
  ip = String(ip || '?').trim().toLowerCase().replace(/%.*$/, '');
  if (ip.startsWith('::ffff:') && ip.includes('.')) return ip.slice(7);
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.includes('::') ? ip.split('::') : [ip, null];
  const h = head ? head.split(':') : [], tl = tail ? tail.split(':') : [];
  const full = tail == null ? h : [...h, ...Array(Math.max(0, 8 - h.length - tl.length)).fill('0'), ...tl];
  return `${full.slice(0, 4).map((x) => (parseInt(x, 16) || 0).toString(16)).join(':')}::/64`;
}
