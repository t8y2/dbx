// What the web client's file writers want of a browser and QuickJS does not have. Import it
// before them: they make an encoder as they load.
class Encoder {
  encode(text: string): Uint8Array {
    const bytes = new Uint8Array(text.length * 3);
    let length = 0;
    for (const character of text) {
      const code = character.codePointAt(0)!;
      if (code < 0x80) bytes[length++] = code;
      else {
        const lone = code >= 0xd800 && code < 0xe000;
        const point = lone ? 0xfffd : code;
        const more = point < 0x800 ? 1 : point < 0x10000 ? 2 : 3;
        bytes[length++] = [0, 0xc0, 0xe0, 0xf0][more]! | (point >> (6 * more));
        for (let rest = more - 1; rest >= 0; rest--) bytes[length++] = 0x80 | ((point >> (6 * rest)) & 0x3f);
      }
    }
    return bytes.slice(0, length);
  }
}

let ids = 0;
Object.assign(globalThis, { TextEncoder: Encoder, crypto: { randomUUID: () => `id-${++ids}` } });
