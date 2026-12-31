/**
 * Minimal protobuf wire-format reader.
 *
 * Anki's v3 package format stores several structures as protobuf: the media
 * index (`media`), the package header (`meta`), and the `config` blobs on the
 * `notetypes` and `templates` rows. All of them are small and we need only a
 * handful of fields, so a ~60-line wire reader beats pulling in protobufjs and
 * carrying .proto files we would have to keep in sync with upstream Anki.
 */

export type WireValue = { field: number; kind: 'varint'; value: bigint } | { field: number; kind: 'bytes'; value: Uint8Array } | { field: number; kind: 'fixed32'; value: number } | { field: number; kind: 'fixed64'; value: bigint };

export function* readFields(buf: Uint8Array): Generator<WireValue> {
  let i = 0;
  while (i < buf.length) {
    const [key, afterKey] = readVarint(buf, i);
    i = afterKey;
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    switch (wire) {
      case 0: {
        const [value, next] = readVarint(buf, i);
        i = next;
        yield { field, kind: 'varint', value };
        break;
      }
      case 1: {
        const view = new DataView(buf.buffer, buf.byteOffset + i, 8);
        yield { field, kind: 'fixed64', value: view.getBigUint64(0, true) };
        i += 8;
        break;
      }
      case 2: {
        const [len, next] = readVarint(buf, i);
        const start = next;
        const end = start + Number(len);
        yield { field, kind: 'bytes', value: buf.subarray(start, end) };
        i = end;
        break;
      }
      case 5: {
        const view = new DataView(buf.buffer, buf.byteOffset + i, 4);
        yield { field, kind: 'fixed32', value: view.getUint32(0, true) };
        i += 4;
        break;
      }
      default:
        throw new Error(`unsupported protobuf wire type ${wire} at offset ${i}`);
    }
  }
}

function readVarint(buf: Uint8Array, start: number): [bigint, number] {
  let result = 0n;
  let shift = 0n;
  let i = start;
  for (;;) {
    if (i >= buf.length) throw new Error('truncated varint');
    const byte = buf[i]!;
    i += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7n;
  }
  return [result, i];
}

const decoder = new TextDecoder('utf-8');

/** Returns the first length-delimited field with the given number, as UTF-8. */
export function stringField(buf: Uint8Array, field: number): string | undefined {
  for (const f of readFields(buf)) {
    if (f.field === field && f.kind === 'bytes') return decoder.decode(f.value);
  }
  return undefined;
}

/** Returns the first varint field with the given number. */
export function varintField(buf: Uint8Array, field: number): number | undefined {
  for (const f of readFields(buf)) {
    if (f.field === field && f.kind === 'varint') return Number(f.value);
  }
  return undefined;
}

/** Returns every length-delimited value carrying the given field number. */
export function repeatedBytes(buf: Uint8Array, field: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const f of readFields(buf)) {
    if (f.field === field && f.kind === 'bytes') out.push(f.value);
  }
  return out;
}
