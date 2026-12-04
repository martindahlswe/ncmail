import { PSETID_APPOINTMENT, PSETID_MEETING } from "../src/calendar/tnef.ts";

/**
 * A TNEF writer ([MS-OXTNEF]), just enough to write meeting requests as Outlook does: a winmail.dat for the tests.
 */
export const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
export const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const pad4 = (b: Buffer) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);
function guid(s: string) {
  const [a, b, c, d, e] = s.split("-");
  return Buffer.concat([u32(parseInt(a!, 16)), u16(parseInt(b!, 16)), u16(parseInt(c!, 16)), Buffer.from(d! + e!, "hex")]);
}
const filetime = (d: Date) => { const t = (BigInt(+d) + 11644473600000n) * 10000n; const b = Buffer.alloc(8); b.writeBigUInt64LE(t); return b; };
export type P = { tag: number; type: number; set?: string; value: Buffer | string | number | boolean | Date };
// a named property is written under an id of its own from 0x8000 up (the stream's name-to-id map), then its set and number
let nextNamed = 0x8000;
function prop(p: P): Buffer {
  const head = p.set ? Buffer.concat([u16(p.type), u16(nextNamed++), guid(p.set), u32(0), u32(p.tag)]) : Buffer.concat([u16(p.type), u16(p.tag)]);
  let v: Buffer;
  switch (p.type) {
    case 0x0003: v = u32(p.value as number); break;
    case 0x000b: v = u32(p.value ? 1 : 0); break;
    case 0x0040: v = filetime(p.value as Date); break;
    case 0x001f: { const d = Buffer.from(`${p.value}\0`, "utf16le"); v = Buffer.concat([u32(1), u32(d.length), pad4(d)]); break; }
    case 0x001e: { const d = Buffer.from(`${p.value}\0`, "latin1"); v = Buffer.concat([u32(1), u32(d.length), pad4(d)]); break; }
    case 0x0102: { const d = p.value as Buffer; v = Buffer.concat([u32(1), u32(d.length), pad4(d)]); break; }
    default: throw new Error("type");
  }
  return Buffer.concat([head, v]);
}
const props = (list: P[]) => Buffer.concat([u32(list.length), ...list.map(prop)]);
function attribute(level: number, id: number, data: Buffer) {
  let sum = 0;
  for (const x of data) sum = (sum + x) & 0xffff;
  return Buffer.concat([Buffer.from([level]), u32(id), u32(data.length), data, u16(sum)]);
}
export function tnef(msgProps: P[], recipients: P[][] = [], cls = "IPM.Schedule.Meeting.Request") {
  return Buffer.concat([
    u32(0x223e9f78), u16(0x0001),
    attribute(1, 0x00078008, Buffer.from(`${cls}\0`, "latin1")),
    attribute(1, 0x00069003, props(msgProps)),
    ...(recipients.length ? [attribute(1, 0x00069004, Buffer.concat([u32(recipients.length), ...recipients.map(props)]))] : []),
    attribute(2, 0x00069002, Buffer.alloc(14)), // an attachment's rendering: skipped
  ]);
}
export const goid = (() => { // [MS-OXOCAL] GlobalObjectId: class id, instance date, creation time, reserved, size, data
  const g = Buffer.concat([Buffer.from("040000008200E00074C5B7101A82E008", "hex"), Buffer.from([0x07, 0xea, 0x0c, 0x01]), Buffer.alloc(16, 1), u32(16), Buffer.alloc(16, 0xab)]);
  return g;
})();
export const meeting = (extra: P[] = []): P[] => [
  { tag: 0x001a, type: 0x001f, value: "IPM.Schedule.Meeting.Request" },
  { tag: 0x0037, type: 0x001f, value: "Quarterly review" },
  { tag: 0x0070, type: 0x001f, value: "Quarterly review" },
  { tag: 0x1000, type: 0x001f, value: "Agenda: numbers, plans; questions" },
  { tag: 0x0042, type: 0x001f, value: "Olivia Organizer" },
  { tag: 0x5d02, type: 0x001f, value: "olivia@example.org" },
  { tag: 0x820d, type: 0x0040, set: PSETID_APPOINTMENT, value: new Date("2026-12-10T09:00:00Z") },
  { tag: 0x820e, type: 0x0040, set: PSETID_APPOINTMENT, value: new Date("2026-12-10T10:30:00Z") },
  { tag: 0x8208, type: 0x001f, set: PSETID_APPOINTMENT, value: "Room 4, floor 2" },
  { tag: 0x8201, type: 0x0003, set: PSETID_APPOINTMENT, value: 3 },
  { tag: 0x8215, type: 0x000b, set: PSETID_APPOINTMENT, value: false },
  { tag: 0x0003, type: 0x0102, set: PSETID_MEETING, value: goid },
  ...extra,
];

