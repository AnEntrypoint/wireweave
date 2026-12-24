import dgram from 'node:dgram';
import http from 'node:http';
import { randomBytes, randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';

const PCP_VERSION = 2;
const PCP_MAP = 1;
const PCP_MAP_BYTES = 60;
const UDP_PROTOCOL = 17;
const NATPMP_ADDRESS = 0;
const NATPMP_MAP_UDP = 1;
const REPLY_BIT = 128;
const FIRST_RETRY_MS = 250;
const SSDP_MAX_BYTES = 4096;
const DESCRIPTION_MAX_BYTES = 65536;
const SOAP_MAX_BYTES = 16384;
const SOAP_CONFLICT = 718;
const PORT_ATTEMPTS = 3;
const SEARCH_TARGETS = ['urn:schemas-upnp-org:device:InternetGatewayDevice:1', 'urn:schemas-upnp-org:device:InternetGatewayDevice:2'];
const WAN_SERVICE = /^urn:schemas-upnp-org:service:WAN(?:IP|PPP)Connection:[12]$/;

const octets = (ip) => ip.split('.').map(Number);

const isPrivate = (ip) => {
  if (typeof ip !== 'string' || !isIPv4(ip)) return false;
  const [a, b] = octets(ip);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
};

const isPublic = (ip) => {
  if (typeof ip !== 'string' || !isIPv4(ip) || isPrivate(ip)) return false;
  const [a, b, c] = octets(ip);
  return !(a === 0 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 192 && b === 0 && c === 0));
};

const isPort = (port) => Number.isInteger(port) && port > 0 && port <= 65535;

const mappedV4 = (ip) => Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 255, ...octets(ip)]);

const readMappedV4 = (bytes) => (bytes.subarray(0, 12).equals(mappedV4('0.0.0.0').subarray(0, 12)) ? [...bytes.subarray(12)].join('.') : null);

const routeGateway = async () => {
  try {
    const rows = (await readFile('/proc/net/route', 'utf8')).split('\n').slice(1).map((line) => line.trim().split(/\s+/));
    const [best] = rows
      .filter((r) => r[1] === '00000000' && r[7] === '00000000' && (parseInt(r[3], 16) & 2) && /^[0-9A-Fa-f]{8}$/.test(r[2]))
      .sort((a, b) => Number(a[6]) - Number(b[6]));
    if (!best) return null;
    const ip = [6, 4, 2, 0].map((i) => parseInt(best[2].slice(i, i + 2), 16)).join('.');
    return isPrivate(ip) ? ip : null;
  } catch {
    return null;
  }
};

const udpExchange = ({ source, host, port, packets, parse, timeoutMs, signal }) => new Promise((resolve) => {
  if (signal?.aborted) return resolve(null);
  let socket;
  let deadline;
  let retry;
  let done = false;
  const finish = (value) => {
    if (done) return;
    done = true;
    clearTimeout(deadline);
    clearTimeout(retry);
    signal?.removeEventListener('abort', onAbort);
    try { socket?.close(); } catch {}
    resolve(value);
  };
  const onAbort = () => finish(null);
  const send = (delay) => {
    if (done) return;
    for (const packet of packets) socket.send(packet, port, host, (error) => { if (error) finish(null); });
    retry = setTimeout(send, delay, delay * 2);
  };
  try {
    signal?.addEventListener('abort', onAbort);
    deadline = setTimeout(finish, timeoutMs, null);
    socket = dgram.createSocket('udp4');
    socket.on('error', () => finish(null));
    socket.on('message', (message, from) => {
      try {
        const value = parse(message, from);
        if (value !== undefined) finish(value);
      } catch {
        finish(null);
      }
    });
    socket.bind({ address: source, port: 0 }, () => {
      if (done) return;
      try {
        const first = octets(host)[0];
        if (first >= 224 && first <= 239) socket.setMulticastInterface(source);
        send(FIRST_RETRY_MS);
      } catch {
        finish(null);
      }
    });
  } catch {
    finish(null);
  }
});

const httpExchange = ({ url, source, method = 'GET', headers = {}, body, maxBytes, timeoutMs, signal }) => new Promise((resolve) => {
  if (signal?.aborted) return resolve(null);
  let request;
  let deadline;
  let done = false;
  const finish = (value) => {
    if (done) return;
    done = true;
    clearTimeout(deadline);
    signal?.removeEventListener('abort', onAbort);
    request?.destroy();
    resolve(value);
  };
  const onAbort = () => finish(null);
  try {
    signal?.addEventListener('abort', onAbort);
    deadline = setTimeout(finish, timeoutMs, null);
    request = http.request(url, { method, headers, localAddress: source, agent: false }, (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) return finish(null);
        chunks.push(chunk);
      });
      response.on('end', () => finish({ status: response.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', () => finish(null));
      response.on('aborted', () => finish(null));
    });
    request.on('error', () => finish(null));
    request.end(body);
  } catch {
    finish(null);
  }
});

const routerUrl = (value, base, gateway) => {
  try {
    const url = new URL(value, base);
    return url.protocol === 'http:' && url.hostname === gateway && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
};

const xmlText = (xml, tag) => new RegExp('<' + tag + '(?:\\s[^<>]{0,256})?>([^<]{0,2048})<').exec(xml)?.[1].trim() ?? null;

const findService = (xml, location, gateway) => {
  const base = routerUrl(xmlText(xml, 'URLBase') || location.href, location, gateway);
  if (!base) return null;
  for (const block of xml.split('</service>')) {
    const type = xmlText(block, 'serviceType');
    const control = xmlText(block, 'controlURL');
    if (!type || !control || !WAN_SERVICE.test(type)) continue;
    const url = routerUrl(control.replaceAll('&amp;', '&'), base, gateway);
    if (url) return { type, url };
  }
  return null;
};

export const createPortMapper = ({ gateway, timeoutMs = 2000, lifetime = 3600, natPmpPort = 5351, ssdp = { address: '239.255.255.250', port: 1900 }, source } = {}) => {
  const cache = new Map();
  const undos = new Set();
  const closing = new AbortController();
  const { signal } = closing;
  let closed = null;

  const attempt = async (undo, send) => {
    undos.add(undo);
    const reply = await send();
    if (!reply?.ok && !signal.aborted) undos.delete(undo);
    return reply;
  };

  const release = async (undo) => {
    if (!undos.delete(undo)) return;
    try { await undo(); } catch {}
  };

  const pcp = async ({ router, local, address, port }) => {
    const nonce = randomBytes(12);
    const request = (seconds, aborter) => {
      const packet = Buffer.alloc(PCP_MAP_BYTES);
      packet[0] = PCP_VERSION;
      packet[1] = PCP_MAP;
      packet.writeUInt32BE(seconds, 4);
      mappedV4(address).copy(packet, 8);
      nonce.copy(packet, 24);
      packet[36] = UDP_PROTOCOL;
      packet.writeUInt16BE(port, 40);
      packet.writeUInt16BE(seconds ? port : 0, 42);
      mappedV4('0.0.0.0').copy(packet, 44);
      return udpExchange({
        source: local, host: router, port: natPmpPort, packets: [packet], timeoutMs, signal: aborter,
        parse: (reply, from) => {
          if (from.address !== router || from.port !== natPmpPort || reply.length < 4 || reply.length > 1100) return undefined;
          if (reply[1] !== (REPLY_BIT | PCP_MAP)) return undefined;
          if (reply[0] !== PCP_VERSION) return reply[0] === 0 ? { ok: false } : undefined;
          if (reply.length >= 36 && !reply.subarray(24, 36).equals(nonce)) return undefined;
          if (reply[3] !== 0) return { ok: false };
          if (reply.length < PCP_MAP_BYTES || reply[36] !== UDP_PROTOCOL || reply.readUInt16BE(40) !== port) return undefined;
          return { ok: true, lifetime: reply.readUInt32BE(4), port: reply.readUInt16BE(42), ip: readMappedV4(reply.subarray(44, 60)) };
        },
      });
    };
    const undo = () => request(0);
    const reply = await attempt(undo, () => request(lifetime, signal));
    if (!reply?.ok) return null;
    if (isPublic(reply.ip) && isPort(reply.port) && (reply.lifetime > 0 || lifetime === 0)) return { ip: reply.ip, port: reply.port, via: 'pcp' };
    await release(undo);
    return { refused: true };
  };

  const natPmp = async ({ router, local, port }) => {
    const request = (opcode, packet, size, read, aborter) => udpExchange({
      source: local, host: router, port: natPmpPort, packets: [packet], timeoutMs, signal: aborter,
      parse: (reply, from) => {
        if (from.address !== router || from.port !== natPmpPort || reply.length < 4) return undefined;
        if (reply[0] !== 0 || reply[1] !== (REPLY_BIT | opcode)) return undefined;
        if (reply.readUInt16BE(2) !== 0) return { ok: false };
        return reply.length === size ? read(reply) : undefined;
      },
    });
    const external = await request(NATPMP_ADDRESS, Buffer.from([0, NATPMP_ADDRESS]), 12, (reply) => ({ ok: true, ip: [...reply.subarray(8, 12)].join('.') }), signal);
    if (!external?.ok) return null;
    if (!isPublic(external.ip)) return { refused: true };
    const mapping = (seconds, aborter) => {
      const packet = Buffer.alloc(12);
      packet[1] = NATPMP_MAP_UDP;
      packet.writeUInt16BE(port, 4);
      packet.writeUInt16BE(seconds ? port : 0, 6);
      packet.writeUInt32BE(seconds, 8);
      return request(NATPMP_MAP_UDP, packet, 16, (reply) => (reply.readUInt16BE(8) === port ? { ok: true, port: reply.readUInt16BE(10), lifetime: reply.readUInt32BE(12) } : undefined), aborter);
    };
    const undo = () => mapping(0);
    const reply = await attempt(undo, () => mapping(lifetime, signal));
    if (!reply?.ok) return null;
    if (isPort(reply.port) && (reply.lifetime > 0 || lifetime === 0)) return { ip: external.ip, port: reply.port, via: 'nat-pmp' };
    await release(undo);
    return null;
  };

  const discover = (router, local) => {
    const packets = SEARCH_TARGETS.map((target) => Buffer.from(['M-SEARCH * HTTP/1.1', 'HOST: ' + ssdp.address + ':' + ssdp.port, 'MAN: "ssdp:discover"', 'MX: 1', 'ST: ' + target, '', ''].join('\r\n')));
    return udpExchange({
      source: local, host: ssdp.address, port: ssdp.port, packets, timeoutMs, signal,
      parse: (reply, from) => {
        if (from.address !== router || reply.length > SSDP_MAX_BYTES) return undefined;
        const text = reply.toString('latin1');
        if (!/^HTTP\/1\.[01] 200\b/.test(text)) return undefined;
        const header = /\r\nlocation:([^\r\n]{1,1024})/i.exec(text);
        return (header && routerUrl(header[1].trim(), undefined, router)) || undefined;
      },
    });
  };

  const upnp = async ({ router, local, address, port }) => {
    const location = await discover(router, local);
    if (!location) return null;
    const description = await httpExchange({ url: location, source: local, maxBytes: DESCRIPTION_MAX_BYTES, timeoutMs, signal });
    const service = description?.status === 200 ? findService(description.text, location, router) : null;
    if (!service) return null;
    const soap = async (action, args, aborter) => {
      const fields = args.map(([name, value]) => '<' + name + '>' + value + '</' + name + '>').join('');
      const body = '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:' + action + ' xmlns:u="' + service.type + '">' + fields + '</u:' + action + '></s:Body></s:Envelope>';
      const headers = { 'content-type': 'text/xml; charset="utf-8"', 'content-length': Buffer.byteLength(body), soapaction: '"' + service.type + '#' + action + '"', connection: 'close' };
      const reply = await httpExchange({ url: service.url, source: local, method: 'POST', headers, body, maxBytes: SOAP_MAX_BYTES, timeoutMs, signal: aborter });
      if (!reply) return null;
      return { ok: reply.status === 200, text: reply.text, code: Number(xmlText(reply.text, 'errorCode')) };
    };
    const external = await soap('GetExternalIPAddress', [], signal);
    if (!external?.ok) return null;
    const ip = xmlText(external.text, 'NewExternalIPAddress');
    if (!isPublic(ip)) return { refused: true };
    let outside = port;
    for (let i = 0; i < PORT_ATTEMPTS && !signal.aborted; i += 1) {
      const key = [['NewRemoteHost', ''], ['NewExternalPort', outside], ['NewProtocol', 'UDP']];
      const undo = () => soap('DeletePortMapping', key);
      const reply = await attempt(undo, () => soap('AddPortMapping', [
        ...key,
        ['NewInternalPort', port],
        ['NewInternalClient', address],
        ['NewEnabled', 1],
        ['NewPortMappingDescription', 'wireweave'],
        ['NewLeaseDuration', lifetime],
      ], signal));
      if (reply?.ok) return { ip, port: outside, via: 'upnp' };
      if (reply?.code !== SOAP_CONFLICT) return null;
      outside = randomInt(20000, 60000);
    }
    return null;
  };

  const establish = async (address, port) => {
    try {
      const router = gateway ?? (await routeGateway()) ?? address.replace(/\d+$/, '1');
      if (!isIPv4(router) || !isIPv4(ssdp.address)) return null;
      const target = { router, local: source ?? address, address, port };
      for (const protocol of [pcp, natPmp, upnp]) {
        if (signal.aborted) return null;
        const result = await protocol(target);
        if (result) return result.refused || signal.aborted ? null : result;
      }
      return null;
    } catch {
      return null;
    }
  };

  return {
    async map(target) {
      const { address, port } = target || {};
      if (signal.aborted || !isPrivate(address) || !isPort(port)) return null;
      const key = address + ':' + port;
      if (!cache.has(key)) cache.set(key, establish(address, port));
      const result = await cache.get(key);
      return result && { ...result };
    },
    close() {
      closed ??= (async () => {
        closing.abort();
        await Promise.all(cache.values());
        await Promise.all([...undos].map(release));
      })();
      return closed;
    },
  };
};
