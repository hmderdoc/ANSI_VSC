// Synchronet Ctrl-A ⇄ ANSI translation.
//
// Synchronet encodes colour/attributes in-band as a Ctrl-A byte (0x01) followed
// by one operand character, instead of ANSI ESC sequences (used in .asc/.msg
// files). Since the canonical converter (sbbs asc2ans.c) maps Ctrl-A operands
// to standard ANSI SGR codes — and Moebius already maps SGR → CGA colour
// indices — we translate Ctrl-A → ANSI on open and ANSI → Ctrl-A on save, and
// reuse the existing ANSI parse/render/encode pipeline unchanged.
//
// Scope: the 16-colour standard (8 fg + bright, 8 bg, blink) plus the layout
// controls. High-colour / RGB Ctrl-A extensions are intentionally not handled;
// unrecognised operands are skipped.

const CTRL_A = 0x01;
const ESC = 0x1b;

// Operand → meaning for foreground colours and backgrounds is positional:
//   fg letters K R G Y B M C W  -> ANSI 30..37
//   bg digits  0..7             -> ANSI 40..47
const FG_LETTERS = "KRGYBMCW";

/** Heuristic: is this a Synchronet Ctrl-A file (Ctrl-A codes, no ANSI ESC)? */
export function looksLikeCtrlA(bytes: Uint8Array): boolean {
  let sawCtrlA = false;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === ESC) {
      return false; // an ESC means it's ANSI, not Ctrl-A
    }
    if (bytes[i] === CTRL_A && i + 1 < bytes.length && isOperand(bytes[i + 1])) {
      sawCtrlA = true;
    }
  }
  return sawCtrlA;
}

function isOperand(b: number): boolean {
  if (b > 0x7f) {
    return true; // cursor-right run
  }
  const c = String.fromCharCode(b);
  return (
    FG_LETTERS.includes(c) ||
    "HIENLJ>[]/AZ-_'".includes(c) ||
    (b >= 0x30 && b <= 0x37) // background digits 0-7
  );
}

/** Translate Synchronet Ctrl-A bytes to ANSI bytes (port of asc2ans.c). */
export function ctrlaToAnsi(bytes: Uint8Array): Uint8Array {
  const out: number[] = [];
  const put = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      out.push(s.charCodeAt(i));
    }
  };
  const sgr = (s: string) => {
    out.push(ESC, 0x5b); // ESC[
    put(s);
  };

  for (let i = 0; i < bytes.length; i++) {
    const ch = bytes[i];
    if (ch !== CTRL_A) {
      out.push(ch);
      continue;
    }
    if (++i >= bytes.length) {
      break;
    }
    const op = bytes[i];
    if (op > 0x7f) {
      const cnt = op - 0x7f; // move cursor right `cnt` columns
      out.push(ESC, 0x5b);
      if (cnt > 1) {
        put(String(cnt));
      }
      out.push(0x43); // 'C'
      continue;
    }
    const c = String.fromCharCode(op);
    const fg = FG_LETTERS.indexOf(c);
    if (fg >= 0) {
      sgr(`${30 + fg}m`);
      continue;
    }
    if (op >= 0x30 && op <= 0x37) {
      sgr(`${40 + (op - 0x30)}m`);
      continue;
    }
    switch (c) {
      case "H": sgr("1m"); break; // high intensity
      case "I": sgr("5m"); break; // blink
      case "E": sgr("5m"); break; // iCE high-intensity background (~blink bit)
      case "N":
      case "-":
      case "_": sgr("0m"); break; // normal / reset
      case "L":
      case "'": put("\x1b[2J\x1b[H"); break; // clear screen + home
      case "J": sgr("J"); break; // clear to end of screen
      case ">": sgr("K"); break; // clear to end of line
      case "[": out.push(0x0d); break; // carriage return
      case "]": out.push(0x0a); break; // line feed
      case "/": out.push(0x0d, 0x0a); break; // CRLF
      case "A": out.push(CTRL_A); break; // literal Ctrl-A
      case "Z": return new Uint8Array(out); // end of file
      default: break; // unknown / dynamic / macro code — skip
    }
  }
  return new Uint8Array(out);
}

/**
 * Translate ANSI bytes to Synchronet Ctrl-A bytes (port of ans2asc.c, scoped to
 * what our `encode_as_ansi` emits: SGR colour/attribute runs, literal CP437
 * bytes, and CRLF line breaks).
 */
export function ansiToCtrla(bytes: Uint8Array): Uint8Array {
  const out: number[] = [];
  const code = (operand: string) => out.push(CTRL_A, operand.charCodeAt(0));

  for (let i = 0; i < bytes.length; i++) {
    const ch = bytes[i];
    if (ch === ESC && bytes[i + 1] === 0x5b) {
      // CSI: read params until the final byte (0x40–0x7e)
      let j = i + 2;
      let params = "";
      while (j < bytes.length && !(bytes[j] >= 0x40 && bytes[j] <= 0x7e)) {
        params += String.fromCharCode(bytes[j]);
        j++;
      }
      const cmd = bytes[j];
      if (cmd === 0x6d) {
        // SGR — translate each parameter to a Ctrl-A code
        for (const part of params.split(";")) {
          const n = part === "" ? 0 : parseInt(part, 10);
          if (n === 0 || n === 2) {
            code("N");
          } else if (n === 1) {
            code("H");
          } else if (n === 5) {
            code("I");
          } else if (n >= 30 && n <= 37) {
            code(FG_LETTERS[n - 30]);
          } else if (n >= 40 && n <= 47) {
            code(String(n - 40));
          }
        }
      }
      // Non-SGR CSI (cursor/erase) isn't produced by encode_as_ansi — drop it.
      i = j;
      continue;
    }
    if (ch === CTRL_A) {
      out.push(CTRL_A, 0x41); // escape a literal Ctrl-A as ^AA
    } else {
      out.push(ch);
    }
  }
  return new Uint8Array(out);
}
