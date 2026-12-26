// Output buffer per session. Keeps the last `cap` characters and an absolute
// offset, so the UI can ask "give me everything since offset N" when a hidden
// pane becomes visible again (hidden panes get no live data at all).
class RingBuffer {
  constructor(cap = 2_000_000) {
    this.cap = cap;
    this.chunks = [];
    this.size = 0;
    this.start = 0; // absolute offset of chunks[0][0]
  }
  get end() { return this.start + this.size; }

  push(s) {
    this.chunks.push(s);
    this.size += s.length;
    while (this.size > this.cap && this.chunks.length > 1) {
      const c = this.chunks.shift();
      this.size -= c.length;
      this.start += c.length;
    }
  }

  // Returns { data, from, reset }. reset=true means the caller's offset was
  // already trimmed away, so it must clear its terminal and replay from `from`.
  since(offset) {
    if (offset >= this.end) return { data: '', from: this.end, reset: false };
    if (offset < this.start) return { data: this.chunks.join(''), from: this.start, reset: true };
    let skip = offset - this.start;
    const out = [];
    for (const c of this.chunks) {
      if (skip >= c.length) { skip -= c.length; continue; }
      out.push(skip ? c.slice(skip) : c);
      skip = 0;
    }
    return { data: out.join(''), from: offset, reset: false };
  }
}

module.exports = { RingBuffer };
