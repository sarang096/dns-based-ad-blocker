/**
 * Reading and writing DNS messages in their binary ("wire") format, RFC 1035.
 *
 * A DNS message is:
 *   header (12 bytes): id, flags, and how many questions / answers / authority / additional records
 *   question:          name + type (A, AAAA, ...) + class (IN)
 *   records:           name + type + class + TTL + data
 *
 * Names are stored as length-prefixed labels: "ads.example.com" = 3 a d s 7 e x a m p l e 3 c o m 0.
 * To save space a name can end in a "pointer" (two bytes starting with 0b11) to an earlier name.
 *
 * Speed trick: a cached answer is stored as raw bytes plus the positions of its TTL fields.
 * Serving it means copying the bytes and patching the id and TTLs: no full decode/encode.
 */

export const TYPE = { A: 1, NS: 2, CNAME: 5, SOA: 6, PTR: 12, MX: 15, TXT: 16, AAAA: 28, SRV: 33, OPT: 41, SVCB: 64, HTTPS: 65, ANY: 255 };
export const RCODE = { NOERROR: 0, FORMERR: 1, SERVFAIL: 2, NXDOMAIN: 3, NOTIMP: 4, REFUSED: 5 };
const TYPE_NAMES = Object.fromEntries(Object.entries(TYPE).map(([k, v]) => [v, k]));
export const typeName = (type) => TYPE_NAMES[type] ?? `TYPE${type}`;

const FLAG_QR = 0x8000; // this is a response
const FLAG_AA = 0x0400; // authoritative answer
const FLAG_TC = 0x0200; // truncated (too big for UDP: ask again over TCP)
const FLAG_RD = 0x0100; // recursion desired
const FLAG_RA = 0x0080; // recursion available
const FLAG_CD = 0x0010; // checking disabled (DNSSEC)

/** UDP size we advertise and ask upstreams for: small enough to never be fragmented. */
export const EDNS_UDP_SIZE = 1232;

export class DnsFormatError extends Error {}

/** Reads a (possibly compressed) name. Returns the lower-cased name and where it ends. */
export function readName(buf, offset) {
  const labels = [];
  let end = -1; // position after the name in the original place (before following pointers)
  let length = 0;
  for (let jumps = 0; ; ) {
    if (offset >= buf.length) throw new DnsFormatError('name runs past the end');
    const len = buf[offset];
    if (len === 0) {
      if (end === -1) end = offset + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) throw new DnsFormatError('bad pointer');
      if (end === -1) end = offset + 2;
      if (++jumps > 64) throw new DnsFormatError('pointer loop');
      offset = ((len & 0x3f) << 8) | buf[offset + 1];
      continue;
    }
    if (len & 0xc0) throw new DnsFormatError('unsupported label type');
    if (offset + 1 + len > buf.length) throw new DnsFormatError('label runs past the end');
    length += len + 1;
    if (length > 255) throw new DnsFormatError('name too long');
    labels.push(buf.toString('latin1', offset + 1, offset + 1 + len).toLowerCase());
    offset += 1 + len;
  }
  return { name: labels.join('.'), end };
}

/** Skips a name without building it (faster when we only need to move past it). */
function skipName(buf, offset) {
  for (;;) {
    if (offset >= buf.length) throw new DnsFormatError('name runs past the end');
    const len = buf[offset];
    if (len === 0) return offset + 1;
    if ((len & 0xc0) === 0xc0) return offset + 2;
    offset += 1 + len;
  }
}

function encodeName(name) {
  if (name === '') return Buffer.from([0]);
  const parts = [];
  for (const label of name.split('.')) {
    const bytes = Buffer.from(label, 'latin1');
    if (bytes.length === 0 || bytes.length > 63) throw new DnsFormatError(`bad label in "${name}"`);
    parts.push(Buffer.from([bytes.length]), bytes);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

/**
 * Parses a query from a device.
 * @returns {{ id, flags, opcode, question: {name,type,cls}|null, questionBytes, edns: {udpSize, dnssecOk}|null }}
 */
export function parseQuery(buf) {
  if (buf.length < 12) throw new DnsFormatError('shorter than a header');
  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  if (flags & FLAG_QR) throw new DnsFormatError('not a query');
  const opcode = (flags >> 11) & 0x0f;
  const qdcount = buf.readUInt16BE(4);
  const ancount = buf.readUInt16BE(6);
  const nscount = buf.readUInt16BE(8);
  const arcount = buf.readUInt16BE(10);

  if (qdcount !== 1) return { id, flags, opcode, question: null, questionBytes: null, edns: null };

  const { name, end } = readName(buf, 12);
  if (end + 4 > buf.length) throw new DnsFormatError('question cut short');
  const question = { name, type: buf.readUInt16BE(end), cls: buf.readUInt16BE(end + 2) };
  const questionBytes = buf.subarray(12, end + 4);

  // Look for an EDNS "OPT" record: it says how big a UDP answer the device accepts.
  let edns = null;
  let offset = end + 4;
  for (let i = 0; i < ancount + nscount + arcount && offset < buf.length; i++) {
    offset = skipName(buf, offset);
    if (offset + 10 > buf.length) break;
    const type = buf.readUInt16BE(offset);
    if (type === TYPE.OPT) {
      edns = { udpSize: buf.readUInt16BE(offset + 2), dnssecOk: (buf.readUInt16BE(offset + 6) & 0x8000) !== 0 };
    }
    offset += 10 + buf.readUInt16BE(offset + 8);
  }
  return { id, flags, opcode, question, questionBytes, edns };
}

/** The OPT record we add to answers for devices that sent one (EDNS, RFC 6891). */
function optRecord() {
  const opt = Buffer.alloc(11);
  opt.writeUInt16BE(TYPE.OPT, 1);
  opt.writeUInt16BE(EDNS_UDP_SIZE, 3);
  return opt;
}

function responseFlags(query, rcode, extra = 0) {
  return FLAG_QR | (query.opcode << 11) | (query.flags & (FLAG_RD | FLAG_CD)) | FLAG_RA | extra | rcode;
}

/**
 * Builds an answer we make up ourselves (blocked names, local names, errors).
 * answers: [{ type, ttl, data: Buffer }] — they all use the question's name.
 */
export function buildResponse(query, { rcode = RCODE.NOERROR, answers = [], authoritative = false } = {}) {
  const parts = [];
  const header = Buffer.alloc(12);
  header.writeUInt16BE(query.id, 0);
  header.writeUInt16BE(responseFlags(query, rcode, authoritative ? FLAG_AA : 0), 2);
  header.writeUInt16BE(query.questionBytes ? 1 : 0, 4);
  header.writeUInt16BE(answers.length, 6);
  header.writeUInt16BE(query.edns ? 1 : 0, 10);
  parts.push(header);
  if (query.questionBytes) parts.push(query.questionBytes);
  for (const answer of answers) {
    const rr = Buffer.alloc(12);
    rr.writeUInt16BE(0xc00c, 0); // pointer to the question's name at offset 12
    rr.writeUInt16BE(answer.type, 2);
    rr.writeUInt16BE(1, 4); // class IN
    rr.writeUInt32BE(answer.ttl, 6);
    rr.writeUInt16BE(answer.data.length, 10);
    parts.push(rr, answer.data);
  }
  if (query.edns) parts.push(optRecord());
  return Buffer.concat(parts);
}

const ZERO_IPV4 = Buffer.alloc(4);
const ZERO_IPV6 = Buffer.alloc(16);

/** The answer for a blocked name: 0.0.0.0 / :: for addresses, an empty answer for other types. */
export function blockedResponse(query, ttl) {
  const { type } = query.question;
  if (type === TYPE.A) return buildResponse(query, { answers: [{ type, ttl, data: ZERO_IPV4 }] });
  if (type === TYPE.AAAA) return buildResponse(query, { answers: [{ type, ttl, data: ZERO_IPV6 }] });
  return buildResponse(query); // "NODATA": the name exists but has no records of this type
}

/** For answers too big for the device's UDP limit: "truncated, please ask over TCP". */
export function truncatedResponse(query) {
  const response = buildResponse(query);
  response.writeUInt16BE(response.readUInt16BE(2) | FLAG_TC, 2);
  return response;
}

/** The question we send to the upstream servers. */
export function buildUpstreamQuery(id, question, dnssecOk = false) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(FLAG_RD, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(1, 10);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(question.type, 0);
  tail.writeUInt16BE(question.cls, 2);
  const opt = optRecord();
  if (dnssecOk) opt.writeUInt16BE(0x8000, 7);
  return Buffer.concat([header, encodeName(question.name), tail, opt]);
}

/**
 * Reads an upstream response just enough to cache and check it.
 * @returns {{ id, rcode, truncated, question, questionEnd, ttlOffsets, minTtl, negativeTtl, cnameTargets, optStart }}
 */
export function scanResponse(buf) {
  if (buf.length < 12) throw new DnsFormatError('shorter than a header');
  const flags = buf.readUInt16BE(2);
  if (!(flags & FLAG_QR)) throw new DnsFormatError('not a response');
  const counts = [4, 6, 8, 10].map((o) => buf.readUInt16BE(o));
  if (counts[0] !== 1) throw new DnsFormatError('expected one question');

  const { name, end } = readName(buf, 12);
  if (end + 4 > buf.length) throw new DnsFormatError('question cut short');
  const question = { name, type: buf.readUInt16BE(end), cls: buf.readUInt16BE(end + 2) };

  const ttlOffsets = [];
  const cnameTargets = [];
  let minTtl = Infinity;
  let negativeTtl = null;
  let optStart = -1;
  let offset = end + 4;
  const records = counts[1] + counts[2] + counts[3];
  for (let i = 0; i < records; i++) {
    const start = offset;
    offset = skipName(buf, offset);
    if (offset + 10 > buf.length) throw new DnsFormatError('record cut short');
    const type = buf.readUInt16BE(offset);
    const ttl = buf.readUInt32BE(offset + 4);
    const rdLength = buf.readUInt16BE(offset + 8);
    const rdOffset = offset + 10;
    if (rdOffset + rdLength > buf.length) throw new DnsFormatError('record data cut short');
    const section = i < counts[1] ? 'answer' : i < counts[1] + counts[2] ? 'authority' : 'additional';

    if (type === TYPE.OPT) {
      // The OPT "TTL" field holds flags, not a time: never patch it.
      if (i === records - 1) optStart = start;
    } else {
      ttlOffsets.push(offset + 4);
      if (section === 'answer') minTtl = Math.min(minTtl, ttl);
      if (type === TYPE.CNAME && section === 'answer') cnameTargets.push(readName(buf, rdOffset).name);
      if (type === TYPE.SOA && section === 'authority') {
        // Negative answers are cached for min(SOA TTL, SOA "minimum" field), RFC 2308.
        const afterNames = skipName(buf, skipName(buf, rdOffset));
        const soaMinimum = buf.readUInt32BE(afterNames + 16);
        negativeTtl = Math.min(ttl, soaMinimum);
      }
    }
    offset = rdOffset + rdLength;
  }

  return {
    id: buf.readUInt16BE(0),
    rcode: flags & 0x0f,
    truncated: (flags & FLAG_TC) !== 0,
    answerCount: counts[1],
    question,
    questionEnd: end + 4,
    ttlOffsets,
    minTtl: minTtl === Infinity ? null : minTtl,
    negativeTtl,
    cnameTargets,
    optStart,
  };
}

/**
 * Removes the upstream's OPT record (it was meant for us, not the device), so the stored
 * answer can get our own OPT record only when the device asked with EDNS.
 */
export function stripTrailingOpt(buf, optStart) {
  if (optStart < 0) return buf;
  const out = Buffer.from(buf.subarray(0, optStart));
  out.writeUInt16BE(out.readUInt16BE(10) - 1, 10);
  return out;
}

/**
 * Turns a stored answer into the reply for one device: its id, its exact question
 * (same name, maybe different upper/lower case), and TTLs reduced by the time the answer
 * has spent in the cache (or a fixed TTL for stale answers).
 */
export function renderCached(entry, query, { ageSeconds, fixedTtl = null }) {
  const stored = entry.buf;
  const rest = stored.subarray(entry.questionEnd);
  const shift = 12 + query.questionBytes.length - entry.questionEnd;
  const withOpt = Boolean(query.edns);
  const out = Buffer.allocUnsafe(12 + query.questionBytes.length + rest.length + (withOpt ? 11 : 0));

  stored.copy(out, 0, 0, 12);
  out.writeUInt16BE(query.id, 0);
  const storedFlags = stored.readUInt16BE(2);
  out.writeUInt16BE((storedFlags & ~(FLAG_RD | FLAG_TC | FLAG_CD)) | (query.flags & (FLAG_RD | FLAG_CD)), 2);
  query.questionBytes.copy(out, 12);
  rest.copy(out, 12 + query.questionBytes.length);

  for (let i = 0; i < entry.ttlOffsets.length; i++) {
    const ttl = fixedTtl ?? Math.max(0, entry.ttls[i] - ageSeconds);
    out.writeUInt32BE(Math.min(ttl, entry.ttls[i]), entry.ttlOffsets[i] + shift);
  }

  if (withOpt) {
    optRecord().copy(out, out.length - 11);
    out.writeUInt16BE(out.readUInt16BE(10) + 1, 10);
  }
  return out;
}

/** True if a response is for this question (protects against spoofed or mixed-up replies). */
export function sameQuestion(a, b) {
  return a.name === b.name && a.type === b.type && a.cls === b.cls;
}
