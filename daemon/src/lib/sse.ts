// Server-sent events from a fetch Response, as the Anthropic and OpenAI streaming APIs send them.

export interface SseEvent {
  event?: string;
  data: string;
}

/** Yields one item per event. Stopping early (break, throw, abort) cancels the body, so the connection is closed. */
export async function* sse(res: Response): AsyncGenerator<SseEvent> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let event: string | undefined;
  let data: string[] = [];
  /** null: no complete event yet. */
  const line = (l: string): SseEvent | null => {
    if (l === '') {
      if (!data.length) {
        event = undefined;
        return null;
      }
      const out: SseEvent = { ...(event !== undefined ? { event } : {}), data: data.join('\n') };
      event = undefined;
      data = [];
      return out;
    }
    if (l.startsWith(':')) return null;
    const colon = l.indexOf(':');
    const field = colon === -1 ? l : l.slice(0, colon);
    let value = colon === -1 ? '' : l.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') data.push(value);
    else if (field === 'event') event = value;
    return null;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buf += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let nl = buf.search(/\r\n|\r|\n/);
      // a lone '\r' at the end may be the first half of '\r\n'
      while (nl !== -1 && !(buf[nl] === '\r' && nl === buf.length - 1 && !done)) {
        const l = buf.slice(0, nl);
        buf = buf.slice(buf[nl] === '\r' && buf[nl + 1] === '\n' ? nl + 2 : nl + 1);
        const ev = line(l);
        if (ev) yield ev;
        nl = buf.search(/\r\n|\r|\n/);
      }
      if (done) {
        if (buf) {
          const ev = line(buf);
          if (ev) yield ev;
        }
        const ev = line('');
        if (ev) yield ev;
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
