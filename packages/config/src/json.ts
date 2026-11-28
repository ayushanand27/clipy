/**
 * Offset of the first character that breaks JSON's grammar, or the text's
 * length when it ends early; -1 when the text is valid. Used when V8's error
 * message has no position: it quotes the file instead, and so must not be
 * shown. Iterative, so a deeply nested file cannot overflow the stack.
 */
export function jsonErrorOffset(text: string): number {
  const containers: string[] = [];
  /** What comes next: a value, an object key, or a comma, a closing bracket or the end. */
  let expect: "value" | "key" | "after" = "value";
  /** Just after "{" or "[", where the closing bracket may follow at once. */
  let opened = false;
  let i = 0;
  const skipSpace = () => {
    while (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r") i++;
  };
  /** Reads the string that starts at i. On failure i is the bad character, or the end. */
  const readString = (): boolean => {
    for (i++; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code === 0x22) {
        i++;
        return true;
      }
      if (code < 0x20) return false;
      if (code === 0x5c) {
        i++;
        if (text[i] === "u") {
          for (let k = 1; k <= 4; k++) {
            if (!/[0-9a-fA-F]/.test(text[i + k] ?? "")) {
              i += k;
              return false;
            }
          }
          i += 4;
        } else if (i >= text.length || !'"\\/bfnrt'.includes(text[i])) {
          return false;
        }
      }
    }
    return false;
  };
  const readDigits = (): boolean => {
    const start = i;
    while (text[i] >= "0" && text[i] <= "9") i++;
    return i > start;
  };
  /** Reads the number that starts at i. On failure i is the first character that does not fit. */
  const readNumber = (): boolean => {
    if (text[i] === "-") i++;
    if (text[i] === "0") i++;
    else if (!readDigits()) return false;
    if (text[i] === ".") {
      i++;
      if (!readDigits()) return false;
    }
    if (text[i] === "e" || text[i] === "E") {
      i++;
      if (text[i] === "+" || text[i] === "-") i++;
      if (!readDigits()) return false;
    }
    return true;
  };

  for (;;) {
    skipSpace();
    const c = text[i];
    const top = containers[containers.length - 1];
    if (expect === "after") {
      if (top === undefined) return c === undefined ? -1 : i;
      if (c === ",") {
        i++;
        expect = top === "{" ? "key" : "value";
      } else if (c === (top === "{" ? "}" : "]")) {
        i++;
        containers.pop();
      } else {
        return i;
      }
      continue;
    }
    if (opened && c === (top === "{" ? "}" : "]")) {
      i++;
      containers.pop();
      opened = false;
      expect = "after";
      continue;
    }
    opened = false;
    if (expect === "key") {
      if (c !== '"' || !readString()) return i;
      skipSpace();
      if (text[i] !== ":") return i;
      i++;
      expect = "value";
      continue;
    }
    if (c === "{" || c === "[") {
      containers.push(c);
      i++;
      opened = true;
      expect = c === "{" ? "key" : "value";
      continue;
    }
    if (c === '"') {
      if (!readString()) return i;
    } else if (c === "t" || c === "f" || c === "n") {
      // Like V8, point at the first letter that does not match.
      const word = c === "t" ? "true" : c === "f" ? "false" : "null";
      for (const letter of word) {
        if (text[i] !== letter) return i;
        i++;
      }
    } else if (!readNumber()) {
      return i;
    }
    expect = "after";
  }
}
