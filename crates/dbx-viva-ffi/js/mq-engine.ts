// What the decoder of mq.ts needs of a browser and the engine does not have.
const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function atob(text: string): string {
  let bits = 0;
  let held = 0;
  let out = "";
  for (const letter of text.replace(/[=\s]/g, "")) {
    held = ((held << 6) | letters.indexOf(letter)) & 0xffff;
    if ((bits += 6) >= 8) out += String.fromCharCode((held >> (bits -= 8)) & 255);
  }
  return out;
}

// It reads UTF-8 as https://encoding.spec.whatwg.org/#utf-8-decoder says.
class TextDecoder {
  private readonly fatal: boolean;

  constructor(_label: string, options: { fatal?: boolean } = {}) {
    this.fatal = options.fatal === true;
  }

  decode(bytes: Uint8Array): string {
    let out = "";
    let point = 0;
    let needed = 0;
    let lower = 0x80;
    let upper = 0xbf;
    const wrong = () => {
      if (this.fatal) throw new TypeError("The bytes are not UTF-8");
      out += "\ufffd";
    };
    for (let at = 0; at < bytes.length; at++) {
      const byte = bytes[at];
      if (needed === 0) {
        if (byte < 0x80) out += String.fromCharCode(byte);
        else if (byte >= 0xc2 && byte <= 0xdf) [needed, point] = [1, byte & 0x1f];
        else if (byte >= 0xe0 && byte <= 0xef) {
          if (byte === 0xe0) lower = 0xa0;
          if (byte === 0xed) upper = 0x9f;
          [needed, point] = [2, byte & 0xf];
        } else if (byte >= 0xf0 && byte <= 0xf4) {
          if (byte === 0xf0) lower = 0x90;
          if (byte === 0xf4) upper = 0x8f;
          [needed, point] = [3, byte & 0x7];
        } else wrong();
        continue;
      }
      const follows = byte >= lower && byte <= upper;
      [lower, upper] = [0x80, 0xbf];
      if (!follows) {
        needed = 0;
        wrong();
        at--; // it can start the next character
        continue;
      }
      point = (point << 6) | (byte & 0x3f);
      if (--needed === 0) out += String.fromCodePoint(point);
    }
    if (needed > 0) wrong();
    return out;
  }
}

Object.assign(globalThis, { atob, TextDecoder });
