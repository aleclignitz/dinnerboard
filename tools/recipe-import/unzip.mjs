// Minimal read-only ZIP reader for Paprika export files — just enough to
// walk .paprikarecipes / .paprikarecipe archives (which nest: an outer zip
// of per-recipe zips, each holding one JSON). Supports stored entries and,
// where the platform offers DecompressionStream (Chrome/Android, Safari
// 17+, Node 18+), deflated ones. No ZIP64 — Paprika exports are small.

export function isZip(data) {
  return data && data.length > 3 && data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04;
}

async function inflateRaw(bytes) {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("This browser can't unpack that file (no decompression support). Try a current Chrome or Safari.");
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function unzipEntries(data) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  // End of central directory: scan the tail for its signature.
  let eocd = -1;
  const min = Math.max(0, data.length - 22 - 65536);
  for (let i = data.length - 22; i >= min; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("That file doesn't look like a ZIP archive.");
  const count = view.getUint16(eocd + 10, true);
  let off = view.getUint32(eocd + 16, true);
  const entries = [];
  const decoder = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (view.getUint32(off, true) !== 0x02014b50) break;
    const method = view.getUint16(off + 10, true);
    const size = view.getUint32(off + 20, true);
    const nameLen = view.getUint16(off + 28, true);
    const extraLen = view.getUint16(off + 30, true);
    const commentLen = view.getUint16(off + 32, true);
    const localOff = view.getUint32(off + 42, true);
    const name = decoder.decode(data.subarray(off + 46, off + 46 + nameLen));
    off += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;
    const lNameLen = view.getUint16(localOff + 26, true);
    const lExtraLen = view.getUint16(localOff + 28, true);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const raw = data.subarray(start, start + size);
    entries.push({ name, data: method === 0 ? raw : method === 8 ? await inflateRaw(raw) : null });
  }
  return entries.filter((e) => e.data);
}
